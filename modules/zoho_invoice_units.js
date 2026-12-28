/**
 * Map a till sale unit onto the Zoho invoice line.
 * The receipt unit wins: a pack sale must never be posted as carton/ctn.
 */

function roundMoney(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normalizeUnit(name) {
  const n = String(name || '').toLowerCase().trim();
  if (!n) return '';
  if (n === 'piece' || n === 'pieces' || n === 'pcs') return 'pcs';
  if (n === 'carton' || n === 'cartons' || n === 'ctn') return 'ctn';
  if (n === 'pack' || n === 'packs') return 'pack';
  if (n === 'bag' || n === 'bags') return 'bag';
  if (n === 'roll' || n === 'rolls') return 'roll';
  if (n === 'box' || n === 'boxes') return 'box';
  if (n === 'jar' || n === 'jars') return 'jar';
  if (n === 'dozen' || n === 'dzn' || n === 'dz') return 'dzn';
  if (n === 'unit' || n === 'units') return 'unit';
  if (n === 'tin' || n === 'tins') return 'tin';
  if (n === 'bottle' || n === 'bottles' || n === 'btl') return 'btl';
  if (n === 'can' || n === 'cans') return 'can';
  if (n === 'sachet' || n === 'sachets') return 'sachet';
  return n;
}

function unitsMatch(a, b) {
  const left = normalizeUnit(a);
  const right = normalizeUnit(b);
  return Boolean(left) && left === right;
}

function parseUnitGroup(g) {
  if (!g) return null;
  let m = String(g).match(/^([A-Za-z\s]+)\s*\(([\d\.]+)\)\s*-\s*([A-Za-z\s]+)$/);
  if (m) {
    let ratio = parseFloat(m[2]);
    if (ratio < 1 && ratio > 0) ratio = Math.round(1 / ratio);
    return { base: m[1].trim(), bulk: m[3].trim(), ratio };
  }
  m = String(g).match(/^([A-Za-z\s]+)\s*-\s*([A-Za-z\s]+)\s*\(([\d\.]+)\)$/);
  if (m) {
    let ratio = parseFloat(m[3]);
    if (ratio < 1 && ratio > 0) ratio = Math.round(1 / ratio);
    return { bulk: m[1].trim(), base: m[2].trim(), ratio };
  }
  return null;
}

function groupSignature(group) {
  const parsed = parseUnitGroup(group?.unit_group_name || group);
  if (!parsed) return '';
  return `${normalizeUnit(parsed.base)}|${normalizeUnit(parsed.bulk)}|${parsed.ratio}`;
}

function conversionTarget(conv) {
  return normalizeUnit(conv?.target_unit || conv?.target_unit_name || conv?.unit || '');
}

function findMatchingConversion(conversions, soldUnit) {
  const sold = normalizeUnit(soldUnit);
  if (!sold) return null;
  return (conversions || []).find(conv => unitsMatch(conversionTarget(conv), sold)) || null;
}

function findUnitGroup(item, unitGroups) {
  const groups = Array.isArray(unitGroups) ? unitGroups : [];
  if (!groups.length) return null;

  if (item?.unit_group_id) {
    const byId = groups.find(g => String(g.unit_group_id) === String(item.unit_group_id));
    if (byId) return byId;
  }

  const wantedName = String(item?.unit_group || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (wantedName) {
    const byName = groups.find(g => String(g.unit_group_name || '').toLowerCase().replace(/\s+/g, ' ').trim() === wantedName);
    if (byName) return byName;
  }

  const wantedSig = groupSignature(item?.unit_group);
  if (wantedSig) {
    const bySig = groups.find(g => groupSignature(g) === wantedSig);
    if (bySig) return bySig;
  }

  return null;
}

function itemConversions(item, unitGroups, liveItem) {
  if (Array.isArray(liveItem?.unit_conversions) && liveItem.unit_conversions.length) {
    return liveItem.unit_conversions;
  }
  if (Array.isArray(item?.zoho_unit_conversions) && item.zoho_unit_conversions.length) {
    return item.zoho_unit_conversions;
  }
  const group = findUnitGroup(item, unitGroups);
  return group?.unit_conversions || [];
}

function getUnitRatio(unit) {
  if (!unit || unit.is_base) return 1;
  if (unit.is_sub_unit && unit.conversion_ratio > 0 && unit.conversion_ratio < 1) {
    return unit.conversion_ratio;
  }
  if (unit.conversion_ratio > 1) return unit.conversion_ratio;
  if (unit.units_per_bulk) return unit.units_per_bulk;
  if (unit.conversion_ratio > 0 && unit.conversion_ratio < 1) {
    return Math.round(1 / unit.conversion_ratio);
  }
  return 1;
}

function findSoldUnit(item, soldUnitName) {
  const units = [...(item?.units || []), ...(item?.retired_units || [])];
  const sold = String(soldUnitName || '').toLowerCase();
  return units.find(u =>
    String(u.unit_symbol || '').toLowerCase() === sold ||
    String(u.name || '').toLowerCase() === sold ||
    unitsMatch(u.unit_symbol || u.name, soldUnitName)
  ) || null;
}

// Zoho has conversions set up backwards (e.g. 1 pack = 0.05 pcs), which silently deducts
// a fraction of the stock and books a fraction of the cost per bulk sale.
function conversionRatioMatches(conv, unit) {
  const zohoRate = Number(conv?.conversion_rate);
  if (!(zohoRate > 0)) return true;
  const localRatio = getUnitRatio(unit);
  return Math.abs(zohoRate - localRatio) < 1e-6;
}

function applyMatchingConversionIds(item, conversions) {
  if (!item || !Array.isArray(item.units)) return item;
  // Zoho list endpoints omit conversions; without them we cannot tell a stale ID from a valid one.
  if (!Array.isArray(conversions) || !conversions.length) return item;
  for (const unit of item.units) {
    if (unit.is_base) {
      unit.unit_conversion_id = '';
      continue;
    }
    const match = findMatchingConversion(conversions, unit.unit_symbol || unit.name);
    unit.unit_conversion_id = match && conversionRatioMatches(match, unit) ? (match.unit_conversion_id || '') : '';
  }
  return item;
}

function resolveZohoInvoiceLine(item, line, conversions) {
  const billedQty = parseFloat(line?.quantity) || 1;
  const billedRate = parseFloat(line?.rate) || 0;
  const billedTotal = roundMoney(billedQty * billedRate);
  const soldUnit = findSoldUnit(item, line?.unit);
  const soldSym = normalizeUnit(soldUnit?.unit_symbol || soldUnit?.name || line?.unit);
  const baseUnit = (item?.units || []).find(u => u.is_base) || item?.units?.[0] || null;
  const baseSym = normalizeUnit(baseUnit?.unit_symbol || baseUnit?.name || item?.base_unit || item?.zoho_unit || 'pcs') || 'pcs';
  const isBulk = Boolean(soldUnit && !soldUnit.is_base);
  const isFractional = billedQty % 1 !== 0;
  const matchingConv = findMatchingConversion(conversions, soldSym);

  const itemLine = {
    item_id: line.item_id,
    name: line.name,
    quantity: billedQty,
    rate: billedRate
  };

  // Whole pack/bag/carton sales may use a Zoho conversion only when that conversion
  // is the same unit printed on the receipt and holds the same number of base units.
  // A pack sale must not take a carton ID.
  if (isBulk && matchingConv && matchingConv.unit_conversion_id && !isFractional &&
      conversionRatioMatches(matchingConv, soldUnit)) {
    itemLine.unit = soldSym;
    itemLine.unit_conversion_id = matchingConv.unit_conversion_id;
    return itemLine;
  }

  if (isBulk || isFractional) {
    const ratio = isBulk ? getUnitRatio(soldUnit) : 1;
    const rawQty = billedQty * ratio;
    const convertedQty = soldUnit?.is_sub_unit
      ? Math.round(rawQty * 100) / 100
      : Math.round(rawQty);
    if (convertedQty > 0) {
      itemLine.quantity = convertedQty;
      itemLine.rate = roundMoney(billedTotal / convertedQty);
      const zohoNative = normalizeUnit(item?.zoho_unit);
      // If Zoho's native unit is already the till base unit, omit unit and avoid Error 2804.
      // If Zoho would otherwise default to carton, send the base unit explicitly.
      if (zohoNative && zohoNative !== baseSym) {
        itemLine.unit = baseSym;
      }
    }
  }

  return itemLine;
}

function postedUnitIsSafe(postedUnit, soldUnit, baseUnit) {
  if (!postedUnit) return true;
  return unitsMatch(postedUnit, soldUnit) || unitsMatch(postedUnit, baseUnit);
}

module.exports = {
  normalizeUnit,
  unitsMatch,
  parseUnitGroup,
  groupSignature,
  findMatchingConversion,
  findUnitGroup,
  itemConversions,
  applyMatchingConversionIds,
  resolveZohoInvoiceLine,
  postedUnitIsSafe
};
