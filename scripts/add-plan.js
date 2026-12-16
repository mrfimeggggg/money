require('dotenv').config();
const db = require('../db');
const [title, priceText, ...descriptionParts] = process.argv.slice(2);
const price = Number(priceText);
const description = descriptionParts.join(' ').trim();
if (!title || !Number.isSafeInteger(price) || price < 0) {
  console.error('Usage: npm run add:plan -- "Plan title" 50000 "Short description"');
  process.exit(1);
}
db.prepare('INSERT INTO packages (title, description, price_ugx, active) VALUES (?, ?, ?, 1)')
  .run(title.trim(), description, price);
console.log(`Added "${title}" at UGX ${price.toLocaleString('en-UG')}.`);
db.close();
