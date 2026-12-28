/**
 * Find till sales marked SYNCED whose Zoho invoice is still a draft or still unpaid, and finish them.
 *
 * Only money the till recorded as received is posted. Credit sales are never paid here, and anything
 * that does not add up is left alone and reported for a person to check.
 *
 * ctx is the same as for pushSaleToZoho. With dryRun nothing is written to Zoho or to the queue.
 */
const { pushSaleToZoho, isCreditSale, isSameSale, getInvoice } = require('./zoho_sale_push');

const money = n => `₦${Number(n || 0).toLocaleString()}`;
const paymentReferences = sale => new Set([String(sale.receipt_number), `${sale.receipt_number}-KOBO`, ...(sale.payments || []).map((_, i) => `${sale.receipt_number}-${i + 1}`)]);

async function listOpenInvoices(ctx) {
  const open = new Map();
  for (const status of ['draft', 'unpaid']) {
    for (let page = 1; ; page++) {
      const res = await ctx.api('GET', `invoices?status=${status}&per_page=200&page=${page}`);
      if (res?.code !== 0 || !Array.isArray(res.invoices)) throw new Error(res?.message || `Could not list ${status} invoices in Zoho`);
      res.invoices.forEach(i => open.set(String(i.invoice_id), i));
      if (!res.page_context?.has_more_page) break;
      if (page >= 25) throw new Error(`Too many ${status} invoices in Zoho to check safely`);
    }
  }
  return open;
}

// Returns why a person must look at this sale, or null when it is safe to finish automatically.
function reviewReason(sale, invoice) {
  if (invoice.status === 'void') return 'the invoice was voided in Zoho';
  if (!isSameSale(sale, invoice)) return `the invoice does not match this sale (${invoice.date}, ${money(invoice.total)})`;
  if (isCreditSale(sale)) return null;

  const splits = sale.payments || [];
  if (splits.some(p => /credit|account/i.test(p.mode || ''))) return 'the sale is part credit';
  const received = splits.length ? splits.reduce((sum, p) => sum + (Number(p.amount) || 0), 0) : Number(sale.amount_paid);
  if (!(Math.abs(received - Number(sale.total)) < 1)) return `the till recorded ${money(received)} received for a ${money(sale.total)} sale`;

  const applied = invoice.payments || [];
  const appliedIds = new Set(applied.map(p => String(p.payment_id)));
  const recordedIds = [...String(sale.zoho_payment_id || '').split(','), ...Object.values(sale.zoho_payments || {})].filter(Boolean);
  if (recordedIds.some(id => !appliedIds.has(String(id)))) return 'a payment the till posted earlier is no longer on the invoice';
  const ours = paymentReferences(sale);
  if (applied.some(p => !ours.has(String(p.reference_number || '').trim()))) return 'a payment was also entered by hand in Zoho';
  return null;
}

async function repairSyncedSales(sales, ctx, { dryRun = false, since = '' } = {}) {
  const result = { checked: 0, repaired: [], review: [], credit_unpaid: 0 };
  const candidates = sales.filter(s => s.status === 'SYNCED' && s.zoho_invoice_id && String(s.date || '') >= since);
  result.checked = candidates.length;
  if (!candidates.length) return result;
  const open = await listOpenInvoices(ctx);

  for (const sale of candidates) {
    const saleCtx = { ...ctx, save: patch => ctx.save(sale, patch) };
    const listed = open.get(String(sale.zoho_invoice_id));
    if (!listed) {
      if (sale.zoho_review && !dryRun) saleCtx.save({ zoho_review: undefined }); // settled since the last check
      continue;
    }
    const entry = { receipt: sale.receipt_number, invoice: listed.invoice_number };
    try {
      const before = await getInvoice(sale.zoho_invoice_id, ctx); // the list can be out of date
      const wasDraft = before.status === 'draft';
      if (!wasDraft && Number(before.balance) <= 0) continue;
      if (!wasDraft && isCreditSale(sale)) { result.credit_unpaid++; continue; }

      Object.assign(entry, { was: before.status, owing: Number(before.balance) });
      const reason = reviewReason(sale, before);
      if (reason) throw new Error(reason);
      if (dryRun) { result.repaired.push(entry); continue; }

      const { paymentIds } = await pushSaleToZoho(sale, saleCtx);
      const after = await getInvoice(sale.zoho_invoice_id, ctx);
      if (!isCreditSale(sale) && Number(after.balance) > 0) throw new Error(`the invoice still shows ${money(after.balance)} owing`);
      saleCtx.save({
        ...(paymentIds.length ? { zoho_payment_id: paymentIds.join(',') } : {}),
        zoho_repaired_at: new Date().toISOString(),
        zoho_review: undefined
      });
      result.repaired.push(entry);
    } catch (e) {
      entry.reason = e.message;
      result.review.push(entry);
      if (!dryRun && sale.zoho_review !== e.message) saleCtx.save({ zoho_review: e.message });
    }
  }
  return result;
}

module.exports = { repairSyncedSales, listOpenInvoices };
