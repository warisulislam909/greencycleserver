import mongoose from 'mongoose';
import { Category, Area } from './src/models.js';
await mongoose.connect(process.env.MONGODB_URI);
const list = [['Plastic', 'Bottles and containers', ['Water bottles', 'Food boxes'], 20], ['Paper', 'Newspapers and cartons', ['Books', 'Cardboard'], 15], ['Glass', 'Jars and bottles', ['Jars', 'Drink bottles'], 10]];
for (const [name, description, examples, price] of list) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="#065f46"/><text x="200" y="112" font-size="40" fill="white" text-anchor="middle">${name}</text></svg>`;
  await Category.updateOne({ name }, { description, examples, price, active: true, image: 'data:image/svg+xml,' + encodeURIComponent(svg) }, { upsert: true });
}
await Area.updateOne({ name: 'Bagerhat Sadar' }, { city: 'Bagerhat', description: 'Town area', active: true }, { upsert: true });
console.log('Categories:', await Category.countDocuments({ active: true }), 'Areas:', await Area.countDocuments({ active: true }));
await mongoose.disconnect();
