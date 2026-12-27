import express from 'express';
import cors from 'cors';
import mongoose from 'mongoose';
import Stripe from 'stripe';
import { randomUUID } from 'crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { GoogleGenAI } from '@google/genai';
import { Category, Area, Request, Payment, Notification, Center } from './models.js';

const { CLIENT_URL, MONGODB_URI, PORT = 5000 } = process.env;
const app = express();
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const jwks = createRemoteJWKSet(new URL('/api/auth/jwks', CLIENT_URL));
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const notify = (userId, message) => Notification.create({ userId, message });
const users = () => mongoose.connection.db.collection('user');
const money = n => Math.round(n * 100) / 100;

async function markPaid(session) {
  if (session.payment_status !== 'paid') return;
  const r = await Request.findById(session.metadata.requestId);
  if (!r || session.amount_total !== Math.round(r.finalFee * 100)) fail(400, 'Payment mismatch');
  await Payment.updateOne({ requestId: r._id }, { $setOnInsert: { customerId: r.customerId, transactionId: session.payment_intent, amount: r.finalFee, method: 'card', status: 'PAID' } }, { upsert: true });
  const done = await Request.updateOne({ _id: r._id, status: 'AWAITING_PAYMENT' }, { status: 'PAID', paymentStatus: 'PAID' });
  if (done.modifiedCount) await notify(r.customerId, `Payment completed for ${r.number}`);
}

app.use(cors({ origin: CLIENT_URL }));
app.post('/api/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  let event;
  try { event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET); }
  catch { return res.sendStatus(400); }
  const s = event.data.object;
  if (event.type === 'checkout.session.completed') await markPaid(s);
  if (['checkout.session.expired','checkout.session.async_payment_failed'].includes(event.type))
    await Request.updateOne({ sessionId: s.id, paymentStatus: 'PENDING' }, { paymentStatus: 'FAILED' });
  res.sendStatus(200);
});
app.use(express.json());

const auth = (...roles) => async (req, res, next) => {
  let payload;
  try { ({ payload } = await jwtVerify(req.headers.authorization?.replace('Bearer ', ''), jwks, { issuer: CLIENT_URL, audience: CLIENT_URL })); }
  catch { fail(401, 'Please log in'); }
  const u = await users().findOne({ _id: new mongoose.Types.ObjectId(payload.sub) });
  if (!u || u.active === false || (roles.length && !roles.includes(u.role))) fail(403, 'Access denied');
  req.user = { id: payload.sub, name: u.name, role: u.role };
  next();
};
// ownership: customers and operators only ever match their own records
const scope = u => u.role === 'ADMIN' ? {} : u.role === 'OPERATOR' ? { operatorId: u.id } : { customerId: u.id };
async function move(req, from, changes, message) {
  const r = await Request.findOneAndUpdate({ _id: req.params.id, ...scope(req.user), status: { $in: from } }, changes, { new: true });
  if (!r) fail(409, 'Not allowed for this request');
  if (message) await notify(r.customerId, `${r.number}: ${message}`);
  return r;
}

app.get('/', (req, res) => res.send('GreenCycle API is running'));
app.get('/api/categories', async (req, res) => res.json(await Category.find({ active: true })));
app.get('/api/centers', auth(), async (req, res) => res.json(await Center.find({ active: true })));
app.get('/api/areas', async (req, res) => res.json(await Area.find({ active: true })));
for (const [path, Model] of [['categories', Category], ['areas', Area], ['centers', Center]]) {
  app.get(`/api/admin/${path}`, auth('ADMIN'), async (req, res) => res.json(await Model.find()));
  app.post(`/api/admin/${path}`, auth('ADMIN'), async (req, res) => res.status(201).json(await Model.create(req.body)));
  app.patch(`/api/admin/${path}/:id`, auth('ADMIN'), async (req, res) => res.json(await Model.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true })));
  app.delete(`/api/admin/${path}/:id`, auth('ADMIN'), async (req, res) => {
    const key = { areas: 'areaId', categories: 'items.categoryId', centers: 'items.center' }[path];
    const value = path === 'centers' ? (await Center.findById(req.params.id))?.name || fail(404, 'Not found') : req.params.id;
    const used = await Request.exists({ [key]: value });
    used ? await Model.findByIdAndUpdate(req.params.id, { active: false }) : await Model.findByIdAndDelete(req.params.id);
    res.json({ deactivated: !!used });
  });
}

app.post('/api/requests', auth('CUSTOMER'), async (req, res) => {
  const { items, areaId, address, preferredDate, slot, instructions } = req.body;
  if (!items?.length || !address?.trim() || !slot || !(new Date(preferredDate) > new Date())) fail(400, 'Fill all fields with a future date');
  if (!await Area.exists({ _id: areaId, active: true })) fail(400, 'Area not available');
  const cats = await Category.find({ _id: { $in: items.map(i => i.categoryId) }, active: true });
  const saved = items.map(i => {
    const c = cats.find(c => c.id === i.categoryId);
    if (!c || !(Number(i.estimated) > 0)) fail(400, 'Invalid category or weight');
    return { categoryId: c._id, name: c.name, price: c.price, estimated: Number(i.estimated), description: i.description, image: i.image };
  });
  if (cats.length !== items.length) fail(400, 'Duplicate category');
  const r = await Request.create({ number: 'WR-' + randomUUID().slice(0, 8).toUpperCase(), customerId: req.user.id, customerName: req.user.name,
    items: saved, areaId, address, preferredDate, slot, instructions, estimatedFee: money(saved.reduce((s, i) => s + i.estimated * i.price, 0)) });
  for (const a of await users().find({ role: 'ADMIN' }).toArray()) await notify(String(a._id), `New request ${r.number}`);
  res.status(201).json(r);
});
app.get('/api/requests', auth(), async (req, res) => {
  const { status, paymentStatus, search, page = 1 } = req.query;
  const q = { ...scope(req.user) };
  if (status) q.status = String(status);
  if (paymentStatus) q.paymentStatus = String(paymentStatus);
  if (search) { const s = String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); q.$or = ['number','customerName'].map(k => ({ [k]: new RegExp(s, 'i') })); }
  const [data, total] = await Promise.all([Request.find(q).sort(req.query.sort === 'oldest' ? 'createdAt' : '-createdAt').skip((Math.max(+page || 1, 1) - 1) * 10).limit(10), Request.countDocuments(q)]);
  res.json({ data, total });
});
app.get('/api/requests/:id', auth(), async (req, res) => {
  const r = await Request.findOne({ _id: req.params.id, ...scope(req.user) }) || fail(404, 'Not found');
  const operator = r.operatorId ? await users().findOne({ _id: new mongoose.Types.ObjectId(r.operatorId) }, { projection: { _id: 0, name: 1, phone: 1 } }) : null;
  const customer = await users().findOne({ _id: new mongoose.Types.ObjectId(r.customerId) }, { projection: { _id: 0, name: 1, email: 1, phone: 1 } });
  res.json({ ...r.toObject(), operator, customer });
});
app.post('/api/requests/:id/cancel', auth('CUSTOMER','ADMIN'), async (req, res) => res.json(await move(req, ['REQUESTED','APPROVED','SCHEDULED'], { status: 'CANCELLED' })));
app.post('/api/requests/:id/assign', auth('ADMIN'), async (req, res) => {
  const op = await users().findOne({ _id: new mongoose.Types.ObjectId(String(req.body.operatorId)), role: 'OPERATOR', active: { $ne: false } });
  if (!op) fail(400, 'Select an active operator');
  const r = await move(req, ['REQUESTED','APPROVED','SCHEDULED'], { status: 'APPROVED', operatorId: String(op._id) }, 'Request approved');
  await notify(String(op._id), `Assigned: ${r.number}`);
  res.json(r);
});
app.post('/api/requests/:id/reject', auth('ADMIN'), async (req, res) => {
  if (!req.body.reason?.trim()) fail(400, 'Reason required');
  res.json(await move(req, ['REQUESTED','APPROVED','SCHEDULED'], { status: 'REJECTED', rejectionReason: req.body.reason }, 'Request rejected'));
});
app.post('/api/requests/:id/schedule', auth('OPERATOR'), async (req, res) => {
  const { date, slot } = req.body;
  if (!date || !slot) fail(400, 'Date and time required');
  res.json(await move(req, ['APPROVED','SCHEDULED'], { status: 'SCHEDULED', scheduledDate: date, scheduledSlot: slot }, 'Pickup scheduled'));
});
app.post('/api/requests/:id/collect', auth('OPERATOR'), async (req, res) => {
  const r = await Request.findOne({ _id: req.params.id, ...scope(req.user) }) || fail(404, 'Not found');
  for (const i of r.items) {
    i.actual = Number(req.body.weights?.[i.categoryId]);
    if (!(i.actual >= 0)) fail(400, `Weight required for ${i.name}`);
  }
  const finalFee = money(r.items.reduce((s, i) => s + i.actual * i.price, 0));
  if (finalFee < 1) fail(400, 'Total is below the payable minimum');
  res.json(await move(req, ['SCHEDULED'], { items: r.items, finalFee, collectedAt: new Date(), proof: req.body.proof, collectionNotes: req.body.notes, status: 'AWAITING_PAYMENT' }, `Waste collected. Fee: ${finalFee}`));
});
app.post('/api/requests/:id/pay', auth('CUSTOMER'), async (req, res) => {
  const r = await Request.findOne({ _id: req.params.id, ...scope(req.user), status: 'AWAITING_PAYMENT' }) || fail(409, 'Nothing to pay');
  if (r.sessionId) {
    const old = await stripe.checkout.sessions.retrieve(r.sessionId);
    if (old.status === 'open') return res.json({ url: old.url });
    if (old.payment_status === 'paid') { await markPaid(old); fail(409, 'Already paid'); }
  }
  const back = `${CLIENT_URL}/dashboard/payments/result?request=${r.id}`;
  const s = await stripe.checkout.sessions.create({ mode: 'payment', metadata: { requestId: r.id }, success_url: back, cancel_url: back + '&cancelled=1',
    line_items: [{ quantity: 1, price_data: { currency: 'bdt', unit_amount: Math.round(r.finalFee * 100), product_data: { name: r.number } } }] },
    { idempotencyKey: `${r.id}-${r.sessionId || 'first'}` });
  await r.updateOne({ sessionId: s.id, paymentStatus: 'PENDING' });
  res.json({ url: s.url });
});
app.post('/api/requests/:id/verify', auth('CUSTOMER'), async (req, res) => {
  const q = { _id: req.params.id, ...scope(req.user) };
  const r = await Request.findOne(q) || fail(404, 'Not found');
  if (r.sessionId && r.status === 'AWAITING_PAYMENT') {
    const s = await stripe.checkout.sessions.retrieve(r.sessionId);
    await markPaid(s);
    if (s.status === 'expired') await Request.updateOne({ _id: r._id, status: 'AWAITING_PAYMENT' }, { paymentStatus: 'FAILED' });
  }
  res.json(await Request.findOne(q));
});
app.post('/api/requests/:id/recycle', auth('OPERATOR'), async (req, res) => {
  const r = await Request.findOne({ _id: req.params.id, ...scope(req.user), status: 'PAID' }) || fail(409, 'Payment required first');
  const { categoryId, recyclable, nonRecyclable, center, notes } = req.body;
  const i = r.items.find(i => String(i.categoryId) === categoryId) || fail(404, 'Category not found');
  if (!(recyclable >= 0 && nonRecyclable >= 0) || Math.abs(Number(recyclable) + Number(nonRecyclable) - i.actual) > 0.001) fail(400, 'Weights must add up to actual weight');
  if (center && !await Center.exists({ name: String(center), active: true })) fail(400, 'Select an active recycling center');
  Object.assign(i, { recyclable, nonRecyclable, center, notes, processing: 'PROCESSED' });
  res.json(await r.save());
});
app.post('/api/requests/:id/complete', auth('OPERATOR'), async (req, res) => {
  const r = await Request.findById(req.params.id);
  if (r?.items.some(i => i.processing !== 'PROCESSED')) fail(409, 'Process every category first');
  res.json(await move(req, ['PAID'], { status: 'COMPLETED' }, 'Recycling completed'));
});
app.get('/api/my-stats', auth('CUSTOMER'), async (req, res) => {
  const mine = { customerId: req.user.id };
  const [status, waste, paid, recent] = await Promise.all([
    Request.aggregate([{ $match: mine }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    Request.aggregate([{ $match: mine }, { $unwind: '$items' }, { $group: { _id: null, total: { $sum: '$items.actual' } } }]),
    Payment.aggregate([{ $match: { ...mine, status: 'PAID' } }, { $group: { _id: null, total: { $sum: '$amount' } } }]),
    Request.find(mine).sort('-createdAt').limit(5)
  ]);
  res.json({ status, collected: waste[0]?.total || 0, paid: paid[0]?.total || 0, recent });
});
app.get('/api/payments', auth('CUSTOMER'), async (req, res) => {
  const list = await Payment.find({ customerId: req.user.id }).sort('-createdAt').lean();
  const reqs = await Request.find({ _id: { $in: list.map(p => p.requestId) } }, 'number').lean();
  res.json(list.map(p => ({ ...p, number: reqs.find(r => String(r._id) === String(p.requestId))?.number })));
});
const findOperator = async id => (mongoose.isValidObjectId(id) && await users().findOne({ _id: new mongoose.Types.ObjectId(id), role: 'OPERATOR' })) || fail(404, 'Operator not found');
app.get('/api/admin/operators/:id', auth('ADMIN'), async (req, res) => {
  const o = await findOperator(req.params.id);
  const requests = await Request.find({ operatorId: req.params.id }).sort('-createdAt');
  res.json({ name: o.name, email: o.email, phone: o.phone, active: o.active !== false, requests });
});
app.patch('/api/admin/operators/:id', auth('ADMIN'), async (req, res) => {
  const o = await findOperator(req.params.id);
  const { name, phone, active } = req.body;
  const changes = {};
  if (name !== undefined) changes.name = String(name).trim() || fail(400, 'Name required');
  if (phone !== undefined) changes.phone = /^\+?[0-9]{11,14}$/.test(phone) ? phone : fail(400, 'Invalid phone number');
  if (typeof active === 'boolean') changes.active = active;
  await users().updateOne({ _id: o._id }, { $set: changes });
  res.json({ ok: true });
});
app.delete('/api/admin/operators/:id', auth('ADMIN'), async (req, res) => {
  const o = await findOperator(req.params.id);
  if (await Request.exists({ operatorId: req.params.id })) {
    await users().updateOne({ _id: o._id }, { $set: { active: false } });
    return res.json({ deactivated: true });
  }
  for (const name of ['session', 'account']) await mongoose.connection.db.collection(name).deleteMany({ userId: { $in: [o._id, req.params.id] } });
  await users().deleteOne({ _id: o._id });
  res.json({ deactivated: false });
});
app.get('/api/notifications', auth(), async (req, res) => res.json(await Notification.find({ userId: req.user.id }).sort('-createdAt').limit(30)));
app.get('/api/admin/operators', auth('ADMIN'), async (req, res) => res.json(await users().find({ role: 'OPERATOR' }, { projection: { name: 1, email: 1, phone: 1, active: 1 } }).toArray()));
app.get('/api/stats', auth('ADMIN', 'OPERATOR'), async (req, res) => {
  const [result] = await Request.aggregate([{ $match: scope(req.user) }, { $facet: {
    monthly: [{ $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } }, total: { $sum: 1 } } }, { $sort: { _id: 1 } }],
    status: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
    category: [{ $unwind: '$items' }, { $group: { _id: '$items.name', collected: { $sum: '$items.actual' }, recycled: { $sum: '$items.recyclable' }, other: { $sum: '$items.nonRecyclable' } } }],
    area: [{ $group: { _id: '$areaId', total: { $sum: 1 } } }, { $lookup: { from: 'areas', localField: '_id', foreignField: '_id', as: 'a' } }, { $project: { _id: { $first: '$a.name' }, total: 1 } }],
    center: [{ $unwind: '$items' }, { $match: { 'items.center': { $nin: [null, ''] } } }, { $group: { _id: '$items.center', recycled: { $sum: '$items.recyclable' }, other: { $sum: '$items.nonRecyclable' } } }],
    revenue: [{ $match: { paymentStatus: 'PAID' } }, { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$updatedAt' } }, total: { $sum: '$finalFee' } } }]
  } }]);
  const [customers, operators] = await Promise.all(['CUSTOMER', 'OPERATOR'].map(role => users().countDocuments({ role })));
  if (req.user.role === 'ADMIN') result.revenue = await Payment.aggregate([{ $match: { status: 'PAID' } }, { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } }, total: { $sum: '$amount' } } }]);
  res.json({ ...result, customers, operators });
});
app.post('/api/ai/chat', auth('CUSTOMER'), async (req, res) => {
  const message = String(req.body.message || '').slice(0, 1000);
  if (!message) fail(400, 'Type a question');
  const names = (await Category.find({ active: true })).map(c => c.name).join(', ');
  const text = 'You are a recycling assistant. Reply briefly in the language of the user. Accepted categories: ' + names + '. To request a pickup: log in, choose categories, enter weights and address, review, submit. Never invent collection, payment or platform statistics.';
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + String(process.env.GEMINI_MODEL).trim() + ':generateContent';
  const r = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': String(process.env.GEMINI_API_KEY).trim() },
    body: JSON.stringify({ systemInstruction: { parts: [{ text }] }, contents: [{ role: 'user', parts: [{ text: message }] }] })
  }).catch(e => fail(502, e.name));
  const data = await r.json();
  if (!r.ok) fail(502, r.status + ' ' + data.error?.message);
  res.json({ reply: data.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || 'No answer. Try again.' });
});
app.use((err, req, res, next) => { console.error(err); if (err.code === 11000) err = { status: 409, message: 'That name already exists' }; else if (['ValidationError', 'CastError'].includes(err.name)) err = { status: 400, message: 'Please check the values you entered' }; const s = err.status || 500; res.status(s).json({ message: req.path === '/api/ai/chat' && s >= 500 ? 'The assistant is busy. Please try again.' : s < 500 ? err.message : 'Server error' }); });
await mongoose.connect(MONGODB_URI);
app.listen(PORT, () => console.log('API on', PORT));





