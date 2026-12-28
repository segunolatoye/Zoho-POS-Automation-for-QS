// Daily summary screen: total cash, transfer and DR, with DR checked against Zoho.
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const ds = { date: localDay(), data: null, checking: false, error: '' };

const DR_LABEL = {
  owing: ['Still unpaid', 'bad'], part_paid: ['Part paid', ''], paid: ['Paid since', 'ok'],
  not_in_zoho: ['Not in Zoho yet', ''], not_checked: ['Not checked', ''], check: ['Check in Zoho', '']
};

const canSeeSummary = () => ['admin', 'finance'].includes(state.user?.role);

const askSummary = (path, date) => fetch(path, {
  method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ date, user_id: state.user?.id, pin: state.user?.pin })
}).then(r => r.json());

// Called when the till is locked, so the next person to log in finds nothing left on screen.
function clearDailySummary() {
  ds.data = null;
  ds.error = '';
  ds.date = localDay();
  if (state.view === 'summary') {
    state.view = 'sell';
    $('#main').innerHTML = '';
  }
}

async function loadDailySummary({ check = false } = {}) {
  if (!canSeeSummary()) return;
  const date = ds.date;
  ds.error = '';
  const show = res => {
    if (ds.date !== date || !canSeeSummary()) return; // another day was chosen, or the till was locked, meanwhile
    ds.data = res.summary;
    if (state.view === 'summary') renderDailySummary();
  };
  try {
    const res = await askSummary('/api/daily-summary', date);
    if (!res.success) throw new Error(res.message);
    show(res);
  } catch (e) {
    ds.data = null;
    ds.error = 'The summary could not be loaded: ' + e.message;
    if (state.view === 'summary') renderDailySummary();
    return;
  }
  if (!check || ds.checking || !ds.data || !ds.data.sales_count) return;

  ds.checking = true;
  renderDailySummary();
  try {
    let res;
    for (let tries = 0; tries < 12; tries++) {
      if (!canSeeSummary()) return;
      res = await askSummary('/api/daily-summary/check', date);
      if (!res.busy) break;
      await new Promise(done => setTimeout(done, 5000)); // the regular sync is using Zoho
    }
    if (!res.success) throw new Error(res.message);
    show(res);
  } catch (e) {
    if (ds.date === date) ds.error = 'Zoho could not be checked: ' + e.message;
  } finally {
    ds.checking = false;
    if (state.view === 'summary') renderDailySummary();
    if (ds.date !== date) loadDailySummary({ check: true });
  }
}

function setSummaryDate(v) {
  if (!v) return;
  ds.date = v;
  ds.data = null;
  loadDailySummary({ check: true });
}

function drNote(d) {
  if (ds.checking) return ['', '<span class="spin"></span> Asking Zoho about every unpaid sale. DR is not confirmed yet.'];
  if (ds.error) return ['', escapeHtml(ds.error.replace(/\.$/, '')) + '. The DR total below is not confirmed. Select “Check with Zoho” to try again.'];
  if (!d.dr_count) return null;
  const when = d.checked_at ? new Date(d.checked_at).toLocaleString('en-NG', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
  if (d.dr_confirmed) return ['ok', `<i class="fa-solid fa-check"></i> DR confirmed with Zoho on ${when}.`];
  const n = d.unconfirmed_count;
  return ['', `${n} unpaid sale${n === 1 ? ' is' : 's are'} not confirmed with Zoho. They are counted at the full amount.`];
}

function renderDailySummary() {
  if (!canSeeSummary()) {
    $('#main').innerHTML = '<div class="page"><h1>Daily summary</h1><p style="color:var(--mute)">Only admin and finance can open the daily summary.</p></div>';
    return;
  }
  const d = ds.data;
  const head = `
    <div class="ds-head">
      <h1>Daily summary</h1>
      <input type="date" value="${ds.date}" max="${localDay()}" onchange="setSummaryDate(this.value)" aria-label="Day">
      <button class="btn" onclick="printDailySummary()" ${d ? '' : 'disabled'}><i class="fa-solid fa-print"></i> Print</button>
      <button class="btn p" onclick="loadDailySummary({ check: true })" ${ds.checking ? 'disabled' : ''}>${ds.checking ? 'Checking…' : 'Check with Zoho'}</button>
    </div>`;
  if (!d) {
    $('#main').innerHTML = `<div class="page"><div class="ds">${head}<div class="ds-note">${ds.error ? escapeHtml(ds.error) : 'Loading…'}</div></div></div>`;
    return;
  }
  if (!d.sales_count) {
    $('#main').innerHTML = `<div class="page"><div class="ds">${head}<div class="ds-sum">No sales were recorded on this till for this day. Choose another day above.</div></div></div>`;
    return;
  }

  const note = drNote(d);
  const accounts = Object.entries(d.transfer_by_account).map(([k, v]) => `${escapeHtml(k)} ${NGN(v)}`).join('<br>') || 'None';
  const rows = d.dr.map(r => {
    const [label, tone] = DR_LABEL[r.status];
    return `<tr><td><b>${escapeHtml(r.receipt)}</b></td><td>${escapeHtml(r.customer)}</td><td>${escapeHtml(r.invoice || '–')}</td>
      <td class="num">${NGN(r.total)}</td><td class="num"><b>${NGN(r.owing)}</b></td>
      <td><span class="st ${tone}">${label}</span>${r.note ? `<br><small style="color:var(--mute)">${escapeHtml(r.note)}</small>` : ''}</td></tr>`;
  }).join('');
  const odd = d.paid_but_owing.map(r => `<tr><td><b>${escapeHtml(r.receipt)}</b></td><td>${escapeHtml(r.customer)}</td><td>${escapeHtml(r.invoice)}</td>
      <td class="num">${NGN(r.total)}</td><td class="num">₦${r.owing.toLocaleString('en-NG')}</td></tr>`).join('');

  $('#main').innerHTML = `<div class="page"><div class="ds">${head}
    ${note ? `<div class="ds-note ${note[0]}" role="status"><span>${note[1]}</span></div>` : ''}
    <section class="ds-sum">
      <p><b>${NGN(d.total_sales)}</b> sold in ${d.sales_count} sale${d.sales_count === 1 ? '' : 's'}</p>
      <div class="ds-bar" aria-hidden="true">
        ${d.cash ? `<span class="ds-cash" style="flex:${d.cash}"></span>` : ''}
        ${d.transfer ? `<span class="ds-tran" style="flex:${d.transfer}"></span>` : ''}
        ${d.dr_sold ? `<span class="ds-dr" style="flex:${d.dr_sold}"></span>` : ''}
      </div>
      <div class="ds-figs">
        <div class="ds-cash"><h2>Total cash</h2><strong>${NGN(d.cash)}</strong><small>Received at the till</small></div>
        <div class="ds-tran"><h2>Total transfer</h2><strong>${NGN(d.transfer)}</strong><small>${accounts}</small></div>
        <div class="ds-dr"><h2>Total DR still unpaid</h2><strong>${NGN(d.dr_owing)}</strong>
          <small>${NGN(d.dr_sold)} sold on credit${d.dr_paid_since ? `<br>${NGN(d.dr_paid_since)} paid since` : ''}</small></div>
      </div>
    </section>
    <h2 class="ds-t">Sales without payment</h2>
    <div class="tw">${rows ? `<table><thead><tr><th>Receipt</th><th>Customer</th><th>Invoice</th><th class="num">Sold for</th><th class="num">Owing now</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>`
      : '<div class="ds-empty">Every sale on this day was paid.</div>'}</div>
    ${odd ? `<h2 class="ds-t">Paid at the till, but Zoho still shows money owing</h2>
      <div class="tw"><table><thead><tr><th>Receipt</th><th>Customer</th><th>Invoice</th><th class="num">Received</th><th class="num">Owing in Zoho</th></tr></thead><tbody>${odd}</tbody></table></div>
      <p style="color:var(--mute);margin:8px 0 0">These are not counted as DR. The till normally corrects them within an hour.</p>` : ''}
  </div></div>`;
}

function printDailySummary() {
  const d = ds.data;
  if (!d || !canSeeSummary()) return;
  const paper = state.pp.paper || '80';
  const line = (a, b, bold) => `<div style="display:flex;justify-content:space-between;gap:8px;${bold ? 'font-weight:700' : ''}"><span>${escapeHtml(a)}</span><span>${b}</span></div>`;
  $('#pgs').textContent = '@page{margin:0;size:' + (paper === 'A4' ? 'A4' : paper + 'mm auto') + '}';
  $('#prt').innerHTML = `<div style="font:12px/1.5 Arial,sans-serif;color:#000;padding:4mm;width:${paper === 'A4' ? '120mm' : paper === '58' ? '54mm' : '74mm'};box-sizing:border-box">
    ${storeHeaderHTML(state.pp).replace(/class="rc-c( rc-b)?" style="/g, (m, b) => `style="text-align:center;${b ? 'font-weight:700;' : ''}`)}
    <div style="text-align:center;font-weight:700;margin-top:4px">Daily summary, ${d.date}</div><hr>
    ${line('Sales (' + d.sales_count + ')', NGN(d.total_sales), true)}
    ${line('Total cash', NGN(d.cash))}
    ${line('Total transfer', NGN(d.transfer))}
    ${Object.entries(d.transfer_by_account).map(([k, v]) => line('  ' + k, NGN(v))).join('')}
    ${line('Sold on credit', NGN(d.dr_sold))}<hr>
    ${line('Total DR still unpaid', NGN(d.dr_owing), true)}
    <div>${d.dr_confirmed ? (d.dr_count ? 'Confirmed with Zoho ' + new Date(d.checked_at).toLocaleString('en-NG') : 'No credit sales') : 'NOT CONFIRMED: ' + d.unconfirmed_count + ' sale(s) not checked'}</div><hr>
    ${d.dr.filter(r => r.owing > 0).map(r => line(r.receipt + ' ' + r.customer, NGN(r.owing))).join('')}
  </div>`;
  setTimeout(() => window.print(), 80);
}
