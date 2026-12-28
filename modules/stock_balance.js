/**
 * Local stock is the Zoho base-unit balance (pcs, roll, pack).
 * Carton / bag size converts a bulk sale into base units. It is never applied to the on-hand quantity.
 */

function roundQty(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseZohoStock(z) {
  if (!z || typeof z !== 'object') return null;
  const raw = (z.stock_on_hand !== undefined && z.stock_on_hand !== null && z.stock_on_hand !== '')
    ? z.stock_on_hand
    : ((z.available_stock !== undefined && z.available_stock !== null && z.available_stock !== '')
      ? z.available_stock
      : null);
  if (raw === null) return null;
  const n = Number(String(raw).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : null;
}

function getSellRatio(item, line) {
  if (!line || !line.unit) return 1;
  const soldUnit = [...(item?.units || []), ...(item?.retired_units || [])]
    .find(u => u.unit_symbol === line.unit || u.name === line.unit);
  if (!soldUnit) return 1;
  if (soldUnit.is_base) return 1;
  if (soldUnit.is_sub_unit && soldUnit.conversion_ratio > 0 && soldUnit.conversion_ratio < 1) {
    return soldUnit.conversion_ratio;
  }
  if (soldUnit.conversion_ratio > 1) return soldUnit.conversion_ratio;
  if (soldUnit.units_per_bulk) return soldUnit.units_per_bulk;
  if (soldUnit.conversion_ratio > 0 && soldUnit.conversion_ratio < 1) {
    return Math.round(1 / soldUnit.conversion_ratio);
  }
  return 1;
}

function soldBaseQuantity(item, line) {
  const qty = parseFloat(line?.quantity) || 0;
  return roundQty(qty * getSellRatio(item, line));
}

function replaceStockFromZoho(item, zohoStock) {
  if (!item || zohoStock === null || zohoStock === undefined || !Number.isFinite(Number(zohoStock))) {
    return item;
  }
  const qty = roundQty(zohoStock);
  item.stock = qty;
  item.stock_on_hand = qty;
  return item;
}

// refreshedIds: items whose stock was just replaced from Zoho. Others still carry their local
// deductions, so reserving again would count the same sale twice. Omit it to reserve on every item.
function applyPendingReservations(catalog, pendingSales, refreshedIds = null) {
  const byId = new Map((catalog || []).map(it => [String(it.id), it]));
  for (const sale of pendingSales || []) {
    if (!sale) continue;
    if (sale.status && sale.status !== 'PENDING_SYNC') continue;
    // Invoice is already in Zoho and only the payment is outstanding.
    if (sale.zoho_stock_deducted) continue;
    for (const line of sale.line_items || []) {
      const item = byId.get(String(line.item_id));
      if (!item) continue;
      if (refreshedIds && !refreshedIds.has(String(line.item_id))) continue;
      const soldBase = soldBaseQuantity(item, line);
      item.stock = Math.max(0, roundQty((parseFloat(item.stock) || 0) - soldBase));
    }
  }
  return catalog;
}

function mergePulledCatalog(liveCatalog, pulledCatalog) {
  const pulledById = new Map((pulledCatalog || []).map(it => [String(it.id), it]));
  const merged = [];
  const seen = new Set();

  for (const live of liveCatalog || []) {
    const id = String(live.id);
    seen.add(id);
    const pulled = pulledById.get(id);
    if (!pulled) {
      merged.push(live);
      continue;
    }
    live.stock = pulled.stock;
    live.stock_on_hand = pulled.stock_on_hand !== undefined ? pulled.stock_on_hand : pulled.stock;
    // Zoho owns the piece price. Carton / bag / pack prices stay local.
    const liveUnits = Array.isArray(live.units) ? live.units : [];
    const livePriceBySym = new Map();
    for (const u of liveUnits) {
      if (!u || u.is_base) continue;
      const key = String(u.unit_symbol || u.name || '').toLowerCase();
      if (key && u.price != null) livePriceBySym.set(key, u.price);
    }
    if (pulled.retail_price != null) live.retail_price = pulled.retail_price;
    if (Array.isArray(pulled.units) && pulled.units.length) {
      // Keep the till's order, because open carts refer to a unit by its position. Units added
      // on the till are taken from the till, so one added or removed during the pull stays that way.
      const keyOf = u => u.is_base ? 'base' : String(u.unit_symbol || u.name || '').toLowerCase();
      const fromZoho = new Map(pulled.units.filter(u => u && !u.is_local_unit).map(u => [keyOf(u), u]));
      const mergedUnits = [];
      for (const u of liveUnits) {
        if (!u) continue;
        const source = u.is_local_unit ? u : fromZoho.get(keyOf(u));
        if (!source) continue;
        mergedUnits.push({ ...source });
        fromZoho.delete(keyOf(u));
      }
      mergedUnits.push(...[...fromZoho.values()].map(u => ({ ...u })));
      live.units = mergedUnits;
    }
    const baseU = (live.units || []).find(u => u.is_base);
    if (baseU && live.retail_price != null) baseU.price = live.retail_price;
    const bulkUnits = (live.units || []).filter(u => !u.is_base);
    for (const u of bulkUnits) {
      const key = String(u.unit_symbol || u.name || '').toLowerCase();
      if (livePriceBySym.has(key)) {
        u.price = livePriceBySym.get(key);
      } else if (bulkUnits.length === 1 && live.carton_price != null) {
        u.price = live.carton_price;
      }
    }
    if (bulkUnits.length === 1 && live.carton_price != null) {
      bulkUnits[0].price = live.carton_price;
    }
    if (pulled.cost_price != null) live.cost_price = pulled.cost_price;
    if (pulled.carton_cost_price != null) live.carton_cost_price = pulled.carton_cost_price;
    if (pulled.upc) live.upc = pulled.upc;
    if (pulled.sku) live.sku = pulled.sku;
    if (pulled.unit_group) live.unit_group = pulled.unit_group;
    if (pulled.unit_group_id) live.unit_group_id = pulled.unit_group_id;
    if (pulled.zoho_unit) live.zoho_unit = pulled.zoho_unit;
    if (pulled.zoho_unit_conversions) live.zoho_unit_conversions = pulled.zoho_unit_conversions;
    merged.push(live);
  }

  for (const pulled of pulledCatalog || []) {
    const id = String(pulled.id);
    if (!seen.has(id)) merged.push(pulled);
  }

  return merged;
}

module.exports = {
  roundQty,
  parseZohoStock,
  getSellRatio,
  soldBaseQuantity,
  replaceStockFromZoho,
  applyPendingReservations,
  mergePulledCatalog
};
