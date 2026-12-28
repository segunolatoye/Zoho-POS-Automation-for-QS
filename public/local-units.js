// Local Prices: add, change or remove a selling unit that Zoho does not have.
const LOCAL_UNIT_NAMES = {
  pack: 'Pack', roll: 'Roll', dzn: 'Dozen', box: 'Box', bag: 'Bag', sachet: 'Sachet',
  jar: 'Jar', tin: 'Tin', can: 'Can', btl: 'Bottle', ctn: 'Carton', pcs: 'Piece'
};

const baseUnitOf = it => (it.units || []).find(u => u && u.is_base);

function openLocalUnit(id, key = '') {
  const it = getItem(id);
  const base = it && baseUnitOf(it);
  if (!base) return toast('This item has no base unit. Pull from Zoho first.');
  const current = key ? getBulkUnits(it).find(u => getUnitKey(u) === key) : null;
  const taken = new Set((it.units || []).map(getUnitKey));
  const names = Object.keys(LOCAL_UNIT_NAMES).filter(k => k === key || !taken.has(k));
  const baseName = getUnitKey(base).toUpperCase();
  const others = (it.units || []).filter(u => u !== current).map(u =>
    `${getUnitKey(u).toUpperCase()}${u.is_base ? '' : ` (${u.conversion_ratio} ${baseName})`} ${NGN(u.price || 0)}`).join(', ');

  $('#ov').innerHTML = `
    <div class="ov"><form class="modal lu" onsubmit="event.preventDefault(); saveLocalUnit('${escapeHtml(it.id)}')">
      <h3>${current ? 'Change unit' : 'Add unit'}</h3>
      <p><b>${escapeHtml(it.name)}</b><br>Now sold as ${escapeHtml(others)}</p>
      <label>Unit
        <select id="lu-unit" ${current ? 'disabled' : ''} onchange="showLocalUnitCheck('${escapeHtml(it.id)}')">
          ${names.map(k => `<option value="${k}" ${k === key ? 'selected' : ''}>${LOCAL_UNIT_NAMES[k]}</option>`).join('')}
        </select></label>
      <label>How many ${escapeHtml(baseName)} inside
        <input id="lu-ratio" type="number" min="2" step="1" required value="${current ? current.conversion_ratio : ''}" oninput="showLocalUnitCheck('${escapeHtml(it.id)}')"></label>
      <label>Selling price (₦)
        <input id="lu-price" type="number" min="1" step="1" required value="${current ? current.price : ''}" oninput="showLocalUnitCheck('${escapeHtml(it.id)}')"></label>
      <div id="lu-check" role="status"></div>
      <div class="lu-act">
        ${current ? `<button type="button" class="btn lu-del" onclick="removeLocalUnit(this, '${escapeHtml(it.id)}', '${escapeHtml(key)}')">Remove unit</button>` : ''}
        <button type="button" class="btn" onclick="closeModal()">Cancel</button>
        <button class="btn p">${current ? 'Save unit' : 'Add unit'}</button>
      </div>
    </form></div>`;
  showLocalUnitCheck(it.id);
  $(current ? '#lu-price' : '#lu-ratio').focus();
}

// Plain reading of what was typed, with anything that looks like a mistake.
function showLocalUnitCheck(id) {
  const it = getItem(id);
  const key = $('#lu-unit').value;
  const ratio = Number($('#lu-ratio').value);
  const price = Number($('#lu-price').value);
  const base = baseUnitOf(it);
  const b = getUnitKey(base).toUpperCase(), k = key.toUpperCase();
  const lines = [], warn = [];
  if (ratio >= 2) {
    lines.push(`1 ${k} = ${ratio} ${b}. Selling one takes ${ratio} ${b} from stock.`);
    for (const u of getBulkUnits(it).filter(u => getUnitKey(u) !== key)) {
      const size = Number(u.conversion_ratio), n = getUnitKey(u).toUpperCase();
      if (size === ratio) warn.push(`${n} also holds ${size} ${b}.`);
      else if (Math.max(size, ratio) % Math.min(size, ratio)) warn.push(`${ratio} does not divide evenly with a ${n} of ${size} ${b}. Check the size.`);
      else lines.push(size > ratio ? `${size / ratio} ${k} make 1 ${n}.` : `1 ${k} holds ${ratio / size} ${n}.`);
    }
    if (base.price) lines.push(`${ratio} single ${b} cost ${NGN(ratio * base.price)}.`);
    if (price && base.price && price > ratio * base.price) warn.push('This price is higher than buying the same number singly.');
    if (price && base.price && price <= base.price) warn.push(`This price is not above one ${b}.`);
    if (price && it.cost_price && price < ratio * it.cost_price) warn.push(`This price is below cost (${NGN(ratio * it.cost_price)}).`);
  }
  $('#lu-check').innerHTML = lines.map(l => `<div>${escapeHtml(l)}</div>`).join('') + warn.map(w => `<div class="lu-warn">${escapeHtml(w)}</div>`).join('');
}

async function sendLocalUnit(id, body) {
  try {
    const res = await fetch('/api/catalog/unit', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: state.user?.id, pin: state.user?.pin, item_id: id, ...body })
    }).then(r => r.json());
    if (!res.success) return toast(res.message || 'The unit could not be saved.');
    const it = getItem(id);
    stampCartUnits();
    it.units = res.item.units;
    it.carton_price = res.item.carton_price;
    realignCartUnits();
    const draft = (state.priceDrafts || {})[id];
    if (draft && draft.units) delete draft.units[body.unit];
    try { localStorage.setItem('qs_cached_catalog', JSON.stringify(state.items)); } catch (e) {}
    closeModal();
    renderPriceEditorView();
    toast(res.message);
  } catch (e) {
    toast('The unit could not be saved: ' + e.message);
  }
}

const saveLocalUnit = id => sendLocalUnit(id, {
  action: 'save', unit: $('#lu-unit').value, ratio: Number($('#lu-ratio').value), price: Number($('#lu-price').value)
});

// The first click asks, the second removes.
function removeLocalUnit(btn, id, key) {
  if (!btn.dataset.sure) {
    btn.dataset.sure = '1';
    btn.textContent = `Yes, remove ${LOCAL_UNIT_NAMES[key] || key}`;
    $('#lu-check').innerHTML = '<div class="lu-warn">This unit will no longer be sold. Past sales are not changed.</div>';
    return;
  }
  sendLocalUnit(id, { action: 'remove', unit: key });
}

// Carts point at a unit by its position. Note the unit's name before the item list changes, then find it again.
function stampCartUnits(carts = [state.cart]) {
  for (const cart of carts) for (const id in cart) {
    const it = getItem(id);
    const u = it && getItemUnits(it)[cart[id].unitIndex];
    if (u) cart[id].unitKey = getUnitKey(u);
  }
}

function realignCartUnits(cart = state.cart) {
  for (const id in cart) {
    const it = getItem(id);
    if (!it || !cart[id].unitKey) continue;
    const at = getItemUnits(it).findIndex(u => getUnitKey(u) === cart[id].unitKey);
    if (at >= 0) { cart[id].unitIndex = at; continue; }
    toast(`${it.name} was taken off the cart: ${cart[id].unitKey.toUpperCase()} is no longer sold. Add it again.`);
    delete cart[id];
  }
}

function replaceItems(items) {
  stampCartUnits();
  state.items = items;
  realignCartUnits();
}
