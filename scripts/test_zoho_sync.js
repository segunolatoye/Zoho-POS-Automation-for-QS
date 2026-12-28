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
      if (q('status')) return { code: 0, invoices: zoho.invoices.filter(i => q('status') === 'draft' ? i.status === 'draft' : i.status !== 'draft' && i.balance > 0) };
      const ref = q('reference_number');
      if (!ref) return { code: 0, invoices: zoho.invoices };
      return { code: 0, invoices: zoho.searchLag ? [] : zoho.invoices.filter(i => i.reference_number.startsWith(ref)) };
    }
    if (method === 'POST' && route === 'invoices') {
      const total = Math.round(body.line_items.reduce((s, l) => s + l.quantity * l.rate, 0) * 100) / 100;
      const n = zoho.invoices.length + 1;
      const invoice = { ...body, invoice_id: `inv${n}`, invoice_number: `INV-${n}`, status: 'draft', total, balance: total };
      zoho.invoices.push(invoice);
      if (zoho.loseInvoiceReply) {
        zoho.loseInvoiceReply = false;
        return new Error('network dropped');
      }
      return { code: 0, invoice };
    }
    const inv = route.match(/^invoices\/(\w+)(\/status\/sent)?$/);
    if (inv) {
      const invoice = zoho.invoices.find(i => i.invoice_id === inv[1]);
      if (inv[2]) invoice.status = 'sent';
      return { code: 0, invoice: { ...invoice, payments: zoho.payments.filter(p => p.invoices[0].invoice_id === invoice.invoice_id) } };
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

  'a receipt number already used by a different sale is not treated as this sale': async () => {
    const other = { invoice_id: 'old', invoice_number: 'KI-OLD', reference_number: 'QS-00001', customer_id: 'x', status: 'paid', balance: 0, line_items: [] };
    for (const clash of [{ date: '2025-11-09', total: 2000 }, { date: '2026-01-01', total: 2800 }]) {
      write('offline_sales_queue.json', [makeSale(1)]);
      zoho.invoices = [{ ...other, ...clash }];
      await push();
      const [sale] = read('offline_sales_queue.json');
      assert.strictEqual(sale.status, 'PENDING_SYNC');
      assert.match(sale.last_sync_error, /already used in Zoho by a different sale \(KI-OLD/);
      assert.strictEqual(sale.zoho_invoice_id, undefined);
      assert.strictEqual(zoho.invoices.length, 1);
      assert.strictEqual(zoho.payments.length, 0);
    }
  },

  'a retry does not duplicate an invoice that Zoho search cannot find yet': async () => {
    for (const lost of ['payment', 'invoice']) {
      write('offline_sales_queue.json', [makeSale(1)]);
      zoho.invoices = []; zoho.payments = [];
      zoho.searchLag = true;
      let failed = false;
      zoho.fail = (m, r) => {
        if (m !== 'POST' || failed) return null;
        if (lost === 'payment' && r === 'customerpayments') { failed = true; return { code: 9, message: 'busy' }; }
        return null;
      };
      zoho.loseInvoiceReply = lost === 'invoice';
      await push();
      assert.strictEqual(read('offline_sales_queue.json')[0].status, 'PENDING_SYNC');
      await push();
      assert.strictEqual(read('offline_sales_queue.json')[0].status, 'SYNCED');
      assert.strictEqual(zoho.invoices.length, 1);
      assert.strictEqual(zoho.payments.length, 1);
    }
  },

  'a synced sale left in draft or unpaid is finished once, for the money the till received': async () => {
    const split = { payments: [{ mode: 'Cash', amount: 500 }, { mode: 'Moniepoint POS', amount: 1500 }] };
    const sales = [1, 2, 3].map(n => makeSale(n, { status: 'SYNCED', zoho_invoice_id: `inv${n}`, ...(n === 3 ? { ...split, zoho_payment_id: 'p1' } : {}) }));
    const invoice = (n, x) => ({ invoice_id: `inv${n}`, invoice_number: `INV-${n}`, reference_number: `QS-0000${n}`, customer_id: 'x', date: '2026-01-01', line_items: [{ quantity: 2 }], status: 'sent', total: 2000, balance: 2000, ...x });
    zoho.invoices = [invoice(1, { status: 'draft' }), invoice(2, { total: 1999.96, balance: 1999.96 }), invoice(3, { balance: 1500 })];
    zoho.payments = [{ payment_id: 'p1', reference_number: 'QS-00003-1', amount: 500, invoices: [{ invoice_id: 'inv3' }] }];
    write('offline_sales_queue.json', sales);

    const preview = await server.repairSalesInZoho({ dryRun: true });
    assert.strictEqual(preview.repaired.length, 3);
    assert.strictEqual(zoho.payments.length, 1);
    assert.strictEqual(zoho.invoices[0].status, 'draft');
    assert.deepStrictEqual(read('offline_sales_queue.json'), sales);

    await assert.rejects(server.repairSalesInZoho({ sales }), /only be previewed/);

    const done = await server.repairSalesInZoho();
    assert.deepStrictEqual(done.review, []);
    assert.deepStrictEqual(zoho.invoices.map(i => i.balance), [0, 0, 0]);
    assert.notStrictEqual(zoho.invoices[0].status, 'draft');
    assert.deepStrictEqual(zoho.payments.map(p => p.amount), [500, 2000, 1999.96, 1500]);

    assert.strictEqual((await server.repairSalesInZoho()).repaired.length, 0);
    assert.strictEqual(zoho.payments.length, 4);
  },

  'kobo left owing by an older sync is cleared once': async () => {
    write('offline_sales_queue.json', [makeSale(1, { status: 'SYNCED', zoho_invoice_id: 'inv1', zoho_payment_id: 'p1' })]);
    zoho.invoices = [{ invoice_id: 'inv1', invoice_number: 'INV-1', reference_number: 'QS-00001', customer_id: 'x', date: '2026-01-01', line_items: [{ quantity: 6 }], status: 'partially_paid', total: 2000.02, balance: 0.02 }];
    zoho.payments = [{ payment_id: 'p1', reference_number: 'QS-00001', amount: 2000, invoices: [{ invoice_id: 'inv1' }] }];
    assert.deepStrictEqual((await server.repairSalesInZoho()).review, []);
    assert.strictEqual(zoho.invoices[0].balance, 0);
    assert.deepStrictEqual(zoho.payments.map(p => p.amount), [2000, 0.02]);
    await server.repairSalesInZoho();
    assert.strictEqual(zoho.payments.length, 2);
  },

  'the repair never pays a credit sale, and leaves anything doubtful for a person': async () => {
    const synced = (n, x) => makeSale(n, { status: 'SYNCED', zoho_invoice_id: `inv${n}`, ...x });
    write('offline_sales_queue.json', [
      synced(1, credit()), synced(2, credit()), synced(3), synced(4, { zoho_payment_id: 'gone' }), synced(5),
      synced(6, { payments: [{ mode: 'Cash', amount: 700 }] }), synced(7, { date: '2025-01-01' })
    ]);
    zoho.invoices = [1, 2, 3, 4, 5, 6, 7].map(n => ({
      invoice_id: `inv${n}`, invoice_number: `INV-${n}`, reference_number: `QS-0000${n}`, customer_id: 'x', date: n === 3 ? '2025-06-01' : n === 7 ? '2025-01-01' : '2026-01-01',
      line_items: [], status: n === 2 ? 'draft' : 'overdue', total: 2000, balance: n === 5 ? 1000 : 2000
    }));
    zoho.payments = [{ payment_id: 'hand', reference_number: '', amount: 1000, invoices: [{ invoice_id: 'inv5' }] }];
    const r = await server.repairSalesInZoho({ since: '2026-01-01' });
    assert.strictEqual(r.credit_unpaid, 1);
    assert.deepStrictEqual(r.repaired.map(e => e.receipt), ['QS-00002']);
    assert.strictEqual(zoho.invoices[1].status, 'sent');
    assert.deepStrictEqual(r.review.map(e => e.receipt), ['QS-00003', 'QS-00004', 'QS-00005', 'QS-00006']);
    assert.strictEqual(zoho.payments.length, 1);
    assert.match(read('offline_sales_queue.json')[4].zoho_review, /entered by hand/);
  },

  'the daily summary confirms DR only after Zoho is asked about every credit sale': async () => {
    const { buildDailySummary } = require(path.join(TMP, 'modules', 'daily_summary.js'));
    const synced = (n, x) => makeSale(n, { status: 'SYNCED', zoho_invoice_id: `inv${n}`, zoho_invoice_number: `INV-${n}`, ...x });
    const sales = [
      synced(1, { payments: [{ mode: 'Cash', amount: 500 }, { mode: 'Moniepoint POS', amount: 1500 }] }),
      synced(2, credit()), synced(3, credit()), synced(4, credit()),
      synced(5, { payments: [{ mode: 'Cash', amount: 2500 }], change: 500 }),
      synced(6, { date: '2026-01-02' }), synced(7)
    ];
    const invoice = (n, balance, x) => ({ invoice_id: `inv${n}`, invoice_number: `INV-${n}`, reference_number: `QS-0000${n}`, date: '2026-01-01', status: 'sent', total: 2000, balance, ...x });
    zoho.invoices = [invoice(1, 0), invoice(2, 2000), invoice(3, 0), invoice(4, 700), invoice(5, 0), invoice(7, 1500)];
    write('offline_sales_queue.json', sales);

    const before = buildDailySummary(sales, '2026-01-01');
    assert.deepStrictEqual([before.dr_confirmed, before.unconfirmed_count, before.dr_owing], [false, 3, 6000]);

    const check = await server.checkDailyDr('2026-01-01');
    const s = buildDailySummary(sales, '2026-01-01', check);
    assert.deepStrictEqual([s.sales_count, s.total_sales, s.cash, s.transfer], [6, 12000, 4500, 1500]);
    assert.strictEqual(s.cash + s.transfer + s.dr_sold, s.total_sales);
    assert.deepStrictEqual([s.dr_sold, s.dr_owing, s.dr_paid_since, s.dr_confirmed], [6000, 2700, 3300, true]);
    assert.deepStrictEqual(s.dr.map(r => r.status), ['owing', 'paid', 'part_paid']);
    assert.deepStrictEqual(s.paid_but_owing.map(r => r.receipt), ['QS-00007']);
    assert.deepStrictEqual(read('offline_sales_queue.json'), sales);
    assert.strictEqual(zoho.payments.length, 0);

    zoho.invoices[1] = invoice(2, 1800, { total: 1800 });
    const edited = buildDailySummary(sales, '2026-01-01', await server.checkDailyDr('2026-01-01'));
    assert.deepStrictEqual([edited.dr_confirmed, edited.dr[0].status, edited.dr[0].owing], [true, 'owing', 1800]);
    assert.match(edited.dr[0].note, /Changed in Zoho to ₦1,800/);

    // A credit sale made after the check, or one Zoho could not answer for, is never called confirmed.
    const later = buildDailySummary([...sales, makeSale(8, credit())], '2026-01-01', check);
    assert.deepStrictEqual([later.dr_confirmed, later.dr[3].status], [false, 'not_in_zoho']);
    zoho.fail = (m, r) => r === 'invoices/inv2' ? { code: 5, message: 'busy' } : null;
    const partial = buildDailySummary(sales, '2026-01-01', await server.checkDailyDr('2026-01-01'));
    assert.deepStrictEqual([partial.dr_confirmed, partial.dr[0].status, partial.dr[0].owing], [false, 'check', 2000]);
  },

  'only admin and finance with the right PIN can read the daily summary': async () => {
    write('offline_sales_queue.json', [makeSale(1)]);
    write('pos_users.json', [{ id: 'a', pin: '1234', role: 'admin' }, { id: 'f', pin: '2345', role: 'finance' }, { id: 'c', pin: '3456', role: 'cashier' }]);
    await new Promise(done => server.server.listen(0, '127.0.0.1', done));
    const ask = (method, route, body) => new Promise((resolve, reject) => {
      const req = require('http').request({ host: '127.0.0.1', port: server.server.address().port, path: route, method }, res => {
        let text = '';
        res.on('data', d => text += d).on('end', () => resolve([res.statusCode, text]));
      });
      req.on('error', reject);
      req.end(body ? JSON.stringify({ date: '2026-01-01', ...body }) : undefined);
    });
    try {
      for (const route of ['/api/daily-summary', '/api/daily-summary/check']) {
        for (const who of [{}, { user_id: 'f', pin: '3456' }, { user_id: 'c', pin: '3456' }, { user_id: 'a', pin: '3456' }, { user_id: 'a' }]) {
          const [status, text] = await ask('POST', route, who);
          assert.strictEqual(status, 403);
          assert(!text.includes('total'));
        }
      }
      assert.strictEqual((await ask('GET', '/api/daily-summary?date=2026-01-01'))[0], 405);
      for (const who of [{ user_id: 'a', pin: '1234' }, { user_id: 'f', pin: '2345' }]) {
        const [status, text] = await ask('POST', '/api/daily-summary', who);
        assert.deepStrictEqual([status, JSON.parse(text).summary.sales_count], [200, 1]);
      }
      assert.strictEqual((await ask('POST', '/api/catalog/unit', { user_id: 'f', pin: '2345' }))[0], 403); // units stay admin only
    } finally {
      server.server.closeAllConnections();
      await new Promise(done => server.server.close(done));
    }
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

  'kobo rounding between till and invoice neither blocks the payment nor leaves a balance': async () => {
    write('offline_sales_queue.json', [makeSale(1, {
      total: 1000, payments: [{ mode: 'Cash', amount: 1000 }],
      line_items: [{ item_id: 'A', name: 'A', unit: 'pcs', quantity: 3, rate: 333.33 }]
    })]);
    await push();
    assert.strictEqual(read('offline_sales_queue.json')[0].status, 'SYNCED');
    assert.strictEqual(zoho.payments[0].amount, 999.99);

    write('offline_sales_queue.json', [makeSale(2, {
      total: 17500, payments: [{ mode: 'Cash', amount: 7500 }, { mode: 'Cash', amount: 10000 }],
      line_items: [{ item_id: 'A', name: 'A', unit: 'pcs', quantity: 6, rate: 2916.67 }]
    })]);
    await push();
    assert.deepStrictEqual(zoho.payments.slice(1).map(p => p.amount), [7500, 10000.02]);
    assert.strictEqual(zoho.invoices[1].balance, 0);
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
