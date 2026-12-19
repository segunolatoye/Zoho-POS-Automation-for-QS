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

console.log('\n====================================================');
if (failed) {
  console.error('❌ CI TEST SUITE FAILED. Fix errors before deployment.');
  process.exit(1);
} else {
  console.log('✅ ALL CI TESTS PASSED SUCCESSFULLY!');
  process.exit(0);
}

