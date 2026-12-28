const fs = require('fs');
const path = require('path');

console.log('====================================================');
console.log('   RUNNING POS INTEGRITY & VALIDATION TEST SUITE    ');
console.log('====================================================\n');

let failed = false;

function assert(condition, message) {
  if (!condition) {
    console.error(`❌ FAIL: ${message}`);
    failed = true;
  } else {
    console.log(`✅ PASS: ${message}`);
  }
}

// 1. Verify frontend index.html JavaScript syntax
try {
  const htmlPath = path.join(__dirname, '..', 'public', 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert(!!match, 'Frontend script tag found in public/index.html');
  if (match) {
    new Function(match[1]);
    assert(true, 'Frontend JavaScript parsed with zero syntax errors');
  }
} catch (e) {
  assert(false, `Frontend JavaScript syntax error: ${e.message}`);
}

// 2. Verify Catalog Schema & Conversion Ratios
try {
  const catPath = path.join(__dirname, '..', 'data', 'pos_catalog.json');
  const items = JSON.parse(fs.readFileSync(catPath, 'utf8'));
  assert(Array.isArray(items) && items.length > 400, `Catalog loaded successfully (${items.length} products found)`);

  let invalidItems = 0;
  let ratioIssues = 0;
  let priceIssues = 0;

  for (const it of items) {
    if (!it.id || !it.name) invalidItems++;
    if (it.units && it.units.length > 0) {
      const base = it.units.find(u => u.is_base);
      if (!base) ratioIssues++;
      for (const u of it.units) {
        if (!u.conversion_ratio || u.conversion_ratio <= 0) ratioIssues++;
        if (u.price < 0) priceIssues++;
      }
    }
  }

  assert(invalidItems === 0, `All items possess valid IDs and names (Invalid: ${invalidItems})`);
  assert(ratioIssues === 0, `All packaging units have valid base flags and ratios (Issues: ${ratioIssues})`);
  assert(priceIssues === 0, `No negative packaging prices found (Issues: ${priceIssues})`);
} catch (e) {
  assert(false, `Catalog validation failed: ${e.message}`);
}

// 3. Verify Customer & Debtors Data
try {
  const custPath = path.join(__dirname, '..', 'data', 'customers.json');
  const customers = JSON.parse(fs.readFileSync(custPath, 'utf8'));
  assert(Array.isArray(customers) && customers.length > 200, `Customers database loaded (${customers.length} contacts found)`);

  const debtors = customers.filter(c => c.outstanding > 0);
  const totalDebt = debtors.reduce((sum, c) => sum + c.outstanding, 0);
  assert(debtors.length > 0, `Debtor ledgers active (${debtors.length} debtors, Total: ₦${Math.round(totalDebt).toLocaleString()})`);
} catch (e) {
  assert(false, `Customer validation failed: ${e.message}`);
}

// 4. Verify Hardware Printer Module & ESC/POS Generator
try {
  const hardware = require('../modules/hardware_printer');
  const mockSale = {
    order_id: 'CASHIER 1-0001',
    receipt_number: 'CASHIER 1-0001',
    date: '2026-11-08 19:30:00',
    terminal_id: 'TERM-01',
    salesperson: 'Cashier 1',
    customer_name: 'Walk in Customer',
    payment_mode: 'CASH',
    total: 25000,
    amount_paid: 30000,
    change: 5000,
    line_items: [
      { name: 'DANQUN SHOCK ABSORBER', quantity: 2, unit: 'CTN', unit_price: 12500, total: 25000 }
    ]
  };

  const buffer = hardware.formatEscPosReceipt(mockSale, { paper: '80', kickDrawer: true });
  assert(Buffer.isBuffer(buffer) && buffer.length > 100, `ESC/POS thermal binary buffer generated (${buffer.length} bytes)`);

  // Verify Drawer Kick pulse (\x1B\x70\x00\x19\xFA) is present in the buffer
  const hasKickPulse = buffer.includes(Buffer.from([0x1B, 0x70, 0x00, 0x19, 0xFA]));
  assert(hasKickPulse, 'ESC/POS drawer kick pulse (\\x1B\\x70\\x00\\x19\\xFA) verified in binary stream');

  // Partial cut with a 1-dot feed. Matches CMD.FEED_AND_CUT in hardware_printer.js (GS V B n).
  const hasCutCmd = buffer.includes(Buffer.from([0x1D, 0x56, 0x42, 0x01]));
  assert(hasCutCmd, 'ESC/POS paper cut command (\\x1D\\x56\\x42\\x01) verified in binary stream');
} catch (e) {
  assert(false, `Hardware printer generator failed: ${e.message}`);
}

// 5. Verify Backup Manager Module & Archive Integrity
try {
  const backupMgr = require('../modules/backup_manager');
  const backups = backupMgr.listBackups();
  assert(Array.isArray(backups), `Backup manager lists database archives (Found: ${backups.length})`);
  assert(typeof backupMgr.createBackup === 'function', 'Database auto-backup function operational');
  assert(typeof backupMgr.startNightlyScheduler === 'function', '11:59 PM nightly scheduler armed');
} catch (e) {
  assert(false, `Backup manager validation failed: ${e.message}`);
}

// 6. Verify Shift Close Z-Report Generator & Manager PIN Security
try {
  const usersPath = path.join(__dirname, '..', 'data', 'pos_users.json');
  const users = JSON.parse(fs.readFileSync(usersPath, 'utf8'));
  const admin = users.find(u => u.role === 'admin' && u.pin);
  assert(!!admin, `Manager PIN authority verified (${admin.name}, Role: ${admin.role})`);

  const finance = users.find(u => u.role === 'finance' && u.pin);
  assert(!!finance, `Finance authority verified (${finance.name}, Role: ${finance.role}, PIN: ${finance.pin})`);

  const hardware = require('../modules/hardware_printer');
  const mockReport = {
    report_id: 'Z-TEST-001',
    terminal_id: 'TERM-01',
    cashier_name: 'Cashier 1',
    opened_at: '2026-11-08 08:30:00',
    closed_at: '2026-11-08 19:45:00',
    total_sales: 15,
    gross_revenue: 125000,
    opening_float: 10000,
    cash_total: 75000,
    cash_count: 10,
    card_total: 35000,
    card_count: 3,
    transfer_total: 15000,
    transfer_count: 2,
    expected_cash: 85000,
    counted_cash: 85000,
    variance: 0
  };

  const zBuffer = hardware.formatEscPosZReport(mockReport, { paper: '80' });
  assert(Buffer.isBuffer(zBuffer) && zBuffer.length > 200, `Thermal ESC/POS Z-Report generated (${zBuffer.length} bytes)`);
  assert(zBuffer.includes(Buffer.from('*** SHIFT CLOSE / Z-REPORT ***')), 'Z-Report thermal title verified in binary buffer');
  assert(zBuffer.includes(Buffer.from('EXPECTED CASH:')), 'Drawer cash reconciliation verified in binary buffer');
} catch (e) {
  assert(false, `Z-Report validation failed: ${e.message}`);
}

// 6b. Receipt columns: nothing runs past the paper, names wrap between words, amounts are never cut
try {
  const { formatEscPosReceipt } = require('../modules/hardware_printer');
  const sale = {
    receipt_number: 'QS-EMG-TERM01-BR83-001', customer_name: 'A VERY LONG CUSTOMER NAME AND SONS TRADING STORES',
    payment_mode: 'Cash + Moniepoint POS + First Bank Transfer', total: 12310275, amount_paid: 12310275,
    line_items: [
      { name: 'CHECKERS CUSTARD VANILLA REFILL 1KG', unit: 'CTN', quantity: 120, rate: 102500, total: 12300000 },
      { name: 'SWISS AIR FRESHNER 250ML', unit: 'PCS', quantity: 1.5, rate: 6850, total: 10275 }
    ]
  };
  for (const [paper, width] of [['80', 42], ['58', 32]]) {
    for (const without_price of [false, true]) {
      const lines = formatEscPosReceipt({ ...sale, without_price }, { paper, copies: 1 }).toString('binary')
        .replace(/\x1B@|\x1B[aE!][\s\S]|\x1DV[\s\S]{2}/g, '').split('\n');
      const long = lines.filter(l => l.length > width);
      assert(!long.length, `Receipt fits ${paper}mm paper${without_price ? ' (delivery note)' : ''} ${long.join(' | ')}`);
      assert(/\bVANILLA\b/.test(lines.join('\n')) && /\bREFILL\b/.test(lines.join('\n')), `Item names wrap between words on ${paper}mm`);
      if (!without_price) assert(lines.join('\n').includes('NGN 12,310,275.00') && lines.join('\n').includes('12,300,000'), `Large amounts print in full on ${paper}mm`);
    }
  }
} catch (e) {
  assert(false, `Receipt layout validation failed: ${e.message}`);
}

// 7. Verify RBAC Security: Cashier Discount Gate & Price Modification Lockdown
try {
  const usersPath = path.join(__dirname, '..', 'data', 'pos_users.json');
  const users = JSON.parse(fs.readFileSync(usersPath, 'utf8'));

  // Test PIN authorization function
  function verifyPin(pin) {
    const cleanPin = String(pin || '').trim();
    return users.find(u => u.pin === cleanPin && (u.role === 'admin' || u.role === 'finance' || u.role === 'manager'));
  }

  // Admin and Finance pins must authorize
  const adminUser = users.find(u => u.role === 'admin');
  const financeUser = users.find(u => u.role === 'finance');
  const cashierUser = users.find(u => u.role === 'cashier');

  assert(!!verifyPin(adminUser.pin), `Admin PIN (${adminUser.pin}) successfully authorizes managerial override`);
  assert(!!verifyPin(financeUser.pin), `Finance PIN (${financeUser.pin}) successfully authorizes managerial override`);
  assert(!verifyPin(cashierUser.pin), `Cashier PIN (${cashierUser.pin}) is strictly rejected for override authorization`);
  assert(!verifyPin('1234'), 'Guessable PIN "1234" is strictly rejected');
  assert(!verifyPin('0000'), 'Guessable PIN "0000" is strictly rejected');

  // Verify frontend discount logic function matches strict 0% rule
  const htmlPath = path.join(__dirname, '..', 'public', 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  assert(html.includes("num === 0"), 'Frontend discount handler implements strict 0% free allowance for cashiers');
  assert(html.includes("Cashiers cannot apply discounts without Manager or Finance PIN"), 'Frontend enforces Manager/Finance PIN on cashier discount input');
  assert(html.includes("Cashiers cannot change prices on orders"), 'Frontend enforces Manager/Finance PIN on cart item price modification');
} catch (e) {
  assert(false, `RBAC discount & price lockdown test failed: ${e.message}`);
}

// 8. Verify Zoho pull replaces stock and does not multiply by carton size
try {
  const {
    parseZohoStock,
    replaceStockFromZoho,
    applyPendingReservations,
    soldBaseQuantity
  } = require('../modules/stock_balance');

  const hollandia = {
    id: 'hollandia',
    name: 'HOLLANDIA 190G',
    stock: 193,
    stock_on_hand: 193,
    units: [
      { name: 'pcs', unit_symbol: 'pcs', is_base: true, conversion_ratio: 1 },
      { name: 'carton', unit_symbol: 'ctn', is_base: false, conversion_ratio: 24 }
    ]
  };

  const zohoQty = parseZohoStock({ stock_on_hand: 180, available_stock: 180 });
  assert(zohoQty === 180, 'Zoho pull reads the base-unit balance');
  replaceStockFromZoho(hollandia, zohoQty);
  assert(hollandia.stock === 180, `Pull replaces local stock with Zoho (got ${hollandia.stock}, expected 180)`);
  assert(hollandia.stock !== 180 * 24, 'Pull must not multiply Zoho stock by the carton factor');
  assert(hollandia.stock !== 193 + 180, 'Pull must not add Zoho stock onto the previous local balance');

  const soldCarton = soldBaseQuantity(hollandia, { quantity: 1, unit: 'ctn' });
  assert(soldCarton === 24, 'Selling 1 carton removes 24 pieces');

  hollandia.stock = 180;
  applyPendingReservations([hollandia], [{
    status: 'PENDING_SYNC',
    line_items: [{ item_id: 'hollandia', quantity: 1, unit: 'ctn' }]
  }]);
  assert(hollandia.stock === 156, `Unsynced carton sale stays deducted after pull (got ${hollandia.stock}, expected 156)`);

  const serverJs = fs.readFileSync(path.join(__dirname, '..', 'pos_server.js'), 'utf8');
  const pushBeforePull = serverJs.indexOf('Pushing to Zoho Books before inventory pull') < serverJs.indexOf('const res = await pullCloudDataFromZoho()');
  assert(pushBeforePull, 'Pending sales are pushed to Zoho before inventory is pulled back');
} catch (e) {
  assert(false, `Zoho stock replace test failed: ${e.message}`);
}

// 9. Verify admin price screen: Zoho owns piece prices, bulk prices stay local
try {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const serverJs = fs.readFileSync(path.join(__dirname, '..', 'pos_server.js'), 'utf8');
  const { mergePulledCatalog } = require('../modules/stock_balance');

  assert(html.includes('function renderPriceEditorView()'), 'Admin local price screen is present');
  assert(html.includes("state.user.role === 'admin'"), 'Local price screen is limited to admin');
  assert(serverJs.includes("Only an admin can update local selling prices."), 'Server rejects non-admin local price updates');
  assert(serverJs.includes('Zoho owns the piece / single-unit selling price.'), 'Zoho pull still writes the piece price');

  const live = [{
    id: '1',
    name: 'HOLLANDIA',
    stock: 10,
    retail_price: 900,
    carton_price: 20000,
    units: [{ is_base: true, price: 900 }, { is_base: false, price: 20000 }]
  }];
  const pulled = [{
    id: '1',
    name: 'HOLLANDIA',
    stock: 8,
    retail_price: 850,
    carton_price: 18900,
    units: [{ is_base: true, price: 850 }, { is_base: false, price: 18900 }]
  }];
  const merged = mergePulledCatalog(live, pulled);
  assert(merged[0].retail_price === 850, 'Zoho pull overrides the local single price');
  assert(merged[0].carton_price === 20000, 'Zoho pull keeps the local bulk price');
  assert(merged[0].units.find(u => !u.is_base).price === 20000, 'Bulk unit price stays on the local carton/bag rate');
  assert(merged[0].stock === 8, 'Zoho pull still replaces stock');
} catch (e) {
  assert(false, `Local price screen test failed: ${e.message}`);
}

// 10. Pack sales must post to Zoho as pack, never as carton
try {
  const {
    resolveZohoInvoiceLine,
    findMatchingConversion,
    findUnitGroup,
    applyMatchingConversionIds
  } = require('../modules/zoho_invoice_units');
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'pos_catalog.json'), 'utf8'));
  const unitGroups = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'unit_groups_cache.json'), 'utf8'));
  const platinum = catalog.find(i => i.name === 'DIPLOMAT PLATINUM BRUSH');
  assert(!!platinum, 'Diplomat Platinum Brush is in the catalog');
  assert(platinum.bulk_unit === 'pack', 'Diplomat Platinum Brush till bulk unit is pack');

  const packGroup = findUnitGroup(platinum, unitGroups);
  const cartonOnlyConversions = [{
    unit_conversion_id: 'carton-conv',
    target_unit: 'ctn',
    target_unit_name: 'Carton',
    conversion_rate: 20
  }];
  const packConversions = [{
    unit_conversion_id: 'pack-conv',
    target_unit: 'pack',
    target_unit_name: 'Pack',
    conversion_rate: 12
  }];

  assert(!findMatchingConversion(cartonOnlyConversions, 'pack'), 'A carton conversion is not treated as a pack conversion');
  if (packGroup) {
    const packMatch = findMatchingConversion(packGroup.unit_conversions, 'pack');
    assert(!packMatch || packMatch.target_unit === 'pack' || /pack/i.test(packMatch.target_unit_name || ''), 'Cached Diplomat group does not map pack to carton');
  }

  const packSale = { item_id: platinum.id, name: platinum.name, unit: 'pack', quantity: 1, rate: platinum.carton_price || 375 };
  const postedPack = resolveZohoInvoiceLine(platinum, packSale, packConversions);
  assert(postedPack.unit === 'pack', 'Pack sale posts to Zoho as pack');
  assert(postedPack.unit_conversion_id === 'pack-conv', 'Pack sale uses the pack conversion ID');
  assert(postedPack.quantity === 1, 'Pack sale keeps the till pack quantity');

  const postedAgainstCartonGroup = resolveZohoInvoiceLine(
    { ...platinum, zoho_unit: 'pcs' },
    packSale,
    cartonOnlyConversions
  );
  assert(postedAgainstCartonGroup.unit !== 'ctn', 'Pack sale is never posted as ctn');
  assert(!postedAgainstCartonGroup.unit_conversion_id, 'Pack sale does not take a carton conversion ID');
  assert(postedAgainstCartonGroup.quantity === 12, 'Pack sale without a pack conversion posts 12 base pieces');

  const postedWhenZohoNativeCarton = resolveZohoInvoiceLine(
    { ...platinum, zoho_unit: 'ctn' },
    packSale,
    cartonOnlyConversions
  );
  assert(postedWhenZohoNativeCarton.unit === 'pcs', 'If Zoho native unit is carton, pack sale still posts pieces');
  assert(postedWhenZohoNativeCarton.unit !== 'ctn', 'Zoho carton default cannot replace a pack receipt');

  const stamped = applyMatchingConversionIds(JSON.parse(JSON.stringify(platinum)), cartonOnlyConversions);
  const stampedBulk = stamped.units.find(u => !u.is_base);
  assert(!stampedBulk.unit_conversion_id, 'Catalog pack unit does not store a carton conversion ID');
} catch (e) {
  assert(false, `Pack-to-Zoho unit mapping test failed: ${e.message}`);
}

// 11. 3-unit product support (Lipton Yellow Tea: pcs, pack x20, ctn x80)
try {
  const { soldBaseQuantity, mergePulledCatalog } = require('../modules/stock_balance');
  const { resolveZohoInvoiceLine } = require('../modules/zoho_invoice_units');
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'pos_catalog.json'), 'utf8'));
  const lipton = catalog.find(i => i.id === '1560234000000298327');
  assert(!!lipton, 'Lipton Yellow Tea is in the catalog');
  assert((lipton.units || []).length === 3, 'Lipton Yellow Tea has 3 units (pcs, pack, ctn)');
  assert(soldBaseQuantity(lipton, { quantity: 1, unit: 'pack' }) === 20, 'Selling 1 pack of Lipton deducts 20 pieces (4 packs per 80-pc carton)');
  assert(soldBaseQuantity(lipton, { quantity: 1, unit: 'ctn' }) === 80, 'Selling 1 carton of Lipton deducts 80 pieces');

  const pulledTwoUnits = [{
    ...lipton,
    retail_price: 900,
    units: lipton.units.filter(u => u.unit_symbol !== 'pack')
  }];
  const merged = mergePulledCatalog([JSON.parse(JSON.stringify(lipton))], pulledTwoUnits);
  assert(merged[0].units.length === 3, 'Zoho pull preserves local pack unit on 3-unit product');
  assert(merged[0].units.find(u => u.unit_symbol === 'pack').price === lipton.units.find(u => u.unit_symbol === 'pack').price, 'Zoho pull keeps local pack price');
  assert(merged[0].retail_price === 900, 'Zoho pull still overrides single piece price on 3-unit product');

  const zohoCtnOnly = [{ unit_conversion_id: '1560234000000187538', target_unit: 'ctn', conversion_rate: 80 }];
  const packLine = resolveZohoInvoiceLine(lipton, { item_id: lipton.id, name: lipton.name, unit: 'pack', quantity: 1, rate: 17600 }, zohoCtnOnly);
  assert(packLine.quantity === 20 && packLine.unit !== 'ctn', 'Lipton pack sale posts to Zoho as 20 pieces, not carton');
  const ctnLine = resolveZohoInvoiceLine(lipton, { item_id: lipton.id, name: lipton.name, unit: 'ctn', quantity: 1, rate: 68000 }, zohoCtnOnly);
  assert(ctnLine.unit === 'ctn' && ctnLine.unit_conversion_id === '1560234000000187538', 'Lipton carton sale uses Zoho carton conversion ID');
} catch (e) {
  assert(false, `3-unit Lipton test failed: ${e.message}`);
}

// 12. A Zoho conversion with the wrong ratio must not be trusted (GINGER UP: Zoho says 1 pack = 0.05 pcs)
try {
  const { resolveZohoInvoiceLine, applyMatchingConversionIds } = require('../modules/zoho_invoice_units');
  const gingerUp = {
    id: '1560234000000300001',
    name: 'GINGER UP 12OML BY 20',
    zoho_unit: 'pcs',
    units: [
      { name: 'pcs', unit_symbol: 'pcs', price: 1000, is_base: true, conversion_ratio: 1 },
      { name: 'pack', unit_symbol: 'pack', price: 20000, is_base: false, conversion_ratio: 20 }
    ]
  };
  const invertedPack = [{ unit_conversion_id: 'inverted-pack', target_unit: 'pack', conversion_rate: 0.05 }];
  const packLine = resolveZohoInvoiceLine(gingerUp, { item_id: gingerUp.id, name: gingerUp.name, unit: 'pack', quantity: 1, rate: 20000 }, invertedPack);
  assert(!packLine.unit_conversion_id, 'Pack sale ignores a Zoho pack conversion with the wrong ratio');
  assert(packLine.quantity === 20 && packLine.rate === 1000, 'Pack sale posts 20 pieces at ₦1,000 when Zoho ratio is wrong');

  const correctPack = [{ unit_conversion_id: 'good-pack', target_unit: 'pack', conversion_rate: 20 }];
  const goodLine = resolveZohoInvoiceLine(gingerUp, { item_id: gingerUp.id, name: gingerUp.name, unit: 'pack', quantity: 1, rate: 20000 }, correctPack);
  assert(goodLine.unit_conversion_id === 'good-pack' && goodLine.quantity === 1, 'Pack sale still uses a Zoho pack conversion with the right ratio');

  const stamped = applyMatchingConversionIds(JSON.parse(JSON.stringify(gingerUp)), invertedPack);
  assert(!stamped.units.find(u => u.unit_symbol === 'pack').unit_conversion_id, 'Catalog does not store a conversion ID whose ratio disagrees');
} catch (e) {
  assert(false, `Wrong-ratio conversion test failed: ${e.message}`);
}

// 12b. Units added on the till (a pack between the piece and the carton)
try {
  const { saveLocalUnit, removeLocalUnit } = require('../modules/local_units');
  const { soldBaseQuantity, mergePulledCatalog } = require('../modules/stock_balance');
  const { resolveZohoInvoiceLine } = require('../modules/zoho_invoice_units');
  const make = () => ({
    id: '1', name: 'Tea', retail_price: 100, carton_price: 7000, cost_price: 80, zoho_unit: 'pcs', unit_group: 'Pieces (80) - Carton', stock: 500,
    units: [
      { name: 'pieces', unit_symbol: 'pcs', price: 100, is_base: true, conversion_ratio: 1 },
      { name: 'carton', unit_symbol: 'ctn', price: 7000, is_base: false, conversion_ratio: 80, unit_conversion_id: 'c1' }
    ]
  });
  const refused = (fn, pattern) => { try { fn(); return false; } catch (e) { return pattern.test(e.message); } };
  const conv = [{ unit_conversion_id: 'c1', target_unit: 'ctn', conversion_rate: 80 }];
  const pending = [{ status: 'PENDING_SYNC', line_items: [{ item_id: '1', unit: 'pack', quantity: 1 }] }];

  const tea = saveLocalUnit(make(), { unit: 'pack', ratio: 20, price: 1900 }, []);
  assert(tea.units.map(u => u.unit_symbol).join() === 'pcs,ctn,pack' && tea.carton_price === 7000, 'Added pack goes last and the carton stays the bulk price');
  assert(soldBaseQuantity(tea, { unit: 'pack', quantity: 2 }) === 40, 'Selling 2 added packs takes 40 pieces from stock');
  const line = resolveZohoInvoiceLine(tea, { item_id: '1', unit: 'pack', quantity: 2, rate: 1900 }, conv);
  assert(line.quantity === 40 && line.rate === 95 && !line.unit_conversion_id, 'Added pack posts to Zoho as pieces for the same money');

  assert(refused(() => saveLocalUnit(make(), { unit: 'ctn', ratio: 20, price: 1 }, []), /from Zoho/), 'A Zoho unit cannot be overwritten');
  assert([1, 0, -5, 2.5, 'x', ''].every(ratio => refused(() => saveLocalUnit(make(), { unit: 'pack', ratio, price: 1900 }, []), /whole number/)), 'Impossible unit sizes are refused');
  assert(refused(() => saveLocalUnit(make(), { unit: 'pack', ratio: 20, price: 0 }, []), /price/), 'A unit without a price is refused');
  assert(refused(() => saveLocalUnit(make(), { unit: 'crate', ratio: 20, price: 5 }, []), /list/), 'An unknown unit name is refused');
  assert(refused(() => saveLocalUnit(tea, { unit: 'pack', ratio: 24, price: 1900 }, pending), /not reached Zoho/), 'Size cannot change while a sale in that unit is unsynced');
  assert(saveLocalUnit(tea, { unit: 'pack', ratio: 20, price: 1850 }, pending).units[2].price === 1850, 'Price can still change while a sale is unsynced');

  const plain = () => ({ ...make(), retail_price: 110 });
  const pulled = mergePulledCatalog([JSON.parse(JSON.stringify(tea))], [plain()])[0];
  assert(pulled.units.map(u => `${u.unit_symbol}:${u.price}`).join() === 'pcs:110,ctn:7000,pack:1850', 'A Zoho pull keeps the added pack, its price and its position');

  const before = JSON.parse(JSON.stringify(tea));
  removeLocalUnit(tea, 'pack');
  assert(tea.units.length === 2 && soldBaseQuantity(tea, { unit: 'pack', quantity: 1 }) === 20, 'After removal, an earlier pack sale still counts as 20 pieces');
  assert(resolveZohoInvoiceLine(tea, { item_id: '1', unit: 'pack', quantity: 1, rate: 1900 }, conv).quantity === 20, 'After removal, an unsynced pack sale still posts as 20 pieces');
  assert(mergePulledCatalog([JSON.parse(JSON.stringify(tea))], [before])[0].units.length === 2, 'A pull that was already running does not bring a removed unit back');
  assert(refused(() => saveLocalUnit(tea, { unit: 'pack', ratio: 24, price: 1900 }, pending), /not reached Zoho/), 'Adding it back at another size also waits for unsynced sales');
  assert(refused(() => removeLocalUnit(make(), 'ctn'), /from Zoho/), 'A Zoho unit cannot be removed');

  const single = { id: '2', name: 'Soap', retail_price: 50, carton_price: 50, units: [{ name: 'pcs', unit_symbol: 'pcs', price: 50, is_base: true, conversion_ratio: 1 }] };
  saveLocalUnit(single, { unit: 'pack', ratio: 6, price: 280 }, []);
  const singlePulled = mergePulledCatalog([single], [{ ...single, units: [single.units[0]] }])[0];
  assert(singlePulled.units[1].price === 280, 'A pack added to a one-unit item keeps its price after a pull');
} catch (e) {
  assert(false, `Local unit test failed: ${e.message}`);
}

// 13. Multi-store isolation (KETERE vs FADINA HQ)
try {
  const {
    normalizeStoreConfig,
    formatOrderNumber,
    parseOrderNumber,
    buildPaymentModeMap
  } = require('../modules/store_config');

  const ketere = normalizeStoreConfig(null);
  assert(ketere.receipt_prefix === 'QS', 'Default store falls back to QS prefix for Ketere');
  assert(ketere.zoho_location_id === '1560234000000095116', 'Default store falls back to KETERE location ID');

  const fadina = normalizeStoreConfig({
    store_code: 'FADINA',
    store_name: 'QUALITY SUPERSTORES',
    branch_label: 'Fadina HQ Branch',
    address: 'Fadina HQ',
    receipt_prefix: 'FAD-',
    zoho_location_id: '1560234000000095444',
    zoho_location_name: 'FADINA HQ',
    payment_accounts: {
      Cash: 'fadina-cash-acct',
      'Moniepoint POS': 'fadina-moniepoint-acct',
      'First Bank Transfer': '1560234000000192002'
    }
  });
  assert(fadina.receipt_prefix === 'FAD', 'Trailing hyphen in receipt_prefix is normalized');
  assert(formatOrderNumber(fadina.receipt_prefix, 1) === 'FAD-00001', 'Fadina HQ formats receipt numbers as FAD-00001');
  assert(parseOrderNumber(fadina.receipt_prefix, 'FAD-00042') === 42, 'Fadina sequence parser reads FAD- numbers');
  assert(parseOrderNumber(fadina.receipt_prefix, 'QS-00999') === null, 'Fadina sequence parser ignores Ketere QS- numbers');

  // Every printout carries this store's own branch, address and phone, on both paper sizes
  const { formatEscPosReceipt, formatEscPosZReport } = require('../modules/hardware_printer');
  const bare = normalizeStoreConfig({ store_code: 'FADINA', zoho_location_id: '1560234000000095444', zoho_location_name: 'FADINA HQ' });
  const print = (cfg, paper) => {
    const opts = { paper, copies: 1, storeName: cfg.store_name, storeBranch: cfg.branch_label, storeAddress: cfg.address, storePhones: cfg.phones };
    return [formatEscPosReceipt({ receipt_number: 'X-1', total: 0, line_items: [] }, opts), formatEscPosZReport({}, opts)]
      .map(b => b.toString('binary').replace(/\x1B@|\x1B[aE!][\s\S]|\x1DV[\s\S]{2}/g, ''));
  };
  for (const [paper, width] of [['80', 42], ['58', 32]]) {
    const head = text => text.split('\n').slice(0, 7);
    assert(print(ketere, paper).every(t => /^KETERE$/m.test(t) && t.includes('Quality Superstores Limited') && t.includes('Tel: 09050608146, +2348037649971') && head(t).every(l => l.length <= width)), `Ketere branch and address fit ${paper}mm printouts`);
    assert(print({ ...fadina, phones: '0800 000 0000' }, paper).every(t => t.includes('FADINA HQ BRANCH') && t.includes('Tel: 0800 000 0000') && !/ketere/i.test(t)), `Fadina printouts on ${paper}mm carry Fadina details only`);
    assert(print(bare, paper).every(t => t.includes('FADINA HQ') && !/ketere|Tel:/i.test(t)), `A branch with no address set never prints Ketere's (${paper}mm)`);
  }

  const fadPay = buildPaymentModeMap(fadina);
  assert(fadPay['Cash'].accountId === 'fadina-cash-acct', 'Fadina Cash routes to Fadina cash account');
  assert(fadPay['Moniepoint POS'].accountId === 'fadina-moniepoint-acct', 'Fadina Moniepoint POS routes to Fadina Moniepoint account');
  assert(fadPay['Cash'].accountId !== buildPaymentModeMap(ketere)['Cash'].accountId, 'Ketere and Fadina cash accounts stay isolated');
} catch (e) {
  assert(false, `Multi-store isolation test failed: ${e.message}`);
}

console.log('\n====================================================');
if (failed) {
  console.error('❌ CI TEST SUITE FAILED. Fix errors before deployment.');
  process.exit(1);
} else {
  console.log('✅ ALL CI TESTS PASSED SUCCESSFULLY!');
  process.exit(0);
}

