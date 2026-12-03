#!/usr/bin/env node
/**
 * Write the 3 Dec 2026 selling prices onto this machine's catalog.
 * Matches Zoho item ids. Changes piece and carton/bag prices only.
 * Stock, cost, and names are left as they are.
 *
 * Run on the main server, from the project folder:
 *   node scripts/apply_selling_prices.js
 */
const fs = require('fs');
const path = require('path');

const catalogPath = path.join(__dirname, '..', 'data', 'pos_catalog.json');

// id, expected name, piece price, carton or bag price
const PRICES = [
  ['1560234000000300516', 'BLUE PEARL COFFEE 50GM', 850, 18900],
  ['1560234000000298569', 'RAMBO COIL IN BAG', 300, 14500],
  ['1560234000000298272', 'KREMELA 12G SACHET', 780, 15500],
  ['1560234000000301649', 'NASCO 30G', 1300, 17500],
  ['1560234000000297843', 'EVA SOAP 135G', 2400, 27500],
  ['1560234000000299163', 'VEESPER XS/M9', 730, 7150],
  ['1560234000000301330', 'VEESEPER XS/S10', 7150, 7150],
  ['1560234000000301341', 'VEESEPER L/L46', 14500, 14500],
  ['1560234000000299174', 'VEESPER L/M50', 3700, 14500],
  ['1560234000000301968', 'VEESPER BY 54', 3700, 14500],
  ['1560234000000299185', 'VEESPER XL/M96', 7000, 20600],
  ['1560234000000301374', 'MAYA XS/L8', 7800, 7800],
  ['1560234000000301319', 'MAYA XS/M9', 7800, 7800],
  ['1560234000000301308', 'MAYA XS/S10', 7800, 7800],
  ['1560234000000299141', 'MAYA L/L46', 4200, 16650],
  ['1560234000000299130', 'MAYA L/M50', 4200, 16650],
  ['1560234000000299119', 'MAYA L/S54', 4200, 16650],
  ['1560234000000302386', 'MAYA XL/L87', 8100, 23650],
  ['1560234000000299152', 'MAYA XL/M96', 8100, 23650],
  ['1560234000000299053', 'SOFTCARE GOLD XS/L8', 930, 10700],
  ['1560234000000299042', 'SOFTCARE GOLD XS/M9', 930, 10700],
  ['1560234000000299031', 'SOFTCARE GOLD XS/S10', 930, 10700],
  ['1560234000000299086', 'SOFTCARE GOLD L/L46', 5600, 21800],
  ['1560234000000299075', 'SOFTCARE GOLD L/M50', 5600, 21800],
  ['1560234000000299064', 'SOFTCARE GOLD L/S54', 5600, 21800],
  ['1560234000000301044', 'SOFTCARE GOLD XL/L87', 10100, 29800],
  ['1560234000000299108', 'SOFTCARE GOLD SL/M96', 10100, 29800],
  ['1560234000000299097', 'SOFTCARE GOLD XL/S105', 10100, 29800]
];

if (!fs.existsSync(catalogPath)) {
  console.error('Catalog not found:', catalogPath);
  process.exit(1);
}

const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
const byId = new Map(catalog.map(item => [String(item.id), item]));
let changed = 0;
let already = 0;
const missing = [];

for (const [id, name, piece, bulk] of PRICES) {
  const item = byId.get(id);
  if (!item || item.name !== name) {
    missing.push(item ? `${name} (id belongs to ${item.name})` : name);
    continue;
  }
  const stock = item.stock;
  const onHand = item.stock_on_hand;
  const base = (item.units || []).find(u => u.is_base);
  const bulkUnit = (item.units || []).find(u => !u.is_base);
  const same = item.retail_price === piece
    && item.carton_price === bulk
    && (!base || base.price === piece)
    && (!bulkUnit || bulkUnit.price === bulk);
  if (same) {
    already++;
    console.log(`unchanged  ${name}`);
    continue;
  }
  const prevPiece = item.retail_price;
  const prevBulk = item.carton_price;
  item.retail_price = piece;
  item.carton_price = bulk;
  if (base) base.price = piece;
  if (bulkUnit) bulkUnit.price = bulk;
  if (item.stock !== stock || item.stock_on_hand !== onHand) {
    throw new Error('Stock changed on ' + name);
  }
  changed++;
  console.log(`${name}  piece ${prevPiece} -> ${piece}  carton/bag ${prevBulk} -> ${bulk}  stock ${stock}`);
}

if (missing.length) {
  console.error('Not updated:', missing.join(', '));
  process.exit(1);
}

if (changed > 0) {
  const backupsDir = path.join(__dirname, '..', 'backups');
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.copyFileSync(catalogPath, path.join(backupsDir, `pos_catalog_before_prices_${stamp}.json`));
  const tmp = catalogPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(catalog, null, 2), 'utf8');
  fs.renameSync(tmp, catalogPath);
}

console.log(`Done. ${changed} updated, ${already} already at the new price. Stock was not changed.`);
