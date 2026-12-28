/**
 * Daily totals from the till, with every credit (DR) sale checked against its Zoho invoice.
 *
 * Cash and transfer come from what the till received. DR is only "confirmed" when Zoho has been asked
 * about every credit sale of the day, because customers also pay in Zoho after the sale is made.
 */
const { isCreditSale, getInvoice } = require('./zoho_sale_push');
const { listOpenInvoices } = require('./zoho_sale_repair');

const round = n => Math.round((Number(n) || 0) * 100) / 100;

function tendersOf(sale) {
  const list = (sale.payments || []).filter(p => Number(p.amount) > 0).map(p => ({ mode: p.mode || 'Cash', amount: Number(p.amount) }));
  if (!list.length) return [{ mode: sale.payment_mode || 'Cash', amount: Number(sale.total) || 0 }];
  // Some tills store the amount handed over. Change given back is not income.
  const over = round(list.reduce((sum, p) => sum + p.amount, 0) - sale.total);
  const cash = list.find(p => /cash/i.test(p.mode));
  if (cash && over > 0 && Math.abs(over - (Number(sale.change) || 0)) < 0.01) cash.amount = round(cash.amount - over);
  return list;
}

function drStatus(sale, seen) {
  if (sale.status !== 'SYNCED' || !sale.zoho_invoice_id) return { status: 'not_in_zoho', owing: Number(sale.total) || 0 };
  if (!seen) return { status: 'not_checked', owing: Number(sale.total) || 0 };
  if (seen.problem) return { status: 'check', owing: Number(sale.total) || 0, note: seen.problem };
  // Someone corrected the invoice in Zoho. Its figure is the debt, but say so.
  const edited = Math.abs(seen.total - sale.total) >= 5 ? { note: `Changed in Zoho to ₦${seen.total.toLocaleString()}` } : {};
  if (seen.balance <= 0) return { status: 'paid', owing: 0, paid: seen.total, ...edited };
  return { status: seen.balance < round(seen.total) ? 'part_paid' : 'owing', owing: seen.balance, paid: round(seen.total - seen.balance), ...edited };
}

function buildDailySummary(allSales, date, check = null) {
  const sales = allSales.filter(s => s.date === date);
  const seen = check?.invoices || {};
  const out = {
    date, sales_count: sales.length, total_sales: 0, cash: 0, transfer: 0, transfer_by_account: {},
    dr_sold: 0, dr_owing: 0, dr_paid_since: 0, dr_count: 0,
    dr_confirmed: true, unconfirmed_count: 0, checked_at: check?.checked_at || null, dr: [], paid_but_owing: []
  };
  for (const sale of sales) {
    const row = {
      id: sale.id, receipt: sale.receipt_number, customer: sale.customer_name || 'Walk-in Customer',
      invoice: sale.zoho_invoice_number || '', total: round(sale.total)
    };
    out.total_sales += row.total;
    if (isCreditSale(sale)) {
      const dr = drStatus(sale, seen[sale.id]);
      out.dr_count++;
      out.dr_sold += row.total;
      out.dr_owing += dr.owing;
      out.dr_paid_since += dr.paid || 0;
      if (['not_checked', 'not_in_zoho', 'check'].includes(dr.status)) out.unconfirmed_count++;
      out.dr.push({ ...row, ...dr });
      continue;
    }
    for (const t of tendersOf(sale)) {
      if (/cash/i.test(t.mode)) out.cash += t.amount;
      else {
        out.transfer += t.amount;
        out.transfer_by_account[t.mode] = round((out.transfer_by_account[t.mode] || 0) + t.amount);
      }
    }
    if (seen[sale.id]?.balance > 0) out.paid_but_owing.push({ ...row, owing: seen[sale.id].balance });
  }
  for (const k of ['total_sales', 'cash', 'transfer', 'dr_sold', 'dr_owing', 'dr_paid_since']) out[k] = round(out[k]);
  out.dr_confirmed = out.unconfirmed_count === 0;
  return out;
}

// Reads Zoho only. Returns what each invoice of the day shows right now.
async function checkDayInZoho(allSales, date, ctx) {
  const synced = allSales.filter(s => s.date === date && s.status === 'SYNCED' && s.zoho_invoice_id);
  const invoices = {};
  if (synced.length) {
    const open = await listOpenInvoices(ctx);
    // Credit sales are always read one by one, so "paid" is seen on the invoice and never assumed.
    const toRead = synced.filter(s => isCreditSale(s) || open.has(String(s.zoho_invoice_id)));
    for (let i = 0; i < toRead.length; i += 5) {
      await Promise.all(toRead.slice(i, i + 5).map(async sale => {
        try {
          const inv = await getInvoice(sale.zoho_invoice_id, ctx);
          const problem = inv.status === 'void' ? 'The invoice was voided in Zoho'
            : inv.status === 'draft' ? 'The invoice is still a draft in Zoho'
              : String(inv.reference_number || '').trim() !== String(sale.receipt_number) ? 'The invoice in Zoho has a different receipt number' : null;
          invoices[sale.id] = { balance: round(inv.balance), total: round(inv.total), status: inv.status, ...(problem ? { problem } : {}) };
        } catch (e) {
          invoices[sale.id] = { balance: 0, total: round(sale.total), problem: `Could not read the invoice: ${e.message}` };
        }
      }));
    }
  }
  return { checked_at: new Date().toISOString(), invoices };
}

module.exports = { buildDailySummary, checkDayInZoho };
