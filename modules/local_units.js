/**
 * Selling units the store adds itself, such as a pack between the piece and the carton.
 * Zoho does not know them: a sale in one posts to Zoho in base units (see zoho_invoice_units.js).
 */
const { normalizeUnit } = require('./zoho_invoice_units');

const ALLOWED = ['pcs', 'sachet', 'roll', 'pack', 'dzn', 'jar', 'tin', 'can', 'btl', 'box', 'bag', 'ctn'];

const symbolOf = u => normalizeUnit(u?.unit_symbol || u?.name);
const bulkUnits = item => (item.units || []).filter(u => u && !u.is_base);

// The biggest unit's price is the item's bulk price, wherever that unit sits in the list.
function refreshBulkPrice(item) {
  const top = bulkUnits(item).reduce((a, b) => (!a || Number(b.conversion_ratio) > Number(a.conversion_ratio) ? b : a), null);
  item.carton_price = top && top.price != null ? top.price : item.retail_price;
}

function hasUnsyncedSale(sales, itemId, symbol) {
  return (sales || []).some(s => s && s.status !== 'SYNCED' && !s.zoho_stock_deducted &&
    (s.line_items || []).some(l => String(l.item_id) === String(itemId) && normalizeUnit(l.unit) === symbol));
}

/** Add a unit, or change the size or price of one added here. Changes item. Throws with a message for the user. */
function saveLocalUnit(item, { unit, ratio, price }, sales) {
  const symbol = normalizeUnit(unit);
  const size = Number(ratio);
  const amount = Math.round(Number(price));
  if (!ALLOWED.includes(symbol)) throw new Error('Choose a unit from the list.');
  if (!Array.isArray(item.units) || !item.units.some(u => u.is_base)) throw new Error(`${item.name} has no base unit. Pull from Zoho first.`);
  const base = item.units.find(u => u.is_base);
  const baseSymbol = symbolOf(base);
  if (!Number.isInteger(size) || size < 2 || size > 10000) throw new Error(`Enter how many ${baseSymbol} are inside, as a whole number of 2 or more.`);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error('Enter a price greater than zero.');

  const existing = item.units.find(u => symbolOf(u) === symbol);
  if (existing && !existing.is_local_unit) throw new Error(`${item.name} already has ${symbol.toUpperCase()} from Zoho. Change its price in the list.`);

  const known = existing || (item.retired_units || []).find(u => symbolOf(u) === symbol);
  if (known && Number(known.conversion_ratio) !== size && hasUnsyncedSale(sales, item.id, symbol)) {
    throw new Error(`A ${symbol.toUpperCase()} sale of ${item.name} has not reached Zoho yet. Sync it first, then change the size.`);
  }

  const next = {
    name: symbol,
    label: `${symbol.toUpperCase()} (${size} ${baseSymbol})`,
    price: amount,
    is_base: false,
    is_local_unit: true,
    conversion_ratio: size,
    unit_conversion_id: '',
    unit_symbol: symbol,
    cost: Math.round((Number(item.cost_price) || 0) * size * 100) / 100
  };
  // New units go last: open carts refer to a unit by its position.
  if (existing) Object.assign(existing, next);
  else item.units.push(next);
  item.retired_units = (item.retired_units || []).filter(u => symbolOf(u) !== symbol);
  if (!item.retired_units.length) delete item.retired_units;
  refreshBulkPrice(item);
  return item;
}

/** Remove a unit added here. Its size is kept aside so sales already made in it still convert correctly. */
function removeLocalUnit(item, unit) {
  const symbol = normalizeUnit(unit);
  const found = (item.units || []).find(u => symbolOf(u) === symbol);
  if (!found) throw new Error(`${item.name} has no ${symbol.toUpperCase()} unit.`);
  if (!found.is_local_unit) throw new Error(`${symbol.toUpperCase()} comes from Zoho and cannot be removed here.`);
  item.units = item.units.filter(u => u !== found);
  item.retired_units = [...(item.retired_units || []).filter(u => symbolOf(u) !== symbol), found];
  refreshBulkPrice(item);
  return item;
}

module.exports = { saveLocalUnit, removeLocalUnit, refreshBulkPrice };
