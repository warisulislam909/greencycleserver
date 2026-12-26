import mongoose from 'mongoose';
const { Schema, model } = mongoose;
const t = { timestamps: true };
export const Category = model('Category', new Schema({ name:{type:String,required:true,unique:true}, description:String, image:{type:String,required:true}, examples:[String], price:{type:Number,required:true,min:0}, active:{type:Boolean,default:true} }, t));
export const Area = model('Area', new Schema({ name:{type:String,required:true}, city:String, description:String, active:{type:Boolean,default:true} }, t));
export const Center = model('Center', new Schema({ name:{type:String,required:true,unique:true}, city:String, description:String, active:{type:Boolean,default:true} }, t));
export const Request = model('Request', new Schema({
  number:{type:String,unique:true}, customerId:String, customerName:String, operatorId:String,
  items:[{ categoryId:Schema.Types.ObjectId, name:String, price:Number, estimated:Number, actual:Number, description:String, image:String,
    recyclable:Number, nonRecyclable:Number, center:String, notes:String, processing:{type:String,enum:['PENDING','PROCESSED'],default:'PENDING'} }],
  areaId:Schema.Types.ObjectId, address:String, preferredDate:Date, slot:String, instructions:String,
  scheduledDate:Date, scheduledSlot:String, collectedAt:Date, proof:String, collectionNotes:String, rejectionReason:String,
  estimatedFee:Number, finalFee:Number, sessionId:String,
  status:{type:String,default:'REQUESTED',enum:['REQUESTED','APPROVED','REJECTED','SCHEDULED','COLLECTED','AWAITING_PAYMENT','PAID','COMPLETED','CANCELLED']},
  paymentStatus:{type:String,default:'UNPAID',enum:['UNPAID','PENDING','PAID','FAILED']}
}, t));
export const Payment = model('Payment', new Schema({ requestId:{type:Schema.Types.ObjectId,unique:true}, customerId:String, transactionId:{type:String,unique:true}, amount:Number, method:String, status:String }, t));
export const Notification = model('Notification', new Schema({ userId:String, message:String, read:{type:Boolean,default:false} }, t));
