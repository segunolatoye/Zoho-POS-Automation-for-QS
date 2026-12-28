/**
 * Zoho sync tests. Runs the real server code from a temp folder against a fake Zoho,
 * so it never touches the live data/ folder, a browser, or the network.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qs-zoho-sync-'));
for (const p of ['pos_server.js', 'modules', 'scripts']) {
  fs.cpSync(path.join(ROOT, p), path.join(TMP, p), { recursive: true });
}
fs.mkdirSync(path.join(TMP, 'data'));
fs.mkdirSync(path.join(TMP, 'node_modules', 'playwright-core'), { recursive: true });
fs.writeFileSync(path.join(TMP, 'node_modules', 'playwright-core', 'index.js'),
  'exports.chromium = { launchPersistentContext: (...a) => global.fakeLaunch(...a) };');

const file = name => path.join(TMP, 'data', name);
const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8'));
const write = (name, data) => fs.writeFileSync(file(name), JSON.stringify(data));

let zoho; // fake cloud state
function resetZoho() {
  zoho = { invoices: [], payments: [], contacts: [], items: [], branchStock: [], fail: () => null, onCall: () => { } };
}

global.fetch = async (url, opts = {}) => {
  const u = new URL(url, 'https://zoho.invalid');
  const route = u.pathname.replace('/posapi/api/v1/', '');
  const method = opts.method || 'GET';
  const body = opts.body ? JSON.parse(opts.body) : null;
  const q = k => u.searchParams.get(k);
  zoho.onCall(method, route, body);
  const reply = zoho.fail(method, route, body) || handle();
  if (reply instanceof Error) throw reply;
  return { json: async () => JSON.parse(JSON.stringify(reply)) };

  function handle() {
    if (method === 'GET' && route === 'invoices') {
      return { code: 0, invoices: zoho.invoices.filter(i => i.reference_number.startsWith(q('reference_number'))) };
    }
    if (method === 'POST' && route === 'invoices') {
      const total = Math.round(body.line_items.reduce((s, l) => s + l.quantity * l.rate, 0) * 100) / 100;
      const n = zoho.invoices.length + 1;
      const invoice = { ...body, invoice_id: `inv${n}`, invoice_number: `INV-${n}`, status: 'draft', total, balance: total };
      zoho.invoices.push(invoice);
      return { code: 0, invoice };
    }
    const inv = route.match(/^invoices\/(\w+)(\/status\/sent)?$/);
    if (inv) {
      const invoice = zoho.invoices.find(i => i.invoice_id === inv[1]);
      if (inv[2]) invoice.status = 'sent';
      return { code: 0, invoice };
    }
    if (route === 'customerpayments' && method === 'GET') {
      return { code: 0, customerpayments: zoho.payments.filter(p => p.reference_number === q('reference_number')) };
    }
    if (route === 'customerpayments') {
      const invoice = zoho.invoices.find(i => i.invoice_id === body.invoices[0].invoice_id);
      if (body.invoices[0].amount_applied > invoice.balance) return { code: 1, message: 'Amount exceeds balance' };
      const payment = { ...body, payment_id: `pay${zoho.payments.length + 1}` };
      zoho.payments.push(payment);
      invoice.balance = Math.round((invoice.balance - body.amount) * 100) / 100;
      return { code: 0, payment };
    }
    if (route === 'contacts' && method === 'GET') return { code: 0, contacts: zoho.contacts };
    if (route === 'contacts') {
      const contact = { ...body, contact_id: `c${zoho.contacts.length + 1}` };
      zoho.contacts.push(contact);
      return { code: 0, contact };
    }
    if (route === 'items') return { code: 0, items: zoho.items };
    if (route.startsWith('items/')) return { code: 0, item: { unit: 'pcs' } };
    if (route === 'unitgroups') return { code: 0, unitgroups: [] };
    if (route === 'reports/inventorysummary') return { code: 0, inventory: [{ item_details: zoho.branchStock }] };
    throw new Error(`Unexpected Zoho call: ${method} ${route}`);
  }
};

const frame = { evaluate: (fn, arg) => fn(arg) };
const page = {
  goto: async () => { }, waitForTimeout: async () => { }, url: () => 'https://pos.zoho.com/',
  waitForSelector: async () => ({ contentFrame: async () => frame })
};
global.fakeLaunch = async () => ({ pages: () => [page], cookies: async () => [], close: async () => { } });

const item = (id, stock) => ({
  id, name: id, stock, stock_on_hand: stock, retail_price: 1000, zoho_unit: 'pcs',
  units: [{ name: 'pcs', unit_symbol: 'pcs', price: 1000, is_base: true, conversion_ratio: 1 }]
});
const makeSale = (n, extra = {}) => ({
  id: `sale_${n}`, order_id: `QS-0000${n}`, receipt_number: `QS-0000${n}`, status: 'PENDING_SYNC',
  customer_id: '1560234000000095179', customer_name: 'Walk-in Customer', tilled_by: 'Tester', date: '2026-01-01',
  payment_mode: 'Cash', payments: [{ mode: 'Cash', amount: 2000 }], amount_paid: 2000, subtotal: 2000, total: 2000, discount: 0,
  line_items: [{ item_id: 'A', name: 'A', unit: 'pcs', quantity: 2, rate: 1000 }], ...extra
});
const credit = extra => ({ is_credit: true, payment_mode: 'Credit / On Account', amount_paid: 0, payments: [{ mode: 'Credit / On Account', amount: 0 }], ...extra });

const quiet = { log: console.log, warn: console.warn, error: console.error };
const server = (() => {
  console.log = console.warn = console.error = () => { };
  return require(path.join(TMP, 'pos_server.js'));
})();
const push = server.syncOfflineSalesToZoho;

const tests = {
  'a sale rung up during a push stays in the queue': async () => {
    write('offline_sales_queue.json', [makeSale(1), makeSale(2)]);
    let added = false;
    zoho.onCall = (method, route) => {
      if (method === 'POST' && route === 'invoices' && !added) {
        added = true;
        write('offline_sales_queue.json', [...read('offline_sales_queue.json'), makeSale(3)]);
      }
    };
    const res = await push();
    assert.strictEqual(res.count, 2);
    assert.deepStrictEqual(read('offline_sales_queue.json').map(s => s.status), ['SYNCED', 'SYNCED', 'PENDING_SYNC']);
  },

  'a rejected payment keeps the sale pending, and the retry adds only the missing payment': async () => {
    write('offline_sales_queue.json', [makeSale(1, { payments: [{ mode: 'Cash', amount: 500 }, { mode: 'Moniepoint POS', amount: 1500 }] })]);
    zoho.fail = (m, r, b) => m === 'POST' && r === 'customerpayments' && b.amount === 1500 ? { code: 9, message: 'account inactive' } : null;
    const first = await push();
    let [sale] = read('offline_sales_queue.json');
    assert.strictEqual(first.failed_count, 1);
    assert.strictEqual(sale.status, 'PENDING_SYNC');
    assert.match(sale.last_sync_error, /account inactive/);

    zoho.fail = () => null;
    await push();
    [sale] = read('offline_sales_queue.json');
    assert.strictEqual(sale.status, 'SYNCED');
    assert.strictEqual(sale.last_sync_error, undefined);
    assert.strictEqual(sale.zoho_payment_id, 'pay1,pay2');
    assert.strictEqual(zoho.invoices.length, 1);
    assert.deepStrictEqual(zoho.payments.map(p => p.amount), [500, 1500]);
    assert.strictEqual(zoho.invoices[0].balance, 0);
  },

  'a payment whose reply was lost is not posted twice': async () => {
    write('offline_sales_queue.json', [makeSale(1, { payments: [{ mode: 'Cash', amount: 500 }, { mode: 'Cash', amount: 1500 }] })]);
    let dropped = false;
    zoho.fail = (m, r, b) => {
      if (m !== 'POST' || r !== 'customerpayments' || dropped) return null;
      dropped = true;
      zoho.payments.push({ ...b, payment_id: 'lost' });
      zoho.invoices[0].balance -= b.amount;
      return new Error('network dropped');
    };
    await push();
    await push();
    assert.deepStrictEqual(zoho.payments.map(p => p.amount), [500, 1500]);
    assert.strictEqual(read('offline_sales_queue.json')[0].status, 'SYNCED');
  },

  'no invoice is created when the duplicate check fails': async () => {
    write('offline_sales_queue.json', [makeSale(1)]);
    zoho.fail = (m, r) => m === 'GET' && r === 'invoices' ? { code: 57, message: 'not authorized' } : null;
    await push();
    assert.strictEqual(zoho.invoices.length, 0);
    assert.strictEqual(read('offline_sales_queue.json')[0].status, 'PENDING_SYNC');
  },

  'an already synced sale is not pushed again': async () => {
    write('offline_sales_queue.json', [makeSale(1, { status: 'SYNCED' })]);
    assert.strictEqual((await push('sale_1')).count, 0);
    assert.strictEqual(zoho.payments.length, 0);
  },

  'a discounted sale is invoiced at the discounted total and fully paid': async () => {
    write('offline_sales_queue.json', [makeSale(1, { discount: 10, total: 1800, payments: [{ mode: 'Cash', amount: 1800 }] })]);
    await push();
    assert.strictEqual(zoho.invoices[0].total, 1800);
    assert.strictEqual(zoho.invoices[0].balance, 0);
  },

  'kobo rounding between till and invoice does not block the payment': async () => {
    write('offline_sales_queue.json', [makeSale(1, {
      total: 1000, payments: [{ mode: 'Cash', amount: 1000 }],
      line_items: [{ item_id: 'A', name: 'A', unit: 'pcs', quantity: 3, rate: 333.33 }]
    })]);
    await push();
    assert.strictEqual(read('offline_sales_queue.json')[0].status, 'SYNCED');
    assert.strictEqual(zoho.payments[0].amount, 999.99);
  },

  'a similar customer name is not billed': async () => {
    write('offline_sales_queue.json', [makeSale(1, credit({ customer_id: 'loc_cust_1', customer_name: 'Ade' }))]);
    zoho.contacts = [{ contact_id: 'other', contact_name: 'Ade Stores' }];
    await push();
    assert.strictEqual(zoho.invoices[0].customer_id, 'c2');
  },

  'a credit sale waits when its customer cannot be resolved': async () => {
    write('offline_sales_queue.json', [makeSale(1, credit({ customer_id: 'loc_cust_1', customer_name: 'Ade' }))]);
    zoho.fail = (m, r) => r === 'contacts' ? { code: 5, message: 'unavailable' } : null;
    await push();
    assert.strictEqual(zoho.invoices.length, 0);
    assert.strictEqual(read('offline_sales_queue.json')[0].status, 'PENDING_SYNC');
  },

  'a refused sync does not release the lock of the running one': async () => {
    write('offline_sales_queue.json', [makeSale(1)]);
    const running = await server.createZohoSession();
    await assert.rejects(push(), /already actively in progress/);
    await assert.rejects(push(), /already actively in progress/);
    await server.closeZohoSession(running);
    assert.strictEqual((await push()).count, 1);
  },

  'a pull uses branch stock only, and reserves each pending sale once': async () => {
    write('pos_catalog.json', [item('A', 10), item('B', 7)]);
    write('offline_sales_queue.json', [
      makeSale(1, { line_items: [{ item_id: 'A', unit: 'pcs', quantity: 2 }, { item_id: 'B', unit: 'pcs', quantity: 1 }] }),
      makeSale(2, { zoho_stock_deducted: true })
    ]);
    const z = id => ({ item_id: id, name: id, unit: 'pcs', rate: 1000, status: 'active', stock_on_hand: 999 });
    zoho.items = [z('A'), z('B'), z('NEW')];
    zoho.branchStock = [{ item_id: 'A', quantity_available: 20 }];
    await server.pullCloudDataFromZoho();
    const stock = Object.fromEntries(read('pos_catalog.json').map(i => [i.id, i.stock]));
    assert.deepStrictEqual(stock, { A: 18, B: 7, NEW: 0 });
  }
};

(async () => {
  let failed = 0;
  for (const [name, run] of Object.entries(tests)) {
    resetZoho();
    write('pos_catalog.json', [item('A', 10)]);
    try {
      await run();
      quiet.log(`✅ PASS: ${name}`);
    } catch (e) {
      failed++;
      quiet.error(`❌ FAIL: ${name}\n${e.stack}`);
    }
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  quiet.log(failed ? `\n❌ ${failed} Zoho sync test(s) failed` : '\n✅ ALL ZOHO SYNC TESTS PASSED');
  process.exit(failed ? 1 : 0);
})();
