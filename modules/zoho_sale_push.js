/**
 * Push one till sale to Zoho: customer -> invoice -> sent -> payment(s).
 *
 * Every step is safe to retry. Progress is handed to `save` as soon as Zoho confirms it, and
 * anything Zoho does not confirm throws, so the caller leaves the sale PENDING_SYNC.
 *
 * ctx = {
 *   api(method, endpoint, body) -> parsed Zoho JSON (organization_id is added by the caller),
 *   save(patch)                 -> persist fields on the queued sale,
 *   catalog, unitGroups, storeConfig, log(message), warn(message)
 * }
 */
const { itemConversions, resolveZohoInvoiceLine } = require('./zoho_invoice_units');
const { buildPaymentModeMap } = require('./store_config');

const WALK_IN_ID = '1560234000000095179';
// This ID was once mapped to walk-in by mistake. In Zoho it is the customer 'kay bee'.
const LEGACY_WALK_IN_ID = '1560234000000102202';

const roundMoney = n => Math.round((Number(n) || 0) * 100) / 100;
const isWalkInName = name => /walk\s*[-]?\s*in/i.test(name || '');
const cleanName = name => String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
const zohoError = (res, fallback) => new Error((res && res.message) || fallback);

function isCreditSale(sale) {
  const mode = (sale.payment_mode || '').toLowerCase();
  const firstMode = sale.payments?.[0]?.mode || '';
  return Boolean(sale.is_credit || mode.includes('credit') || mode.includes('account') ||
    (sale.amount_paid === 0 && (!sale.payments?.length || firstMode.includes('Credit') || firstMode.includes('Account'))));
}

async function resolveCustomerId(sale, ctx) {
  const id = String(sale.customer_id || '');
  if (id === LEGACY_WALK_IN_ID && (!sale.customer_name || isWalkInName(sale.customer_name))) return WALK_IN_ID;
  if (id && !id.startsWith('loc_cust_')) return id;

  const name = String(sale.customer_name || '').trim();
  let problem = 'the sale has no customer name';
  if (name && !isWalkInName(name)) {
    try {
      const found = await ctx.api('GET', `contacts?contact_name=${encodeURIComponent(name)}`);
      if (found?.code !== 0 || !Array.isArray(found.contacts)) throw zohoError(found, 'customer lookup failed');
      // Exact name only. A near match would bill somebody else.
      const match = found.contacts.find(c => cleanName(c.contact_name) === cleanName(name));
      if (match) return match.contact_id;

      const created = await ctx.api('POST', 'contacts', { contact_name: name, customer_name: name });
      if (created?.code === 0 && created.contact) return created.contact.contact_id;
      throw zohoError(created, 'customer could not be created');
    } catch (e) {
      problem = e.message;
    }
  }

  // Debt must land on the right account, so a credit sale waits for the next sync instead.
  if (isCreditSale(sale)) throw new Error(`Credit sale not posted, customer "${name}" not resolved in Zoho: ${problem}`);
  if (name && !isWalkInName(name)) ctx.warn(`${sale.receipt_number}: customer "${name}" not resolved (${problem}). Posting paid sale to Walk-in.`);
  return WALK_IN_ID;
}

// The till discount is a percentage of the whole sale. Spreading it over the line rates makes the
// Zoho invoice total equal what the customer actually paid.
function discountedLine(sale, line) {
  const pct = Math.min(100, Math.max(0, parseFloat(sale.discount) || 0));
  if (!pct) return line;
  return { ...line, rate: roundMoney((parseFloat(line.rate) || 0) * (1 - pct / 100)) };
}

async function buildInvoiceLines(sale, ctx, { useConversions }) {
  const locationId = ctx.storeConfig.zoho_location_id;
  const lines = [];
  for (const raw of sale.line_items || []) {
    const item = ctx.catalog.find(i => String(i.id) === String(raw.item_id));
    let conversions = [];
    if (useConversions) {
      const res = await ctx.api('GET', `items/${encodeURIComponent(raw.item_id)}`).catch(() => null);
      const liveItem = res?.item || null;
      if (item && liveItem?.unit) item.zoho_unit = liveItem.unit;
      conversions = itemConversions(item, ctx.unitGroups, liveItem);
    }
    const line = resolveZohoInvoiceLine(item, discountedLine(sale, raw), conversions);
    if (locationId) line.location_id = locationId;
    lines.push(line);
  }
  return lines;
}

function invoiceNotes(sale, customerId) {
  const tiller = sale.tilled_by || sale.salesperson || '';
  const notes = [];
  if (sale.customer_name && !isWalkInName(sale.customer_name) && customerId === WALK_IN_ID) notes.push(`Customer: ${sale.customer_name}`);
  if (tiller) notes.push(`Tilled By: ${tiller}`);
  if (parseFloat(sale.discount) > 0) notes.push(`Discount: ${parseFloat(sale.discount)}% (included in rates)`);
  return notes.join(' | ');
}

// Zoho totals can differ from the till by kobo rounding on each unit.
function isSameSale(sale, invoice) {
  const quantity = (sale.line_items || []).reduce((sum, l) => sum + (Number(l.quantity) || 0), 0);
  return invoice.date === sale.date && Math.abs(Number(invoice.total) - Number(sale.total)) <= 1 + quantity * 0.01;
}

async function findInvoice(sale, ctx) {
  // Zoho's search can miss an invoice for a while after it is created, so trust the saved ID first.
  if (sale.zoho_invoice_id) return { invoice_id: sale.zoho_invoice_id };

  const res = await ctx.api('GET', `invoices?reference_number=${encodeURIComponent(sale.receipt_number)}`);
  // Without a definite answer, creating an invoice could duplicate the sale.
  if (res?.code !== 0 || !Array.isArray(res.invoices)) throw zohoError(res, 'Could not check Zoho for an existing invoice');
  let candidates = res.invoices;
  if (!candidates.length && sale.sync_attempts > 1) {
    // An earlier attempt may have created it without the till seeing the reply. The newest-first list has no such delay.
    const recent = await ctx.api('GET', 'invoices?sort_column=created_time&sort_order=D&per_page=200');
    if (recent?.code !== 0 || !Array.isArray(recent.invoices)) throw zohoError(recent, 'Could not check Zoho for an existing invoice');
    candidates = recent.invoices;
  }
  const sameNumber = candidates.filter(i => String(i.reference_number || '').trim() === String(sale.receipt_number).trim());
  if (!sameNumber.length) return null;

  // A receipt number alone does not prove it is this sale: another till can have issued the same number.
  const match = sameNumber.find(i => isSameSale(sale, i));
  if (match) return match;
  const other = sameNumber[0];
  throw new Error(`Receipt number ${sale.receipt_number} is already used in Zoho by a different sale ` +
    `(${other.invoice_number}, ${other.date}, \u20A6${Number(other.total).toLocaleString()}). This sale was not posted`);
}

async function createInvoice(sale, customerId, ctx) {
  const locationId = ctx.storeConfig.zoho_location_id;
  const payload = {
    customer_id: customerId,
    date: sale.date,
    due_date: sale.date,
    ...(locationId ? { location_id: locationId } : {}),
    transaction_rounding_type: 'no_rounding',
    reference_number: sale.receipt_number,
    salesperson_name: sale.tilled_by || sale.salesperson || '',
    notes: invoiceNotes(sale, customerId),
    line_items: await buildInvoiceLines(sale, ctx, { useConversions: true })
  };
  let res = await ctx.api('POST', 'invoices', payload);

  // If Zoho rejects the conversion, retry with base-unit quantities.
  // Do not drop the unit and let Zoho substitute carton for a pack sale.
  if (res?.code !== 0 && (res?.code === 2804 || /unit conversion/i.test(res?.message || ''))) {
    ctx.log(`Unit conversion rejected for ${sale.receipt_number} (${res.message}). Retrying with base units from the till...`);
    res = await ctx.api('POST', 'invoices', {
      ...payload,
      line_items: await buildInvoiceLines(sale, ctx, { useConversions: false })
    });
  }
  if (res?.code !== 0 || !res.invoice) throw zohoError(res, 'Zoho rejected invoice');
  return res.invoice;
}

async function getInvoice(id, ctx) {
  const res = await ctx.api('GET', `invoices/${id}`);
  if (res?.code !== 0 || !res.invoice) throw zohoError(res, 'Could not read the invoice back from Zoho');
  return res.invoice;
}

async function findPayment(reference, invoice, ctx) {
  // Payments listed on the invoice itself are current. The search below can lag behind.
  const applied = (invoice.payments || []).find(p => String(p.reference_number || '').trim() === reference);
  if (applied) return applied;

  const res = await ctx.api('GET', `customerpayments?reference_number=${encodeURIComponent(reference)}`);
  const list = res?.customerpayments || res?.payments;
  if (res?.code !== 0 || !Array.isArray(list)) throw zohoError(res, 'Could not check Zoho for an existing payment');
  return list.find(p => String(p.reference_number || '').trim() === reference &&
    (!p.customer_id || String(p.customer_id) === String(invoice.customer_id))) || null;
}

function paymentAccount(mode, map) {
  if (map[mode]) return map[mode];
  const m = mode || '';
  if (m.includes('POS') || m.includes('Moniepoint')) return map['Moniepoint POS'];
  if (m.includes('Transfer') || m.includes('First')) return map['First Bank Transfer'];
  return map['Cash'];
}

async function recordPayments(sale, invoice, isNewInvoice, ctx) {
  const accounts = buildPaymentModeMap(ctx.storeConfig);
  const locationId = ctx.storeConfig.zoho_location_id;
  const splits = sale.payments?.length ? sale.payments : [{ mode: sale.payment_mode || 'Cash', amount: invoice.total }];
  const recorded = { ...(sale.zoho_payments || {}) }; // reference -> Zoho payment ID
  let balance = roundMoney(Number.isFinite(Number(invoice.balance ?? NaN)) ? invoice.balance : invoice.total);

  // Per-unit rates are rounded to kobo, so the invoice can differ slightly from the till total.
  const quantity = (invoice.line_items || sale.line_items || []).reduce((sum, l) => sum + (Number(l.quantity) || 0), 0);
  const tolerance = 1 + quantity * 0.01;
  const koboRounding = 0.01 + quantity * 0.005;
  const lastSplit = splits.reduce((last, p, i) => (roundMoney(p.amount) > 0 ? i : last), -1);

  async function post(mode, amount, reference) {
    const account = paymentAccount(mode, accounts);
    const res = await ctx.api('POST', 'customerpayments', {
      customer_id: invoice.customer_id,
      payment_mode: account.mode,
      amount,
      date: sale.date,
      account_id: account.accountId,
      ...(locationId ? { location_id: locationId } : {}),
      reference_number: reference,
      invoices: [{ invoice_id: invoice.invoice_id, amount_applied: amount }]
    });
    if (res?.code !== 0 || !res.payment) {
      throw new Error(`Invoice ${invoice.invoice_number} is in Zoho but the ${mode} payment failed: ${res?.message || 'no reply'}`);
    }
    recorded[reference] = res.payment.payment_id;
    balance = roundMoney(balance - amount);
    ctx.save({ zoho_payments: { ...recorded } });
    ctx.log(`Payment logged: \u20A6${amount.toLocaleString()} -> ${account.mode} (${account.accountId})`);
  }

  for (let i = 0; i < splits.length; i++) {
    const wanted = roundMoney(splits[i].amount);
    if (wanted <= 0) continue;
    const reference = splits.length > 1 ? `${sale.receipt_number}-${i + 1}` : String(sale.receipt_number);
    if (recorded[reference]) continue;

    // On a retry the payment may have reached Zoho even though the till never saw the reply.
    const existing = isNewInvoice ? null : await findPayment(reference, invoice, ctx);
    if (existing) {
      recorded[reference] = existing.payment_id;
      ctx.save({ zoho_payments: { ...recorded } });
      continue;
    }

    if (balance <= 0 && !isNewInvoice) {
      // Settled by hand in Zoho under another reference. Paying again would double count.
      ctx.warn(`${sale.receipt_number}: invoice ${invoice.invoice_number} is already paid in Zoho. Payment ${reference} not posted.`);
      continue;
    }
    if (wanted - balance > tolerance) {
      throw new Error(`Payment of ₦${wanted.toLocaleString()} is more than the ₦${balance.toLocaleString()} due on Zoho invoice ${invoice.invoice_number}`);
    }
    // The last payment also clears a few kobo of rounding, which would otherwise leave the invoice overdue.
    const amount = i === lastSplit && Math.abs(balance - wanted) <= koboRounding ? balance : Math.min(wanted, balance);
    if (amount <= 0) continue;

    await post(splits[i].mode, amount, reference);
  }

  // Older syncs posted the whole-naira payment and left a few kobo owing. Clear only that rounding.
  if (lastSplit >= 0 && balance > 0 && balance <= koboRounding) {
    await post(splits[lastSplit].mode, balance, `${sale.receipt_number}-KOBO`);
  }

  return Object.values(recorded);
}

async function pushSaleToZoho(sale, ctx) {
  let invoice = await findInvoice(sale, ctx);
  const isNewInvoice = !invoice;

  if (isNewInvoice) {
    const customerId = await resolveCustomerId(sale, ctx);
    if (customerId !== sale.customer_id) ctx.save({ customer_id: customerId });
    invoice = await createInvoice(sale, customerId, ctx);
    ctx.log(`Created Zoho Invoice: ${invoice.invoice_number}`);
  } else {
    invoice = await getInvoice(invoice.invoice_id, ctx);
    ctx.log(`Found existing Zoho Invoice ${invoice.invoice_number} for receipt ${sale.receipt_number} (preventing duplicate)`);
  }
  if (invoice.status === 'void') throw new Error(`Zoho invoice ${invoice.invoice_number} for this receipt was voided`);
  ctx.save({ zoho_invoice_id: invoice.invoice_id, zoho_invoice_number: invoice.invoice_number });

  // A draft invoice is not a completed sync.
  if (invoice.status === 'draft') {
    const sent = await ctx.api('POST', `invoices/${invoice.invoice_id}/status/sent`, {});
    invoice = await getInvoice(invoice.invoice_id, ctx);
    if (invoice.status === 'draft') throw zohoError(sent, `Zoho invoice ${invoice.invoice_number} stayed in draft`);
  }
  // From here Zoho has deducted the stock, so a pull must not deduct this sale again.
  ctx.save({ zoho_stock_deducted: true });

  const paymentIds = isCreditSale(sale) ? [] : await recordPayments(sale, invoice, isNewInvoice, ctx);
  return { invoice, paymentIds };
}

module.exports = { pushSaleToZoho, isCreditSale, isSameSale, getInvoice };
