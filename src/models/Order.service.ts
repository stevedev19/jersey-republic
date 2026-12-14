 import OrderItemModel from "../schema/OrderItem.model";
import OrderModel from "../schema/Order.model";
import ProductModel from "../schema/Product.model";
import { ProductSize, ProductStatus } from "../libs/enums/product.enum";
import { Member } from "../libs/types/member";
import { Order, OrderInquiry, OrderItemInput, OrderUpdateInput } from "../libs/types/order";
import { shapeIntoMongooseObjectId } from "../libs/config";
import { HttpCode, Message } from "../libs/Errors";
import Errors from "../libs/Errors";
import {ObjectId} from "mongoose"
import MemberService from "./Member.service";
import { OrderStatus } from "../libs/enums/order.enum";

class OrderService {
    private readonly orderModel;
    private readonly orderItemModel;
    private readonly productModel;
    private readonly memberService;

    constructor(){
        this.orderModel = OrderModel;
        this.orderItemModel=OrderItemModel;
        this.productModel = ProductModel;
        this.memberService= new MemberService
    }

    public async createOrder(member: Member, input: OrderItemInput[]): Promise<Order> {
    if (!Array.isArray(input) || input.length === 0)
        throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);

    const memberId = shapeIntoMongooseObjectId(member._id);
    const validSizes = Object.values(ProductSize) as string[];

    // Never trust client-side prices (they come from localStorage):
    // look up the real price of each product.
    let items: OrderItemInput[];
    try {
        const productIds = input.map((item) => shapeIntoMongooseObjectId(item.productId));
        const products = await this.productModel
            .find({ _id: { $in: productIds }, productStatus: { $ne: ProductStatus.DELETE } })
            .select("_id productPrice")
            .lean()
            .exec();
        const priceById = new Map(products.map((p: any) => [String(p._id), p.productPrice as number]));

        items = input.map((item) => {
            const price = priceById.get(String(item.productId));
            const quantity = Number(item.itemQuantity);
            const size = item.itemSize ? String(item.itemSize) : undefined;
            if (price === undefined || !Number.isInteger(quantity) || quantity < 1)
                throw new Error(`Invalid order item: ${item.productId}`);
            if (size !== undefined && !validSizes.includes(size))
                throw new Error(`Invalid size "${size}" for ${item.productId}`);
            return {
                productId: shapeIntoMongooseObjectId(item.productId),
                itemQuantity: quantity,
                itemPrice: price,
                itemSize: size,
            };
        });
    } catch (err) {
        console.log("Error, model: createOrder validation:", err);
        throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
    }

    // Reserve stock first. productLeftCount is per product (not per size),
    // so add up the quantities of all lines for the same product.
    const qtyByProduct = this.sumQuantities(items);
    const reserved = new Map<string, number>();
    for (const [productId, qty] of qtyByProduct) {
        const updated = await this.productModel
            .findOneAndUpdate(
                { _id: shapeIntoMongooseObjectId(productId), productLeftCount: { $gte: qty } },
                { $inc: { productLeftCount: -qty } }
            )
            .exec();
        if (!updated) {
            await this.restoreStock(reserved);
            throw new Errors(HttpCode.BAD_REQUEST, Message.OUT_OF_STOCK);
        }
        reserved.set(productId, qty);
    }

    const amount = items.reduce((acc, item) => acc + item.itemPrice * item.itemQuantity, 0);
    const delivery = amount < 100 ? 5 : 0;

    let orderId: ObjectId | undefined;
    try {
        const newOrderDoc = await this.orderModel.create({
            orderTotal: amount + delivery,
            orderDelivery: delivery,
            memberId: memberId,
        });
        const newOrder = newOrderDoc.toObject() as Order;
        orderId = newOrder._id;
        await this.recordOrderItems(orderId, items);
        return newOrder;
    } catch (err) {
        console.log("Error, model: createOrder:", err);
        // Roll back: no order without its items, and give the stock back.
        if (orderId) {
            await this.orderItemModel.deleteMany({ orderId }).exec().catch(() => {});
            await this.orderModel.deleteOne({ _id: orderId }).exec().catch(() => {});
        }
        await this.restoreStock(reserved);
        throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
    }
    }

    private async recordOrderItems(orderId: ObjectId, items: OrderItemInput[]): Promise<void> {
        await this.orderItemModel.insertMany(
            items.map((item) => ({ ...item, orderId }))
        );
    }

    private sumQuantities(items: { productId: any; itemQuantity: number }[]): Map<string, number> {
        const result = new Map<string, number>();
        for (const item of items) {
            const key = String(item.productId);
            result.set(key, (result.get(key) ?? 0) + item.itemQuantity);
        }
        return result;
    }

    private async restoreStock(qtyByProduct: Map<string, number>): Promise<void> {
        await Promise.all(
            [...qtyByProduct].map(([productId, qty]) =>
                this.productModel
                    .updateOne(
                        { _id: shapeIntoMongooseObjectId(productId) },
                        { $inc: { productLeftCount: qty } }
                    )
                    .exec()
                    .catch((err: unknown) => console.log("Error, restoreStock:", productId, err))
            )
        );
    }

    public async getMyOrders(member: Member, inquiry: OrderInquiry): Promise<Order[]> {
     const memberId = shapeIntoMongooseObjectId(member._id);
     const matches = {memberId: memberId, orderStatus: inquiry.orderStatus}

     const result = await this.orderModel.aggregate([
        {$match: matches},
        {$sort: {updatedAt: -1}},
        {$skip: (inquiry.page -1)* inquiry.limit},
        {$limit: inquiry.limit},
        {
            $lookup: {
                from: "orderItems",
                localField: "_id",
                foreignField:"orderId",
                as:"orderItems",
            },
        },
        {
            $lookup: {
                from: "products",
                localField: "orderItems.productId",
                foreignField:"_id",
                as: "productData"
            }
        }

     ]).exec();
     if(!result) throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
return result;
    }

    public async updateOrder (
    member: Member, 
    input: OrderUpdateInput
  ): Promise<Order>{
    const memberId = shapeIntoMongooseObjectId(member._id),
    orderId = shapeIntoMongooseObjectId(input.orderId),
    orderStatus = input.orderStatus;

    const isCancel = orderStatus === OrderStatus.DELETE;
    const result = await this.orderModel
    .findOneAndUpdate(
    {
        memberId: memberId,
        _id: orderId,
        // Cancelling only applies to an order that isn't already cancelled,
        // so stock is never given back twice.
        ...(isCancel ? { orderStatus: { $ne: OrderStatus.DELETE } } : {}),
    },
    {orderStatus: orderStatus}, 
    {new: true}
)
.exec();

if(!result) throw new Errors(HttpCode.NOT_MODIFIED, Message.UPDATE_FAILED);

if (isCancel) {
    const orderItems = await this.orderItemModel.find({ orderId }).lean().exec();
    await this.restoreStock(this.sumQuantities(orderItems as any[]));
}

if(orderStatus === OrderStatus.PROCESS) {
    await this.memberService.addUserPoint(member, 1);
}
  return result.toObject() as Order;
   }

   public async getAllOrders(): Promise<Order[]> {
    try {
        const result = await this.orderModel
            .find({})
            .sort({ createdAt: -1 })
            .exec();
        
        if (!result) throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
        
        return result as unknown as Order[];
    } catch (error) {
        console.error('Error getting all orders:', error);
        throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
    }
   }
}



export default OrderService;