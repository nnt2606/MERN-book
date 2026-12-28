import  {Order}  from "../models/orderModel.js";
import User from "../models/userModels.js";
import { Copy } from "../models/copyModel.js";
import logActivity from "../config/logger.js";
import ROLE_LIST from "../config/role.js";
import { SHIPPING_CHARGE } from "../config/shipping.js";

const CART_DETAILS = {path:'cart.copyId', model:'Copy', populate:[ {path:'bookId', model:'Book'}, {path:'discount', model: 'DiscountBook'}]};

class OrderError extends Error {
    constructor(status, message){
        super(message);
        this.status = status;
    }
}

const isAdmin = (req) => {
    const roles = Object.values(req.roles ?? {});
    return roles.includes(ROLE_LIST.ADMIN) || roles.includes(ROLE_LIST.SUPERADMIN);
}

// Checks the quantities and prices the cart from the database, never from the request.
const priceCart = (cart) => {
    let subtotal = 0;
    let discount = 0;
    for(const {copyId: copy, quantity} of cart){
        if(!Number.isInteger(quantity) || quantity < 1){
            throw new OrderError(400, 'Cart contains an invalid quantity');
        }
        const amount = copy.price * quantity;
        subtotal += amount;
        if(copy.discount?.status){
            const percent = Math.min(Math.max(copy.discount.discountNumber, 0), 100);
            discount += amount * percent / 100;
        }
    }
    return {subtotal, discount};
}

// The stock check and the decrement are one atomic update, so two orders can
// not both take the last copy.
const reserveStock = async (copyId, quantity) => {
    const result = await Copy.updateOne(
        {_id: copyId, inStock: {$gte: quantity}},
        {$inc: {inStock: -quantity, onHold: quantity}}
    );
    return result.modifiedCount === 1;
}

const releaseStock = (items) => Promise.all(items.map(({copyId, quantity}) =>
    Copy.updateOne({_id: copyId}, {$inc: {inStock: quantity, onHold: -quantity}})
));

export const createOrder = async (req, res) =>{
    const userId = req._id;
    const reserved = [];
    let claimedCart = null;
    try{
        const {userNote} = req.body;

        // Take the cart in one step so a double click can not order it twice.
        const user = await User.findOneAndUpdate(
            {_id: userId, 'cart.0': {$exists: true}, address: {$exists: true, $ne: null}},
            {$set: {cart: []}},
            {new: false}
        );
        if(!user){
            throw new OrderError(400, 'Your cart or delivery address is empty');
        }
        claimedCart = user.cart.map(({copyId, quantity}) => ({copyId, quantity}));

        await user.populate(CART_DETAILS);
        if(user.cart.some(({copyId}) => !copyId)){
            // Do not put deleted books back, they would block every later order
            claimedCart = user.cart.filter(({copyId}) => copyId).map(({copyId, quantity}) => ({copyId: copyId._id, quantity}));
            throw new OrderError(409, 'A book that is no longer sold was removed from your cart');
        }
        const {subtotal, discount} = priceCart(user.cart);

        for(const item of claimedCart){
            if(!await reserveStock(item.copyId, item.quantity)){
                throw new OrderError(409, 'A book in your cart does not have enough stock');
            }
            reserved.push(item);
        }

        const {_id, ...address} = user.address.toObject();
        const order = await Order.create({
            userId,
            userNote,
            subtotal,
            discount,
            shippingcharge: SHIPPING_CHARGE,
            totalPayment: subtotal - discount + SHIPPING_CHARGE,
            address,
            cart: claimedCart
        });

        await logActivity(req._id, 'CREATE NEW ORDER', order._id, 'Order', order);
        res.status(200).json(order);
    }catch(error){
        // No order was created: give back the stock and the cart.
        try{
            await releaseStock(reserved);
            if(claimedCart){
                await User.updateOne({_id: userId}, {$push: {cart: {$each: claimedCart, $position: 0}}});
            }
        }catch(rollbackError){
            console.error('Could not undo failed order:', rollbackError);
        }
        res.status(error.status ?? 500).json({message: error.message});
    }
}

export const getOrderDetails = async(req, res) =>{
    try{
        const {_id} = req.body;
        const filter = isAdmin(req) ? {_id} : {_id, userId: req._id};
        const order = await Order.findOne(filter).populate({path:'userId', model:'User', select:'name email'}).populate(CART_DETAILS);
        if(!order){
            return res.status(404).json({message: 'Order not found'});
        }
        res.status(200).json(order);
    }catch(error){
        res.status(408).json({message: error.message});
    }
}

export const getOrderByUser = async(req, res) =>{
    try{
        const userId = req._id;
        const order = await Order.find({userId: userId}).populate({path:'cart.copyId', model:'Copy', populate:[ {path:'bookId', model:'Book'}, {path:'discount', model: 'DiscountBook'}]}).sort({ createdAt: -1 })
        if(!order){
            return res.status(400).json({message: 'Order not found'});
        }
        res.status(200).json(order);
    }catch(error){
        res.status(408).json({message: error.message});
    }
}

export const getOrderByAdmin = async(req, res) =>{
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 10;
    const startIndex = (page - 1) * limit;

    try{
        const order = await Order.find().skip(startIndex).limit(limit).populate({path:'cart.copyId', model:'Copy', populate:[ {path:'bookId', model:'Book'}, {path:'discount', model: 'DiscountBook'}]}).sort({available: -1, createdAt: -1 })
        const totalItems = await Order.countDocuments();
        if(!order){
            return res.status(400).json({message: 'Order not found'});
        }
        res.status(200).json({
            order,
            totalRecords: totalItems,
            totalPages: Math.ceil(totalItems / limit),
            currentPage: page
          });
    }catch(error){
        res.status(408).json({message: error.message});
    }
}

export const updateOrderDeliveryByAdmin = async(req, res) =>{
    try{
        const{_id} = req.body;
        const order = await Order.findOneAndUpdate(
            {_id, status: {$in: ['On pending', 'On waiting process']}},
            {status: 'On delivery'},
            {new: true}
        );
        if(!order){
            return res.status(409).json({message: 'This order can not be delivered'});
        }
        await logActivity(req._id, 'UPDATE ORDER DELIVERY', order._id, 'Order', order.status);
        const orderResponse = await Order.find().populate(CART_DETAILS).sort({ createdAt: -1 })
        res.status(200).json(orderResponse);
    }catch(error){
        res.status(408).json({message: error.message});
    }
}

export const deleteOrderByUser = async(req, res) =>{
    try{
        const {_id, note} = req.body;
        const update = {$set: {status: 'On waiting process'}};
        if(note){
            update.$push = {userNote: note};
        }
        const order = await Order.findOneAndUpdate(
            {_id, userId: req._id, status: 'On pending'},
            update,
            {new: true}
        ).populate(CART_DETAILS);
        if(!order){
            return res.status(409).json({message: 'This order can not be cancelled'});
        }
        await logActivity(req._id, 'CANCEL ORDER BY USER', order._id, 'Order', note);
        res.status(200).json(order);
    }catch(error){
        res.status(408).json({message: error.message});
    }
}

export const deleteOrderByAdmin = async(req, res) =>{
    try{
        const{_id, note} = req.body;
        // Matching on the status means stock is returned once, even if two admins cancel.
        const order = await Order.findOneAndUpdate(
            {_id, status: {$nin: ['Done', 'Cancel']}},
            {status: 'Cancel', available: false},
            {new: true}
        );
        if(!order){
            return res.status(409).json({message: 'This order can not be cancelled'});
        }
        await releaseStock(order.cart);
        await logActivity(req._id, 'CANCEL ORDER BY ADMIN', order._id, 'Order', note);
        const orderResponse = await Order.find().populate(CART_DETAILS).sort({ createdAt: -1 })
        res.status(200).json(orderResponse);
    }catch(error){
        res.status(408).json({message: error.message});
    }
}

export const finishOrderByUser  = async(req, res) =>{
    try{
        const{_id} = req.body;
        const order = await Order.findOneAndUpdate(
            {_id, userId: req._id, status: 'On delivery'},
            {status: 'Done', available: false},
            {new: true}
        );
        if(!order){
            return res.status(409).json({message: 'This order can not be finished'});
        }
        // inStock was already reduced when the order was created
        await Promise.all(order.cart.map(({copyId, quantity}) =>
            Copy.updateOne({_id: copyId}, {$inc: {onHold: -quantity, sold: quantity}})
        ));
        await order.populate(CART_DETAILS);
        await logActivity(req._id, 'FINISH ORDER', order._id, 'Order');
        res.status(200).json(order);
    }catch(error){
        res.status(408).json({message: error.message});
    }
}

export const getStatistic = async(req, res) =>{
    try{
        const {month} = req.body;
        const now = new Date();
        const year = now.getFullYear();
        const startOfMonth = new Date(year, month-1, 1);
        const endOfMonth = new Date(year, month, 1);


        const pipeline = [{
            $match: {
                updatedAt: {
                    $gte: startOfMonth, // Assuming inputMonth is a valid date string or Date object
                    $lt: endOfMonth
                },
                status: 'Done' 
            },
        },
        // {
        //     $unwind: '$cart'
        // },
        {
            $group: {
                _id: null,
                totalPayment: { $sum: '$totalPayment' },
                totalProductSale: { $sum:{ $sum: '$cart.quantity' } },
                orders: { $push: '$$ROOT' } 
            }
        }
        ];
    const result = await Order.aggregate(pipeline);

    if(result.length > 0) {
        res.status(200).json({
            totalPayment: result[0].totalPayment,
            totalProductSale: result[0].totalProductSale,
            orders: result[0].orders
        })
    }else{
        res.status(200).json({
            totalPayment: 0,
            totalProductSale: 0
        })
    }



    }catch(error){
        res.status(408).json({message: error.message});
    }
}

