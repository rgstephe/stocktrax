'use strict';

let categories = [];
let units = [];
let locations = [];

// ---- office context -------------------------------------------------------
// When multi-office is on, the header switcher picks which office the console
// is looking at ('all' or an office id). Remembered per browser.
let multi = false;
let offices = [];          // active + inactive
let mainOffice = null;
let officeView = 'all';
let labelPrefs = { size: 'sheet', showName: false };
let companyName = '';

// Who is signed in. Office managers work in their home office only (the
// server enforces this too); admins see everything.
let me = { role: 'admin' };
function isMgr() { return me.role === 'manager'; }
const ROLE_LABEL = { admin: 'Admin', manager: 'Office manager', tech: 'Tech' };

// The app's built-in default name (older installs may still hold "StockTrax").
function isDefaultName(n) { return !n || n === 'Allokis' || n === 'StockTrax'; }
function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }

async function loadOffices() {
  const r = await api.get('/api/offices');
  multi = !!r.enabled;
  offices = r.offices;
  mainOffice = offices.find((o) => o.is_main) || offices[0] || null;
  document.body.classList.toggle('multi', multi);
  const sw = document.getElementById('officeSwitch');
  sw.hidden = !multi || isMgr();
  if (multi && isMgr()) {
    officeView = String(me.office_id);
  } else if (multi) {
    const saved = lsGet('allokis.office') || lsGet('stocktrax.office') || 'all';
    officeView = saved === 'all' || activeOffices().some((o) => String(o.id) === saved) ? saved : 'all';
    document.getElementById('officeSel').innerHTML =
      '<option value="all">All offices</option>' +
      activeOffices().map((o) => `<option value="${o.id}">${escapeHtml(o.name)}</option>`).join('');
    document.getElementById('officeSel').value = officeView;
  } else {
    officeView = mainOffice ? String(mainOffice.id) : 'all';
  }
}
function allActiveOffices() { return offices.filter((o) => o.active); }
// Offices this console can work in (an office manager: just their own).
function activeOffices() {
  const act = allActiveOffices();
  return isMgr() && multi ? act.filter((o) => String(o.id) === String(me.office_id)) : act;
}
function officeById(id) { return offices.find((o) => String(o.id) === String(id)); }
// Query-string fragment for the current view ('' in single-office mode).
function officeQS(prefix) {
  if (!multi) return '';
  return (prefix || '?') + 'office_id=' + encodeURIComponent(officeView);
}
// The specific office an action applies to (main when viewing "all").
function workOffice() {
  if (!multi) return mainOffice ? mainOffice.id : null;
  return officeView !== 'all' ? Number(officeView) : (mainOffice ? mainOffice.id : null);
}
function viewingAll() { return multi && officeView === 'all'; }
function officeOptions(selected, withAll, list) {
  return (withAll ? '<option value="all">All offices</option>' : '') +
    (list || activeOffices()).map((o) => `<option value="${o.id}"${String(o.id) === String(selected) ? ' selected' : ''}>${escapeHtml(o.name)}</option>`).join('');
}
function officeLabel() {
  if (!multi) return '';
  return viewingAll() ? 'All offices' : (officeById(officeView) || {}).name || '';
}

document.getElementById('officeSel').addEventListener('change', (e) => {
  officeView = e.target.value;
  lsSet('allokis.office', officeView);
  const active = document.querySelector('#nav button.active');
  loadTab(active ? active.dataset.tab : 'dashboard');
});

async function loadLabelPrefs() {
  try {
    const s = await api.get('/api/settings');
    labelPrefs = { size: s.label_size || 'sheet', showName: s.label_show_name === '1' };
    companyName = isDefaultName(s.company_name) ? '' : s.company_name;
  } catch (e) { /* keep defaults */ }
}

// ---- tabs -----------------------------------------------------------------
document.getElementById('nav').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-tab]');
  if (!btn) return;
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('active', b === btn));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === btn.dataset.tab));
  loadTab(btn.dataset.tab);
});

function loadTab(name) {
  if (name === 'dashboard') loadDashboard();
  else if (name === 'receive') loadReceive();
  else if (name === 'items') loadItems();
  else if (name === 'count') loadCount();
  else if (name === 'techs') loadTechs();
  else if (name === 'log') loadLog();
  else if (name === 'reports') loadReports();
  else if (name === 'settings') loadSettings();
}

// ---- shared taxonomy ------------------------------------------------------
async function ensureTaxonomy() {
  if (!categories.length) categories = await api.get('/api/categories');
  if (!units.length) units = await api.get('/api/units');
  if (!locations.length) locations = await api.get('/api/locations');
}
function locationsFor(officeId) {
  return locations.filter((l) => String(l.office_id) === String(officeId));
}
function optionList(rows, selected) {
  return ['<option value="">-</option>']
    .concat(rows.map((r) =>
      `<option value="${r.id}"${r.id === selected ? ' selected' : ''}>${escapeHtml(r.name)}</option>`))
    .join('');
}

// ---- counted vs weighed items ---------------------------------------------
// Weighed items (track_by 'weight') hold amounts in their weight unit, to the
// hundredth. Counted items are whole numbers, as before.
const WEIGHT_UNITS = [['lb', 'Pounds (lb)'], ['oz', 'Ounces (oz)'], ['kg', 'Kilograms (kg)'], ['g', 'Grams (g)']];
const GRAMS = { lb: 453.59237, oz: 28.349523125, kg: 1000, g: 1 };
function isWeighed(i) { return !!i && i.track_by === 'weight'; }
function wUnit(i) { return (i && i.weight_unit) || 'lb'; }
function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
function fmtNum(n) { return round2(Number(n) || 0).toLocaleString(undefined, { maximumFractionDigits: 2 }); }
// "37.5 lb" for weighed items, "12" for counted ones.
function amt(i, n) { return isWeighed(i) ? fmtNum(n) + ' ' + wUnit(i) : fmtNum(n); }
// Same, but counted items also get their unit name ("12 box").
function amtUnit(i, n) { return isWeighed(i) ? amt(i, n) : fmtNum(n) + (i && i.unit ? ' ' + i.unit : ''); }
// "about 2.3 pail" for weighed items with a package size.
function packHint(i, n) {
  if (!(n > 0)) return '';
  if (!isWeighed(i)) {
    // counted items that come in packages: "3 box + 6"
    const per = Number(i && i.per_pack) || 0;
    if (per < 2) return '';
    const full = Math.floor(n / per);
    const rest = n - full * per;
    const pkg = i.pack_unit || 'pkg';
    if (!full) return '';
    return fmtNum(full) + ' ' + pkg + (rest ? ' + ' + fmtNum(rest) : '');
  }
  if (!i.pack_size) return '';
  return 'about ' + fmtNum(Math.round((n / i.pack_size) * 10) / 10) + ' ' + (i.unit || 'pkg');
}
function weightUnitOptions(sel) {
  return WEIGHT_UNITS.map(([v, l]) => `<option value="${v}"${v === sel ? ' selected' : ''}>${l}</option>`).join('');
}
// A movement's amount (unit_label is set for weighed items).
function txAmt(t) { return t.unit_label ? fmtNum(t.quantity) + ' ' + t.unit_label : fmtNum(t.quantity); }
// Validate an amount typed for an item. Returns the number or null.
function readAmount(i, raw, allowZero) {
  const n = Number(raw);
  if (raw === '' || raw == null || !Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) return null;
  if (isWeighed(i)) { const r = round2(n); return allowZero || r > 0 ? r : null; }
  return Number.isInteger(n) ? n : null;
}
function amountError(i, allowZero) {
  if (isWeighed(i)) return allowZero ? 'Enter a weight of 0 or more' : 'Enter a weight greater than 0';
  return allowZero ? 'Enter a whole number of 0 or more' : 'Enter a whole number of 1 or more';
}

// ---- DASHBOARD ------------------------------------------------------------
let lastLow = [];
async function loadDashboard() {
  const d = await api.get('/api/dashboard' + officeQS());
  lastLow = d.lowStock;
  document.querySelector('#dashboard .page-sub').textContent =
    multi ? 'Current stock at a glance: ' + officeLabel() + '.' : 'Current stock at a glance.';
  document.getElementById('stats').innerHTML =
    stat(d.totals.items, 'Distinct items') +
    stat(fmtNum(d.totals.units), 'Counted units on hand') +
    stat(d.lowStock.length, 'Low-stock items');

  const banner = document.getElementById('lowBanner');
  banner.innerHTML = d.lowStock.length
    ? `<div class="banner"><span class="dot"></span> ${d.lowStock.length} item${d.lowStock.length > 1 ? 's' : ''} at or below the low-stock threshold.</div>`
    : '';

  const showOffice = viewingAll();
  document.getElementById('lowTable').innerHTML = d.lowStock.length
    ? table((showOffice ? ['Office'] : []).concat(['Item', 'Category', 'Room', 'On hand', 'Threshold']),
        d.lowStock.map((i) => `<tr class="is-low">${showOffice ? `<td>${escapeHtml(i.office)}</td>` : ''}<td>${escapeHtml(i.name)}</td><td>${escapeHtml(i.category || '')}</td><td>${escapeHtml(i.location || '')}</td><td class="num">${amt(i, i.quantity)}${packHint(i, i.quantity) ? `<span class="stock-break">${escapeHtml(packHint(i, i.quantity))}</span>` : ''}</td><td class="num">${amt(i, i.low_stock_threshold)}</td></tr>`))
    : '<div class="empty">Everything is above its threshold. 👍</div>';
  document.getElementById('printLow').disabled = !d.lowStock.length;

  document.getElementById('recentTable').innerHTML = d.recent.length
    ? table(txHeaders(), d.recent.map(txRow))
    : '<div class="empty">No activity yet.</div>';
}
function stat(n, l) { return `<div class="stat"><div class="n">${n}</div><div class="l">${l}</div></div>`; }

// ---- RECEIVE --------------------------------------------------------------
let pendingItem = null;   // set when a known item was scanned (add-qty path)

function rcvOffice() {
  return multi ? Number(document.getElementById('rcvOffice').value) || workOffice() : workOffice();
}
async function loadReceive() {
  await ensureTaxonomy();
  document.getElementById('rcvCategory').innerHTML = optionList(categories);
  document.getElementById('rcvUnit').innerHTML = optionList(units);
  document.getElementById('rcvPackUnit').innerHTML = optionList(units);
  if (multi) document.getElementById('rcvOffice').innerHTML = officeOptions(workOffice());
  document.getElementById('rcvLocation').innerHTML = optionList(locationsFor(rcvOffice()));
  document.getElementById('rcvForm').style.display = 'none';
  document.getElementById('rcvPreview').innerHTML = '';
  pendingItem = null;
  rcvSetTracking(null);
  const input = document.getElementById('rcvBarcode');
  input.value = '';
  input.focus();
  document.getElementById('rcvLabelArea').innerHTML = '';
}

// --- Receive: count vs weight ---
// Known items keep their tracking (change it under Items > Edit, which can
// convert the stock on hand). New items pick it here.
function rcvSetTracking(item) {
  const known = !!item;
  document.getElementById('rcvTrack').value = known && isWeighed(item) ? 'weight' : 'count';
  document.getElementById('rcvWeightUnit').value = known ? wUnit(item) : 'lb';
  document.getElementById('rcvPackSize').value = known && item.pack_size ? item.pack_size : '';
  document.getElementById('rcvAskQty').checked = known && !!item.ask_quantity;
  document.getElementById('rcvPackUnit').value = known && item.per_pack ? (item.pack_unit_id || '') : '';
  document.getElementById('rcvPerPack').value = known && item.per_pack ? item.per_pack : '';
  ['rcvTrack', 'rcvWeightUnit', 'rcvPackSize', 'rcvPackUnit', 'rcvPerPack'].forEach((id) => { document.getElementById(id).disabled = known; });
  const hint = document.getElementById('rcvTrackHint');
  hint.textContent = known ? 'To change how this item is tracked or packaged, use Edit on the Items tab.' : '';
  hint.style.display = known ? '' : 'none';
  document.getElementById('rcvQtyIn').dataset.pick = '';
  rcvSync();
}
function rcvTrackState() {
  const pkgSel = document.getElementById('rcvUnit');
  return {
    weight: document.getElementById('rcvTrack').value === 'weight',
    unit: document.getElementById('rcvWeightUnit').value || 'lb',
    pack: round2(Number(document.getElementById('rcvPackSize').value) || 0),
    pkgName: pkgSel.value ? pkgSel.options[pkgSel.selectedIndex].text : 'package',
    // counted items in packages (a box of 72): what one package holds
    perPack: Math.floor(Number(document.getElementById('rcvPerPack').value) || 0),
    cPkgName: rcvPackName(),
    eachName: pkgSel.value ? pkgSel.options[pkgSel.selectedIndex].text : 'each',
  };
}
function rcvPackName() {
  const sel = document.getElementById('rcvPackUnit');
  return sel.value ? sel.options[sel.selectedIndex].text : 'package';
}
// true when a counted item is received by the package (box) rather than each
function rcvCountPacks(s) { return !s.weight && s.perPack >= 2; }
// true when the quantity box is in packages (pails) rather than weight
function rcvByPackage() {
  const s = rcvTrackState();
  const packs = (s.weight && s.pack > 0) || rcvCountPacks(s);
  return packs && document.getElementById('rcvQtyIn').value === 'pkg';
}
function rcvSync() {
  const s = rcvTrackState();
  document.getElementById('rcvForm').classList.toggle('tracking-weight', s.weight);
  document.getElementById('rcvUnitLabel').textContent = s.weight ? 'Package (pail, bag, jug…)' : 'Unit';
  document.getElementById('rcvPackLabel').textContent =
    'Weight per ' + (s.pkgName === 'package' ? 'package' : s.pkgName) + ' (' + s.unit + ')';
  const qin = document.getElementById('rcvQtyIn');
  const pick = qin.dataset.pick || 'pkg';
  document.getElementById('rcvPerPackLabel').textContent =
    'How many ' + (s.eachName === 'each' ? '' : s.eachName + ' ') + 'in each ' + (s.cPkgName === 'package' ? 'package' : s.cPkgName);
  if (s.weight && s.pack > 0) {
    qin.innerHTML = `<option value="pkg">${escapeHtml(s.pkgName)}(s)</option><option value="wt">${escapeHtml(s.unit)}</option>`;
    qin.value = pick;
    qin.style.display = '';
  } else if (rcvCountPacks(s)) {
    qin.innerHTML = `<option value="pkg">${escapeHtml(s.cPkgName)}</option><option value="wt">${escapeHtml(s.eachName)}</option>`;
    qin.value = pick;
    qin.style.display = '';
  } else {
    qin.innerHTML = '';
    qin.style.display = 'none';
  }
  const byWeight = s.weight && !rcvByPackage();
  const qty = document.getElementById('rcvQty');
  qty.step = byWeight ? '0.01' : '1';
  qty.min = byWeight ? '0.01' : '1';
  document.getElementById('rcvQtyLabel').textContent =
    s.weight && !(s.pack > 0) ? 'Weight received (' + s.unit + ')' : 'Quantity received';
  document.getElementById('rcvThreshold').step = s.weight ? '0.01' : '1';
  document.getElementById('rcvThresholdLabel').textContent = 'Low-stock alert at' + (s.weight ? ' (' + s.unit + ')' : '');
  rcvCalc();
}
// What gets recorded: packages x weight per package, or the weight typed.
function rcvAmount() {
  const n = Number(document.getElementById('rcvQty').value) || 0;
  const s = rcvTrackState();
  if (!s.weight) return rcvByPackage() ? n * s.perPack : n;
  return round2(rcvByPackage() ? n * s.pack : n);
}
function rcvCalc() {
  const s = rcvTrackState();
  const n = Number(document.getElementById('rcvQty').value) || 0;
  document.getElementById('rcvQtyCalc').textContent = rcvByPackage() && n > 0
    ? '= ' + fmtNum(rcvAmount()) + ' ' + (s.weight ? s.unit : s.eachName) : '';
}
['rcvTrack', 'rcvWeightUnit', 'rcvPackSize', 'rcvUnit', 'rcvPackUnit'].forEach((id) => {
  document.getElementById(id).addEventListener('change', rcvSync);
});
document.getElementById('rcvPackSize').addEventListener('input', rcvSync);
document.getElementById('rcvPerPack').addEventListener('input', rcvSync);
document.getElementById('rcvQtyIn').addEventListener('change', (e) => { e.target.dataset.pick = e.target.value; rcvSync(); });
document.getElementById('rcvQty').addEventListener('input', rcvCalc);

document.getElementById('rcvBarcode').addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  const code = e.target.value.trim();
  if (!code) return;
  await doLookup(code);
});

async function doLookup(code) {
  const preview = document.getElementById('rcvPreview');
  const form = document.getElementById('rcvForm');
  document.getElementById('rcvLabelArea').innerHTML = '';
  preview.innerHTML = '<div class="preview">Looking up…</div>';
  pendingItem = null;

  let res;
  try {
    res = await api.get('/api/lookup/' + encodeURIComponent(code) + '?office_id=' + rcvOffice());
  } catch (err) {
    res = { found: 'error', error: err.message };
  }

  form.style.display = 'block';
  document.getElementById('rcvName').dataset.barcode = code;

  if (res.found === 'local') {
    // Known item: just adding quantity.
    pendingItem = res.item;
    const hint = packHint(res.item, res.item.quantity);
    preview.innerHTML = previewCard(res.item.image_url, res.item.name, res.item.brand,
      `Already in catalog · ${amtUnit(res.item, res.item.quantity)}${hint ? ' (' + hint + ')' : ''} on hand` +
      (multi ? ' at ' + ((officeById(rcvOffice()) || {}).name || '') : ''));
    fill('rcvName', res.item.name); fill('rcvBrand', res.item.brand || '');
    document.getElementById('rcvCategory').value = res.item.category_id || '';
    document.getElementById('rcvUnit').value = res.item.unit_id || '';
    document.getElementById('rcvLocation').value = res.item.location_id || '';
    fill('rcvThreshold', res.item.low_stock_threshold || 0);
    fill('rcvImage', res.item.image_url || '');
    rcvSetTracking(res.item);
  } else if (res.found === 'external') {
    rcvSetTracking(null);
    preview.innerHTML = previewCard(res.product.image_url, res.product.name, res.product.brand,
      `Found via ${res.product.source}`);
    fill('rcvName', res.product.name); fill('rcvBrand', res.product.brand || '');
    fill('rcvImage', res.product.image_url || '');
    fill('rcvThreshold', 0);
  } else {
    const why = res.found === 'error' ? 'Lookup failed. Enter details manually.' : 'No match found. Enter details manually.';
    preview.innerHTML = `<div class="preview"><div><div class="name">New product</div><div class="src">${why}</div></div></div>`;
    fill('rcvName', ''); fill('rcvBrand', ''); fill('rcvImage', '');
    fill('rcvThreshold', 0);
    rcvSetTracking(null);
  }
  // Weighed items without a package size are received by weight: no default.
  fill('rcvQty', rcvTrackState().weight && !rcvByPackage() ? '' : 1);
  rcvCalc();
  document.getElementById('rcvName').focus();
}

document.getElementById('rcvSave').addEventListener('click', async () => {
  const barcode = document.getElementById('rcvName').dataset.barcode;
  const s = rcvTrackState();
  const tracked = { track_by: s.weight ? 'weight' : 'count', weight_unit: s.unit, unit: s.pkgName };
  const qty = rcvAmount();
  if (!s.weight && document.getElementById('rcvPerPack').value !== '' && !pendingItem && !(s.perPack >= 2)) {
    return toast('How many in each package must be 2 or more (or leave it blank)', true);
  }
  if (s.weight ? !(qty > 0) : !(Number.isInteger(qty) && qty > 0)) {
    return toast(s.weight ? 'Enter how much was received' : 'Enter a whole number of 1 or more', true);
  }

  try {
    let itemId;
    if (pendingItem) {
      itemId = pendingItem.id;
      // keep threshold/category edits in sync
      await api.patch('/api/items/' + itemId, {
        low_stock_threshold: Number(val('rcvThreshold')) || 0,
        category_id: numOrNull('rcvCategory'),
        unit_id: numOrNull('rcvUnit'),
        location_id: numOrNull('rcvLocation'),
        image_url: val('rcvImage') || null,
        ask_quantity: !s.weight && document.getElementById('rcvAskQty').checked,
        office_id: rcvOffice(),
      });
    } else {
      if (!val('rcvName')) return toast('Name is required', true);
      const item = await api.post('/api/items', {
        barcode,
        name: val('rcvName'),
        brand: val('rcvBrand'),
        category_id: numOrNull('rcvCategory'),
        unit_id: numOrNull('rcvUnit'),
        location_id: numOrNull('rcvLocation'),
        image_url: val('rcvImage') || null,
        low_stock_threshold: Number(val('rcvThreshold')) || 0,
        quantity: 0,
        office_id: rcvOffice(),
        track_by: tracked.track_by,
        weight_unit: s.weight ? s.unit : null,
        pack_size: s.weight && s.pack > 0 ? s.pack : null,
        ask_quantity: !s.weight && document.getElementById('rcvAskQty').checked,
        per_pack: rcvCountPacks(s) ? s.perPack : null,
        pack_unit_id: rcvCountPacks(s) ? numOrNull('rcvPackUnit') : null,
      });
      itemId = item.id;
    }
    const r = await api.post('/api/transactions', { item_id: itemId, type: 'receive', quantity: qty, office_id: rcvOffice() });
    toast(`Added ${amt(tracked, qty)} · now ${amt(tracked, r.quantity)} on hand`);
    document.getElementById('rcvForm').style.display = 'none';
    document.getElementById('rcvPreview').innerHTML = '';
    // For a newly created item that has a barcode, offer a printable label
    // (especially useful for the auto-generated STK-##### codes).
    if (!pendingItem && barcode) {
      printLabel(barcode, val('rcvName'), 'rcvLabelArea', 'item');
    }
    const input = document.getElementById('rcvBarcode');
    input.value = ''; input.focus();
    pendingItem = null;
  } catch (err) {
    toast(err.message, true);
  }
});

// Switching the receiving office: refresh its rooms and re-check the barcode.
document.getElementById('rcvOffice').addEventListener('change', async () => {
  document.getElementById('rcvLocation').innerHTML = optionList(locationsFor(rcvOffice()));
  const code = document.getElementById('rcvBarcode').value.trim();
  if (code && document.getElementById('rcvForm').style.display !== 'none') await doLookup(code);
});

// Cancel the receive form without saving.
document.getElementById('rcvCancel').addEventListener('click', () => {
  document.getElementById('rcvForm').style.display = 'none';
  document.getElementById('rcvPreview').innerHTML = '';
  document.getElementById('rcvLabelArea').innerHTML = '';
  const input = document.getElementById('rcvBarcode');
  input.value = ''; input.focus();
  pendingItem = null;
});

// Generate an in-house barcode for stock that has none.
document.getElementById('rcvGenBarcode').addEventListener('click', async () => {
  try {
    const { barcode } = await api.get('/api/items/next-barcode');
    document.getElementById('rcvBarcode').value = barcode;
    await doLookup(barcode); // new code -> shows the manual entry form
    toast('Generated ' + barcode + '. Fill in the details.');
  } catch (e) { toast(e.message, true); }
});

function previewCard(img, name, brand, src) {
  return `<div class="preview">
    ${img ? `<img src="${escapeAttr(img)}" alt="">` : '<img alt="">'}
    <div><div class="name">${escapeHtml(name || 'Unnamed')}</div>
    <div class="src">${escapeHtml(brand || '')}${brand ? ' · ' : ''}${escapeHtml(src)}</div></div>
  </div>`;
}

// ---- ITEMS ----------------------------------------------------------------
let itemsById = {};

async function loadItems() {
  await ensureTaxonomy(); // so the Edit modal's category/unit/location dropdowns populate
  const includeInactive = document.getElementById('showInactive') && document.getElementById('showInactive').checked;
  const qs = [];
  if (includeInactive) qs.push('include_inactive=1');
  if (multi) qs.push('office_id=' + encodeURIComponent(officeView));
  const items = await api.get('/api/items' + (qs.length ? '?' + qs.join('&') : ''));
  document.querySelector('#items .page-sub').textContent = multi
    ? 'Everything in the catalog and how much is on hand: ' + officeLabel() + '.'
    : 'Everything in the catalog and how much is on hand.';
  itemsById = {};
  items.forEach((i) => { itemsById[i.id] = i; });
  itemsList = items;
  renderItems();
}

// Search box: matches name, brand, barcode, category and room (all words).
function itemMatches(i, words) {
  const hay = [i.name, i.brand, i.barcode, i.category, i.location, i.notes].filter(Boolean).join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}
function renderItems() {
  const items = itemsList;
  const q = document.getElementById('itemSearch').value.trim().toLowerCase();
  const words = q ? q.split(/\s+/) : [];
  const shown = words.length ? items.filter((i) => itemMatches(i, words)) : items;
  if (items.length && !shown.length) {
    document.getElementById('itemsTable').innerHTML =
      `<div class="empty">No items match "${escapeHtml(q)}".</div>`;
    return;
  }
  document.getElementById('itemsTable').innerHTML = (words.length
    ? `<p class="muted-note" style="margin:0 0 8px;">${shown.length} of ${items.length} items match.</p>` : '') + (shown.length
    ? table(['', 'Item', 'Category', 'Location', 'On hand', 'Threshold', 'Barcode', ''],
        shown.map((i) => `<tr class="${i.low ? 'is-low' : ''}" style="${i.active ? '' : 'opacity:.55;'}">
          <td>${i.image_url ? `<img class="thumb-sm" src="${escapeAttr(i.image_url)}">` : '<span class="thumb-sm"></span>'}</td>
          <td>${escapeHtml(i.name)}${i.low ? ' <span class="pill low">LOW</span>' : ''}${i.active ? '' : ' <span class="pill adjustment">inactive</span>'}${i.ask_quantity && !isWeighed(i) ? '<span class="ask-tag" title="The kiosk asks how many after the scan">asks qty</span>' : ''}<br><small class="src" style="color:var(--muted)">${escapeHtml(i.brand || '')}</small></td>
          <td>${escapeHtml(i.category || '')}</td>
          <td>${viewingAll() ? '<span style="color:var(--muted)">-</span>' : escapeHtml(i.location || '')}</td>
          <td class="num">${escapeHtml(amtUnit(i, i.quantity))}${packHint(i, i.quantity) ? `<span class="stock-break">${escapeHtml(packHint(i, i.quantity))}</span>` : ''}${viewingAll() ? stockBreak(i.stock, i) : ''}</td>
          <td class="num">${viewingAll() ? '-' : (i.low_stock_threshold ? amt(i, i.low_stock_threshold) : '-')}</td>
          <td class="sku">${escapeHtml(i.barcode || '-')}</td>
          <td><div class="item-actions">
            <button class="btn btn-sm" onclick="editItem(${i.id})">Edit</button>
            <button class="btn btn-sm" onclick="adjustItem(${i.id})">Adjust</button>
            ${multi ? `<button class="btn btn-sm" onclick="transferItem(${i.id})">Transfer</button>` : ''}
            ${i.barcode ? `<button class="btn btn-sm" onclick="labelItem(${i.id})">Label</button>` : ''}
            <button class="btn btn-sm" onclick="toggleItemActive(${i.id})">${i.active ? 'Deactivate' : 'Reactivate'}</button>
          </div></td>
        </tr>`))
    : '<div class="empty">No items yet. Head to <b>Receive Stock</b> to add your first product.</div>');
}

let itemsList = [];
document.getElementById('showInactive').addEventListener('change', loadItems);
document.getElementById('itemSearch').addEventListener('input', renderItems);
document.getElementById('itemSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.target.value = ''; renderItems(); }
});
document.getElementById('itemsExport').addEventListener('click', () => { window.location = '/api/items.csv' + officeQS(); });

function stockBreak(stock, item) {
  if (!stock || !stock.length) return '';
  return stock.map((s) => `<span class="stock-break${s.low ? ' low' : ''}">${escapeHtml(s.office)}: ${escapeHtml(amt(item, s.quantity))}${s.low ? ' · LOW' : ''}</span>`).join('');
}

// Per-office stock for one item, keyed by office id.
async function itemStock(id) {
  const rows = await api.get('/api/items/' + id + '/stock');
  const map = {};
  rows.forEach((r) => { map[r.office_id] = r; });
  return map;
}

async function editItem(id) {
  const i = itemsById[id];
  let stock = null;
  let edOffice = workOffice();
  if (multi) { try { stock = await itemStock(id); } catch (e) { return toast(e.message, true); } }
  const cur = stock && stock[edOffice] ? stock[edOffice] : { low_stock_threshold: i.low_stock_threshold, location_id: i.location_id };
  openModal(`
    <h3>Edit item</h3>
    ${multi ? `<div class="field"><label>Office (for low-stock alert and room)</label><select id="edOffice">${officeOptions(edOffice)}</select></div>` : ''}
    <div class="row"><div class="field"><label>Name</label><input id="edName" value="${escapeAttr(i.name)}"></div>
      <div class="field"><label>Brand</label><input id="edBrand" value="${escapeAttr(i.brand || '')}"></div></div>
    <div class="row"><div class="field"><label>Category</label><select id="edCategory">${optionList(categories, i.category_id)}</select></div>
      <div class="field"><label id="edUnitLabel">Unit</label><select id="edUnit">${optionList(units, i.unit_id)}</select></div>
      <div class="field"><label>Room</label><select id="edLocation">${optionList(locationsFor(edOffice), cur.location_id)}</select></div></div>
    <div id="edTrackWrap">
      <div class="row"><div class="field"><label>Track by</label><select id="edTrack">
          <option value="count"${isWeighed(i) ? '' : ' selected'}>Count</option>
          <option value="weight"${isWeighed(i) ? ' selected' : ''}>Weight</option></select></div>
        <div class="field weigh-only"><label>Weight unit</label><select id="edWeightUnit">${weightUnitOptions(wUnit(i))}</select></div>
        <div class="field mono weigh-only"><label id="edPackLabel">Weight per package</label><input id="edPackSize" type="number" min="0" step="0.01" value="${i.pack_size || ''}" placeholder="e.g. 16"></div></div>
      <div class="row count-only"><div class="field"><label>Comes in a (optional)</label><select id="edPackUnit">${optionList(units, i.per_pack ? i.pack_unit_id : '')}</select></div>
        <div class="field mono"><label id="edPerPackLabel">How many in each</label><input id="edPerPack" type="number" min="2" step="1" value="${i.per_pack || ''}" placeholder="e.g. 72"></div></div>
      <label class="check-row count-only" style="margin:0 0 12px;"><input type="checkbox" id="edAskQty"${i.ask_quantity ? ' checked' : ''}> <span>Ask how many at the kiosk <small>(techs scan once and type the number instead of scanning each one)</small></span></label>
      <div class="convert-box" id="edConvert" style="display:none;">
        <label class="check-row"><input type="checkbox" id="edConvertChk" checked> <span id="edConvertText"></span></label>
      </div>
      <p class="field-hint" id="edUnitNote" style="display:none;"></p>
    </div>
    <div class="row"><div class="field mono"><label>Barcode</label><input id="edBarcode" value="${escapeAttr(i.barcode || '')}"></div>
      <div class="field mono"><label id="edThresholdLabel">Low-stock alert at</label><input id="edThreshold" type="number" min="0" value="${cur.low_stock_threshold || 0}"></div></div>
    <div class="field"><label>Image URL</label><input id="edImage" value="${escapeAttr(i.image_url || '')}"></div>
    <div class="field"><label>Notes</label><input id="edNotes" value="${escapeAttr(i.notes || '')}"></div>
    <p style="color:var(--muted);font-size:12px;margin:0;">To change the on-hand quantity, use <b>Adjust</b> instead. It keeps an audit record.</p>
    <div class="modal-actions"><button class="btn btn-primary" onclick="saveEdit(${id})">Save changes</button><button class="btn btn-ghost" onclick="closeModal()">Cancel</button></div>
  `);
  let origThreshold = cur.low_stock_threshold || 0;
  if (multi) {
    document.getElementById('edOffice').addEventListener('change', (e) => {
      const o = e.target.value;
      const s = stock[o] || { low_stock_threshold: i.low_stock_threshold, location_id: null };
      origThreshold = s.low_stock_threshold || 0;
      document.getElementById('edThreshold').value = origThreshold;
      document.getElementById('edLocation').innerHTML = optionList(locationsFor(o), s.location_id);
      edSync();
    });
  }
  // Count/weight switching, with optional conversion of the stock on hand.
  let prevUnit = wUnit(i);
  const edSync = () => {
    const weight = document.getElementById('edTrack').value === 'weight';
    const unit = document.getElementById('edWeightUnit').value;
    const pack = round2(Number(document.getElementById('edPackSize').value) || 0);
    const pkgSel = document.getElementById('edUnit');
    const pkg = pkgSel.value ? pkgSel.options[pkgSel.selectedIndex].text : 'package';
    document.getElementById('edTrackWrap').classList.toggle('tracking-weight', weight);
    document.getElementById('edUnitLabel').textContent = weight ? 'Package (pail, bag, jug…)' : 'Unit';
    const pu = document.getElementById('edPackUnit');
    document.getElementById('edPerPackLabel').textContent = 'How many ' + (pkg === 'package' || pkg === 'each' ? '' : pkg + ' ') +
      'in each ' + (pu.value ? pu.options[pu.selectedIndex].text : 'package');
    document.getElementById('edPackLabel').textContent = 'Weight per ' + pkg + ' (' + unit + ')';
    document.getElementById('edThresholdLabel').textContent = 'Low-stock alert at' + (weight ? ' (' + unit + ')' : '');
    document.getElementById('edThreshold').step = weight ? '0.01' : '1';
    const switching = weight !== isWeighed(i);
    const box = document.getElementById('edConvert');
    const chk = document.getElementById('edConvertChk');
    box.style.display = switching ? '' : 'none';
    let threshold = origThreshold;
    if (switching) {
      if (chk.disabled && pack > 0) chk.checked = true; // a package weight was just entered
      chk.disabled = !(pack > 0);
      if (!(pack > 0)) chk.checked = false;
      let text;
      if (!(pack > 0)) {
        text = weight
          ? 'Enter the weight per ' + pkg + ' to convert the stock on hand. Or leave it, then weigh what you have and use Adjust.'
          : 'Enter the weight per ' + pkg + ' to convert the stock on hand back to a count.';
      } else if (weight) {
        text = multi
          ? `Convert the stock on hand at every office from ${pkg} to ${unit} (1 ${pkg} = ${fmtNum(pack)} ${unit}).`
          : `Convert the stock on hand: ${fmtNum(i.quantity)} ${pkg} becomes ${fmtNum(i.quantity * pack)} ${unit}.`;
        if (chk.checked) threshold = round2(origThreshold * pack);
      } else {
        text = multi
          ? `Convert the stock on hand at every office from ${wUnit(i)} to ${pkg} (rounded to whole ${pkg}).`
          : `Convert the stock on hand: ${fmtNum(i.quantity)} ${wUnit(i)} becomes ${Math.round(i.quantity / pack)} ${pkg} (rounded).`;
        if (chk.checked) threshold = Math.round(origThreshold / pack);
      }
      document.getElementById('edConvertText').textContent = text + (pack > 0 ? ' Low-stock alerts convert too.' : '');
    } else if (weight && isWeighed(i) && unit !== wUnit(i)) {
      threshold = round2(origThreshold * GRAMS[wUnit(i)] / GRAMS[unit]);
    }
    const note = document.getElementById('edUnitNote');
    const unitChange = !switching && weight && isWeighed(i) && unit !== wUnit(i);
    note.style.display = unitChange ? '' : 'none';
    if (unitChange) {
      note.textContent = `Changing the unit converts the stock on hand: ${fmtNum(i.quantity)} ${wUnit(i)} = ${fmtNum(i.quantity * GRAMS[wUnit(i)] / GRAMS[unit])} ${unit}.`;
    }
    document.getElementById('edThreshold').value = threshold;
  };
  document.getElementById('edWeightUnit').addEventListener('change', (e) => {
    // keep the package weight the same physical amount in the new unit
    const p = document.getElementById('edPackSize');
    if (Number(p.value) > 0) p.value = round2(Number(p.value) * GRAMS[prevUnit] / GRAMS[e.target.value]);
    prevUnit = e.target.value;
    edSync();
  });
  ['edTrack', 'edUnit', 'edConvertChk', 'edPackUnit'].forEach((id) => document.getElementById(id).addEventListener('change', edSync));
  document.getElementById('edPackSize').addEventListener('input', edSync);
  edSync();
}
async function saveEdit(id) {
  const i = itemsById[id];
  const weight = document.getElementById('edTrack').value === 'weight';
  const pack = Number(document.getElementById('edPackSize').value);
  const switching = weight !== isWeighed(i);
  const convert = switching && document.getElementById('edConvertChk').checked;
  if (document.getElementById('edPackSize').value !== '' && !(pack > 0)) return toast('Weight per package must be more than 0', true);
  const perRaw = document.getElementById('edPerPack').value.trim();
  const perPack = Number(perRaw);
  if (!weight && perRaw !== '' && perPack !== 1 && !(Number.isInteger(perPack) && perPack >= 2)) {
    return toast('How many in each package must be a whole number, 2 or more (or leave it blank)', true);
  }
  try {
    await api.patch('/api/items/' + id, {
      track_by: weight ? 'weight' : 'count',
      weight_unit: document.getElementById('edWeightUnit').value,
      pack_size: pack > 0 ? pack : null,
      convert_stock: convert,
      ask_quantity: !weight && document.getElementById('edAskQty').checked,
      ...(weight ? {} : {
        per_pack: perRaw === '' ? null : perPack,
        pack_unit_id: perRaw === '' || perPack === 1 ? null : numOrNull('edPackUnit'),
      }),
      office_id: multi ? Number(document.getElementById('edOffice').value) : undefined,
      name: document.getElementById('edName').value.trim(),
      brand: document.getElementById('edBrand').value.trim() || null,
      category_id: numOrNull('edCategory'),
      unit_id: numOrNull('edUnit'),
      location_id: numOrNull('edLocation'),
      barcode: document.getElementById('edBarcode').value.trim() || null,
      low_stock_threshold: Number(document.getElementById('edThreshold').value) || 0,
      image_url: document.getElementById('edImage').value.trim() || null,
      notes: document.getElementById('edNotes').value.trim() || null,
    });
    closeModal(); await loadItems(); toast('Item updated');
  } catch (e) { toast(e.message, true); }
}

async function adjustItem(id) {
  const i = itemsById[id];
  let stock = null;
  const o = workOffice();
  if (multi) { try { stock = await itemStock(id); } catch (e) { return toast(e.message, true); } }
  const qty = stock ? (stock[o] ? stock[o].quantity : 0) : i.quantity;
  openModal(`
    <h3>Adjust stock: ${escapeHtml(i.name)}</h3>
    ${multi ? `<div class="field" style="max-width:320px;"><label>Office</label><select id="adjOffice">${officeOptions(o)}</select></div>` : ''}
    <p style="color:var(--muted);font-size:13px;margin-top:-8px;">Current on hand: <b id="adjCur">${escapeHtml(amtUnit(i, qty))}</b>. Enter the corrected ${isWeighed(i) ? 'weight' : 'count'} and (optionally) why.</p>
    <div class="field mono" style="max-width:220px;"><label>${isWeighed(i) ? 'New on-hand weight (' + escapeHtml(wUnit(i)) + ')' : 'New on-hand count'}</label><input id="adjCount" type="number" min="0" step="${isWeighed(i) ? '0.01' : '1'}" value="${qty}"></div>
    <div class="field"><label>Reason (optional)</label><input id="adjNote" placeholder="e.g. physical recount, breakage"></div>
    <div class="modal-actions"><button class="btn btn-primary" onclick="saveAdjust(${id})">Save adjustment</button><button class="btn btn-ghost" onclick="closeModal()">Cancel</button></div>
  `);
  if (multi) {
    document.getElementById('adjOffice').addEventListener('change', (e) => {
      const q = stock[e.target.value] ? stock[e.target.value].quantity : 0;
      document.getElementById('adjCur').textContent = amtUnit(i, q);
      document.getElementById('adjCount').value = q;
    });
  }
}
async function saveAdjust(id) {
  const i = itemsById[id];
  const count = readAmount(i, document.getElementById('adjCount').value, true);
  if (count == null) return toast(amountError(i, true), true);
  try {
    const r = await api.post('/api/items/' + id + '/adjust', {
      count, note: document.getElementById('adjNote').value.trim(),
      office_id: multi ? Number(document.getElementById('adjOffice').value) : undefined,
    });
    closeModal(); await loadItems(); toast(`Adjusted to ${amt(i, r.quantity)} (was ${amt(i, r.was)})`);
  } catch (e) { toast(e.message, true); }
}

async function toggleItemActive(id) {
  const i = itemsById[id];
  const makeInactive = !!i.active;
  if (makeInactive && !confirm(`Deactivate "${i.name}"? It'll be hidden from the kiosk and item list, but its history is kept and you can reactivate it later.`)) return;
  try {
    await api.patch('/api/items/' + id, { active: makeInactive ? 0 : 1 });
    await loadItems();
    toast(makeInactive ? 'Item deactivated' : 'Item reactivated');
  } catch (e) { toast(e.message, true); }
}

// Move stock between offices.
async function transferItem(id) {
  const i = itemsById[id];
  let stock;
  try { stock = await itemStock(id); } catch (e) { return toast(e.message, true); }
  const act = allActiveOffices();
  if (act.length < 2) return toast('Add a second office in Settings first', true);
  const from = workOffice();
  const to = (act.find((o) => o.id !== from) || {}).id;
  const qtyAt = (o) => (stock[o] ? stock[o].quantity : 0);
  openModal(`
    <h3>Transfer: ${escapeHtml(i.name)}</h3>
    <div class="row">
      <div class="field"><label>From</label><select id="trFrom">${officeOptions(from)}</select><small id="trFromQty" style="color:var(--muted)"></small></div>
      <div class="field"><label>To</label><select id="trTo">${officeOptions(to, false, act)}</select><small id="trToQty" style="color:var(--muted)"></small></div>
    </div>
    <div class="row">
      <div class="field mono" style="max-width:180px;"><label>${isWeighed(i) ? 'Weight (' + escapeHtml(wUnit(i)) + ')' : 'Quantity'}</label><input id="trQty" type="number" min="${isWeighed(i) ? '0.01' : '1'}" step="${isWeighed(i) ? '0.01' : '1'}" value="${isWeighed(i) ? '' : 1}"></div>
      <div class="field"><label>Note (optional)</label><input id="trNote" placeholder="e.g. restock for weekend jobs"></div>
    </div>
    <div class="modal-actions"><button class="btn btn-primary" onclick="saveTransfer(${id})">Transfer stock</button><button class="btn btn-ghost" onclick="closeModal()">Cancel</button></div>
  `);
  const show = () => {
    document.getElementById('trFromQty').textContent = amt(i, qtyAt(document.getElementById('trFrom').value)) + ' on hand';
    document.getElementById('trToQty').textContent = amt(i, qtyAt(document.getElementById('trTo').value)) + ' on hand';
  };
  document.getElementById('trFrom').addEventListener('change', show);
  document.getElementById('trTo').addEventListener('change', show);
  show();
}
async function saveTransfer(id) {
  const i = itemsById[id];
  const quantity = readAmount(i, document.getElementById('trQty').value, false);
  if (quantity == null) return toast(amountError(i, false), true);
  try {
    await api.post('/api/items/' + id + '/transfer', {
      from_office_id: Number(document.getElementById('trFrom').value),
      to_office_id: Number(document.getElementById('trTo').value),
      quantity, note: document.getElementById('trNote').value.trim(),
    });
    closeModal(); await loadItems(); toast('Moved ' + amt(i, quantity));
  } catch (e) { toast(e.message, true); }
}

function labelItem(id) {
  const i = itemsById[id];
  printLabel(i.barcode, i.name, 'itemLabelArea');
}

// ---- modal helpers --------------------------------------------------------
function openModal(html) {
  document.getElementById('modalBox').innerHTML = html;
  document.getElementById('modalBackdrop').classList.add('show');
}
function closeModal() {
  document.getElementById('modalBackdrop').classList.remove('show');
  document.getElementById('modalBox').innerHTML = '';
}
document.getElementById('modalBackdrop').addEventListener('click', (e) => {
  if (e.target.id === 'modalBackdrop') closeModal();
});

// ---- printable barcode labels (items and badges) -------------------------
// All printing goes through Print (public/js/print.js), which prints from an
// isolated hidden frame, so only the label/sheet prints, never this page.

// Show an on-screen preview card with a Print button.
//   kind 'item'  -> follows the Label printing settings (size, name on/off)
//   kind 'badge' -> always includes the tech's name
function printLabel(code, title, areaId, kind) {
  const area = document.getElementById(areaId);
  let svg;
  try {
    svg = Code39.toSVG(code, { height: 70, narrow: 2.4, fontSize: 16 });
  } catch (e) {
    svg = '<p>Cannot render a barcode for this code.</p>';
  }
  area.innerHTML = `<div class="card badge-print">
    <div class="name">${escapeHtml(title)}</div>
    ${svg}
    <div class="no-print" style="margin-top:14px;">
      <button class="btn btn-sm print-label-btn" data-kind="${kind || 'item'}" data-code="${escapeAttr(code)}" data-title="${escapeAttr(title)}">Print this label</button>
    </div>
  </div>`;
  area.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function doPrintLabel(code, title, kind) {
  if (kind === 'badge') {
    Print.labels([{ code, name: title }], { size: labelPrefs.size, showName: true, title });
  } else {
    Print.labels([{ code, name: title }], { size: labelPrefs.size, showName: labelPrefs.showName, title });
  }
}

// Delegated handler so any Print button prints its own label in isolation.
document.addEventListener('click', (e) => {
  const b = e.target.closest('.print-label-btn');
  if (b) doPrintLabel(b.dataset.code, b.dataset.title, b.dataset.kind);
});

// Shared header for printed reports (company, office, date).
function printHeader(title, sub) {
  const o = multi && !viewingAll() ? officeById(officeView) : (!multi ? mainOffice : null);
  const addr = o ? [o.address_line1, o.address_line2, [o.city, o.state].filter(Boolean).join(', ') + (o.zip ? ' ' + o.zip : '')]
    .filter((x) => x && x.trim()).join(' · ') : '';
  const contact = o ? [o.phone, o.email].filter(Boolean).join(' · ') : '';
  const printed = new Date().toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return `<div class="ph">
    <div><div class="co">${escapeHtml(companyName || (o && o.name) || 'Allokis')}</div>
      ${multi ? `<div class="of">${escapeHtml(viewingAll() ? 'All offices' : o.name)}</div>` : ''}
      ${addr ? `<div class="ad">${escapeHtml(addr)}</div>` : ''}
      ${contact ? `<div class="ad">${escapeHtml(contact)}</div>` : ''}</div>
    <div style="text-align:right;"><div class="tt">${escapeHtml(title)}</div><div class="ad">${escapeHtml(sub || '')}</div><div class="ad">Printed ${escapeHtml(printed)}</div></div>
  </div>`;
}
const REPORT_CSS = `
  @page { size: letter; margin: 0.5in; }
  .ph { display: flex; justify-content: space-between; gap: 20px; border-bottom: 2px solid #000; padding-bottom: 8px; margin-bottom: 12px; }
  .co { font-size: 15pt; font-weight: 800; }
  .of { font-size: 11pt; font-weight: 700; }
  .tt { font-size: 14pt; font-weight: 800; }
  .ad { font-size: 9pt; color: #333; }
  h2 { font-size: 12pt; margin: 16px 0 6px; }
  table { width: 100%; border-collapse: collapse; font-size: 9.5pt; }
  th, td { text-align: left; padding: 5px 6px; border-bottom: 1px solid #bbb; vertical-align: top; }
  th { font-size: 8pt; text-transform: uppercase; letter-spacing: .04em; border-bottom: 1.5px solid #000; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  td.box { width: 0.7in; border-bottom: 1px solid #000; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  thead { display: table-header-group; }
  small { color: #444; }
  .foot { margin-top: 10px; font-size: 8.5pt; color: #444; }
`;

// ---- LOW STOCK: printable reorder list ------------------------------------
function printLowStock() {
  if (!lastLow.length) return toast('Nothing is low right now', true);
  const groups = {};
  lastLow.forEach((r) => { (groups[r.office] = groups[r.office] || []).push(r); });
  const showGroups = viewingAll() && Object.keys(groups).length > 0;
  const tableFor = (rows) => `<table><thead><tr>
      <th>Item</th><th>Barcode</th><th>Room</th><th class="num">On hand</th><th class="num">Alert at</th><th class="num">Order qty</th><th>Ordered ✓</th>
    </tr></thead><tbody>${rows.map((r) => `<tr>
      <td><b>${escapeHtml(r.name)}</b>${r.brand ? `<br><small>${escapeHtml(r.brand)}</small>` : ''}</td>
      <td class="mono">${escapeHtml(r.barcode || '')}</td>
      <td>${escapeHtml(r.location || '')}</td>
      <td class="num">${escapeHtml(amtUnit(r, r.quantity))}${packHint(r, r.quantity) ? `<br><small>${escapeHtml(packHint(r, r.quantity))}</small>` : ''}</td>
      <td class="num">${escapeHtml(amt(r, r.low_stock_threshold))}</td>
      <td class="box"></td><td class="box"></td>
    </tr>`).join('')}</tbody></table>`;
  const body = printHeader('Reorder list', lastLow.length + ' item' + (lastLow.length > 1 ? 's' : '') + ' at or below alert level') +
    (showGroups
      ? Object.entries(groups).map(([office, rows]) => `<h2>${escapeHtml(office)}</h2>` + tableFor(rows)).join('')
      : tableFor(lastLow)) +
    '<div class="foot">Ordered by: ____________________ &nbsp; Date: ____________ &nbsp; Supplier / PO #: ____________________</div>';
  Print.html(body, { title: 'Reorder list', css: REPORT_CSS });
}
document.getElementById('printLow').addEventListener('click', printLowStock);

// ---- TEAM + BADGE PRINTING -----------------------------------------------
// Techs use the kiosk only. Office managers and admins also sign in to the
// console with a password an admin sets (they can change it themselves).
let techUsers = [];
function isConsoleRole(r) { return r === 'admin' || r === 'manager'; }
async function loadTechs() {
  const users = await api.get('/api/users');
  techUsers = users;
  if (multi) document.getElementById('techOffice').innerHTML = officeOptions(workOffice());
  syncRoleForm();
  const showInactive = document.getElementById('showInactiveUsers').checked;
  let shown = multi && !viewingAll() ? users.filter((u) => String(u.office_id) === String(officeView)) : users;
  const hidden = shown.filter((u) => !u.active).length;
  if (!showInactive) shown = shown.filter((u) => u.active);
  document.getElementById('techsTable').innerHTML = (shown.length ? table(
    ['Name', 'Role'].concat(multi ? ['Home office'] : [], ['Badge', '']),
    shown.map((u) => {
      const canEdit = !isMgr() || u.role === 'tech';
      const noPw = isConsoleRole(u.role) && !u.has_password;
      return `<tr style="${u.active ? '' : 'opacity:.55;'}">
      <td>${escapeHtml(u.name)}${u.id === me.id ? ' <small style="color:var(--muted)">(you)</small>' : ''}${u.active ? '' : ' <span class="pill adjustment">inactive</span>'}</td>
      <td><span class="pill role-${u.role}">${ROLE_LABEL[u.role] || u.role}</span>${noPw ? '<br><small class="warn-text">No password yet, can\'t sign in</small>' : ''}</td>
      ${multi ? `<td>${canEdit ? `<select class="tech-office" data-id="${u.id}" style="padding:6px 8px;border:1px solid var(--line);border-radius:8px;">${officeOptions(u.office_id)}</select>` : escapeHtml(u.office || '')}</td>` : ''}
      <td class="badge-code">${escapeHtml(u.badge_barcode || '-')}</td>
      <td><div class="item-actions">
        <button class="btn btn-sm" data-badge="${u.id}">Print badge</button>
        ${canEdit ? `<button class="btn btn-sm" data-edit-user="${u.id}">Edit</button>` : ''}
        ${!isMgr() && isConsoleRole(u.role) && u.id !== me.id ? `<button class="btn btn-sm" data-pw-user="${u.id}">${u.has_password ? 'Reset password' : 'Set password'}</button>` : ''}
      </div></td>
    </tr>`;
    })
  ) : '<div class="empty">No one at this office yet.</div>') +
    (!showInactive && hidden ? `<p class="muted-note" style="margin:10px 0 0;">${hidden} inactive ${hidden > 1 ? 'people' : 'person'} hidden.</p>` : '');
}
document.getElementById('showInactiveUsers').addEventListener('change', loadTechs);
document.getElementById('techsTable').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-badge]');
  if (b) {
    const u = techUsers.find((x) => String(x.id) === b.dataset.badge);
    if (u) printBadge(u.badge_barcode, u.name);
    return;
  }
  const ed = e.target.closest('button[data-edit-user]');
  if (ed) return editUser(Number(ed.dataset.editUser));
  const pw = e.target.closest('button[data-pw-user]');
  if (pw) return setUserPassword(Number(pw.dataset.pwUser));
});
document.getElementById('techsTable').addEventListener('change', async (e) => {
  const sel = e.target.closest('select.tech-office');
  if (!sel) return;
  try {
    await api.patch('/api/users/' + sel.dataset.id, { office_id: Number(sel.value) });
    toast('Home office updated');
    if (!viewingAll()) loadTechs();
  } catch (err) { toast(err.message, true); loadTechs(); }
});

const ROLE_HINT = {
  tech: 'Techs scan their badge at the kiosk. They have no console login.',
  manager: 'Office managers sign in to the console and can receive, adjust, count and report for their home office, and add techs there. They can\'t change company settings.',
  admin: 'Admins can do everything, including settings, offices and console logins.',
};
function syncRoleForm() {
  const sel = document.getElementById('techRole');
  if (isMgr()) [...sel.options].forEach((o) => { if (o.value !== 'tech') o.remove(); });
  const r = sel.value;
  document.getElementById('techPwRow').style.display = isConsoleRole(r) ? '' : 'none';
  document.getElementById('techRoleHint').textContent = ROLE_HINT[r] || '';
  document.getElementById('techAdd').innerHTML = r === 'tech' ? 'Add tech &amp; make badge' : 'Add ' + escapeHtml(ROLE_LABEL[r].toLowerCase()) + ' &amp; make badge';
}
document.getElementById('techRole').addEventListener('change', syncRoleForm);

document.getElementById('techAdd').addEventListener('click', async () => {
  const name = val('techNameInput');
  if (!name) return toast('Enter a name', true);
  const role = val('techRole');
  const password = document.getElementById('techPassword').value;
  if (isConsoleRole(role) && password.length < 8) return toast('Set a console password of at least 8 characters', true);
  try {
    const u = await api.post('/api/users', {
      name, role, password: isConsoleRole(role) ? password : undefined,
      office_id: multi ? Number(val('techOffice')) : undefined,
    });
    document.getElementById('techNameInput').value = '';
    document.getElementById('techPassword').value = '';
    await loadTechs();
    printBadge(u.badge_barcode, u.name);
    toast('Added ' + u.name + (isConsoleRole(role) ? '. They can sign in now.' : ''));
  } catch (err) { toast(err.message, true); }
});

function editUser(id) {
  const u = techUsers.find((x) => x.id === id);
  if (!u) return;
  const self = u.id === me.id;
  const roleOpts = (isMgr() ? ['tech'] : ['tech', 'manager', 'admin'])
    .map((r) => `<option value="${r}"${r === u.role ? ' selected' : ''}>${ROLE_LABEL[r]}</option>`).join('');
  openModal(`
    <h3>Edit ${escapeHtml(u.name)}</h3>
    <div class="field"><label for="euName">Name</label><input id="euName" value="${escapeAttr(u.name)}"></div>
    <div class="row">
      <div class="field"><label for="euRole">Role</label><select id="euRole"${self ? ' disabled' : ''}>${roleOpts}</select></div>
      ${multi ? `<div class="field"><label for="euOffice">Home office</label><select id="euOffice">${officeOptions(u.office_id)}</select></div>` : ''}
    </div>
    <div class="field" id="euPwField" style="display:none;"><label for="euPw">Console password</label><input id="euPw" type="password" autocomplete="new-password" placeholder="At least 8 characters"></div>
    <p class="field-hint" id="euHint"></p>
    <div class="field mono"><label for="euBadge">Badge code</label><input id="euBadge" value="${escapeAttr(u.badge_barcode || '')}"></div>
    <p class="field-hint">Changing the badge code means printing a new badge; the old one stops working.</p>
    ${self ? '<p class="field-hint">You can\'t change your own role or deactivate yourself.</p>' : `<label class="check-row"><input type="checkbox" id="euActive"${u.active ? ' checked' : ''}> <span>Active <small>(inactive people can't scan in or sign in; their history is kept)</small></span></label>`}
    <div class="modal-actions"><button class="btn btn-primary" id="euSave">Save</button><button class="btn btn-ghost" onclick="closeModal()">Cancel</button></div>
  `);
  const sync = () => {
    const r = document.getElementById('euRole').value;
    const needPw = isConsoleRole(r) && !u.has_password && !isMgr();
    document.getElementById('euPwField').style.display = needPw ? '' : 'none';
    let hint = ROLE_HINT[r] || '';
    if (r === 'tech' && isConsoleRole(u.role)) hint = 'Making them a tech removes their console sign-in and password.';
    document.getElementById('euHint').textContent = hint;
  };
  document.getElementById('euRole').addEventListener('change', sync);
  sync();
  document.getElementById('euSave').addEventListener('click', async () => {
    const role = document.getElementById('euRole').value;
    const body = { name: document.getElementById('euName').value.trim(), badge_barcode: document.getElementById('euBadge').value.trim() };
    if (!body.name) return toast('Name is required', true);
    if (!body.badge_barcode) return toast('Badge code is required', true);
    if (!self && role !== u.role) body.role = role;
    if (multi) body.office_id = Number(document.getElementById('euOffice').value);
    const act = document.getElementById('euActive');
    if (act) body.active = act.checked ? 1 : 0;
    const pwBox = document.getElementById('euPw');
    const needPw = document.getElementById('euPwField').style.display !== 'none';
    if (needPw && pwBox.value.length < 8) return toast('Set a console password of at least 8 characters', true);
    try {
      await api.patch('/api/users/' + id, body);
      if (needPw) await api.post('/api/users/' + id + '/password', { password: pwBox.value });
      closeModal();
      await loadTechs();
      toast('Saved');
    } catch (err) { toast(err.message, true); }
  });
}

function setUserPassword(id) {
  const u = techUsers.find((x) => x.id === id);
  if (!u) return;
  openModal(`
    <h3>${u.has_password ? 'Reset' : 'Set'} password: ${escapeHtml(u.name)}</h3>
    <p class="muted-note" style="margin-top:-8px;">They sign in with the name <b>${escapeHtml(u.name)}</b> and this password. ${u.has_password ? 'Anywhere they are signed in now gets signed out.' : ''}</p>
    <div class="field"><label for="spw">New password</label><input id="spw" type="password" autocomplete="new-password" placeholder="At least 8 characters"></div>
    <div class="modal-actions"><button class="btn btn-primary" id="spwSave">Save password</button><button class="btn btn-ghost" onclick="closeModal()">Cancel</button></div>
  `);
  setTimeout(() => document.getElementById('spw').focus(), 0);
  document.getElementById('spwSave').addEventListener('click', async () => {
    const pw = document.getElementById('spw').value;
    if (pw.length < 8) return toast('Passwords must be at least 8 characters', true);
    try {
      await api.post('/api/users/' + id + '/password', { password: pw });
      closeModal(); await loadTechs(); toast('Password saved for ' + u.name);
    } catch (err) { toast(err.message, true); }
  });
}

function printBadge(code, name) {
  printLabel(code, name, 'badgeArea', 'badge');
}

// Print every tech's badge, 10 per 8.5x11 sheet (2 columns x 5 rows).
async function printAllBadges() {
  let users;
  try { users = await api.get('/api/users'); } catch (e) { return toast(e.message, true); }
  if (multi && !viewingAll()) users = users.filter((u) => String(u.office_id) === String(officeView));
  const withBadges = users.filter((u) => u.badge_barcode && u.active);
  if (!withBadges.length) return toast('No badges to print yet', true);
  let pages = '';
  for (let i = 0; i < withBadges.length; i += 10) {
    const cells = withBadges.slice(i, i + 10).map((u) => {
      let svg;
      svg = Print.barcodeSvg(u.badge_barcode);
      return `<div class="badge-cell"><div class="bname">${escapeHtml(u.name)}</div>${svg}</div>`;
    }).join('');
    pages += `<div class="badge-page">${cells}</div>`;
  }
  Print.html(pages, { title: 'Badges', css: `
    @page { size: letter; margin: 0.4in; }
    .badge-page { display: grid; grid-template-columns: 1fr 1fr; break-after: page; page-break-after: always; }
    .badge-page:last-child { break-after: auto; page-break-after: auto; }
    .badge-cell { text-align: center; padding: 14px 10px; border: 1px dashed #bbb; height: 1.95in;
                  display: flex; flex-direction: column; align-items: center; justify-content: center;
                  break-inside: avoid; page-break-inside: avoid; }
    .badge-cell .bname { font-weight: 700; font-size: 13pt; margin-bottom: 6px; }
    .badge-cell svg { width: 3in; max-width: 100%; height: auto; }
  ` });
}
document.getElementById('printAllBadges').addEventListener('click', printAllBadges);

// ---- LOG ------------------------------------------------------------------
let logRows = [];
let logFiltered = false;
function logQuery() {
  const q = [];
  const from = document.getElementById('logFrom').value;
  const to = document.getElementById('logTo').value;
  if (from) q.push('from=' + encodeURIComponent(new Date(from + 'T00:00:00').toISOString()));
  if (to) { const e = new Date(to + 'T00:00:00'); e.setDate(e.getDate() + 1); q.push('to=' + encodeURIComponent(e.toISOString())); }
  const type = document.getElementById('logType').value;
  if (type) q.push('type=' + encodeURIComponent(type));
  const tech = document.getElementById('logTech').value;
  if (tech) q.push('user_id=' + encodeURIComponent(tech));
  if (multi) q.push('office_id=' + encodeURIComponent(officeView));
  logFiltered = !!(from || to || type || tech);
  q.push('limit=' + (from || to ? 5000 : 300));
  return q.join('&');
}
async function loadLog() {
  // fill the tech filter once per visit, keeping the current choice
  try {
    const users = await api.get('/api/users');
    const sel = document.getElementById('logTech');
    const keep = sel.value;
    sel.innerHTML = '<option value="">Everyone</option>' + users.map((u) => `<option value="${u.id}">${escapeHtml(u.name)}</option>`).join('');
    sel.value = keep;
  } catch (e) { /* ignore */ }
  const rows = await api.get('/api/transactions?' + logQuery());
  logRows = rows;
  document.getElementById('logCount').textContent = rows.length
    ? `Showing ${rows.length} movement${rows.length > 1 ? 's' : ''}${logFiltered ? ' matching your filters' : ' (most recent)'}${multi ? ' at ' + officeLabel() : ''}.`
    : '';
  document.getElementById('logTable').innerHTML = rows.length
    ? table(txHeaders(true), rows.map((t) => txRow(t, true)))
    : '<div class="empty">No activity' + (logFiltered ? ' matches these filters.' : ' yet.') + '</div>';
}
document.getElementById('logApply').addEventListener('click', loadLog);
document.getElementById('logClear').addEventListener('click', () => {
  ['logFrom', 'logTo', 'logType', 'logTech'].forEach((id) => { document.getElementById(id).value = ''; });
  loadLog();
});
document.getElementById('logPrint').addEventListener('click', () => {
  if (!logRows.length) return toast('Nothing to print', true);
  const from = document.getElementById('logFrom').value;
  const to = document.getElementById('logTo').value;
  const typeSel = document.getElementById('logType');
  const techSel = document.getElementById('logTech');
  const bits = [];
  if (from || to) bits.push((from || '…') + ' to ' + (to || 'today'));
  if (typeSel.value) bits.push(typeSel.options[typeSel.selectedIndex].text);
  if (techSel.value) bits.push(techSel.options[techSel.selectedIndex].text);
  const showOffice = viewingAll();
  const body = printHeader('Activity log', (bits.join(' · ') || 'Most recent activity') + ' · ' + logRows.length + ' movements') +
    `<table><thead><tr><th>When</th>${showOffice ? '<th>Office</th>' : ''}<th>Item</th><th>Barcode</th><th>Tech</th><th>Movement</th><th class="num">Qty</th><th>Note</th></tr></thead><tbody>` +
    logRows.map((t) => `<tr>
      <td>${escapeHtml(fmtDateLong(t.created_at))}</td>
      ${showOffice ? `<td>${escapeHtml(t.office_name || '')}</td>` : ''}
      <td>${escapeHtml(t.item_name || '(deleted)')}</td>
      <td class="mono">${escapeHtml(t.item_barcode || '')}</td>
      <td>${escapeHtml(t.user_name || '-')}</td>
      <td>${escapeHtml(TYPE_LABEL[t.type] || t.type)}${t.undone_at ? ' (undone)' : ''}</td>
      <td class="num">${t.undone_at ? '<s>' : ''}${t.type === 'adjustment' ? '=' : DIR_SIGN[t.type] || ''}${escapeHtml(txAmt(t))}${t.undone_at ? '</s>' : ''}</td>
      <td><small>${t.undone_at ? 'Undone at the kiosk, stock put back. ' : ''}${escapeHtml(t.note || '')}</small></td>
    </tr>`).join('') + '</tbody></table>';
  Print.html(body, { title: 'Activity log', css: REPORT_CSS });
});

const TYPE_LABEL = { checkout: 'Taken', return: 'Returned', receive: 'Received', adjustment: 'Adjusted', transfer_out: 'Transfer out', transfer_in: 'Transfer in' };
const DIR_SIGN = { checkout: '−', transfer_out: '−', return: '+', receive: '+', transfer_in: '+' };
function txHeaders(withNote) {
  return ['When'].concat(viewingAll() ? ['Office'] : [], ['Item', 'Tech', 'Movement'], withNote ? ['Note'] : []);
}
function txRow(t, withNote) {
  const qty = (t.type === 'adjustment' ? '=' : (DIR_SIGN[t.type] || '+')) + escapeHtml(txAmt(t));
  if (t.undone_at) {
    return `<tr class="is-undone" title="Undone at the kiosk ${escapeAttr(fmtDateLong(t.undone_at))}">
    <td class="sku">${fmtDate(t.created_at)}</td>
    ${viewingAll() ? `<td>${escapeHtml(t.office_name || '')}</td>` : ''}
    <td>${escapeHtml(t.item_name || '(deleted)')}</td>
    <td>${escapeHtml(t.user_name || '-')}</td>
    <td><span class="pill ${t.type}">${escapeHtml(TYPE_LABEL[t.type] || t.type)}</span> <span class="qty">${qty}</span> <span class="pill undone">Undone</span></td>
    ${withNote ? `<td><small style="color:var(--muted)">Undone at the kiosk ${escapeHtml(fmtDate(t.undone_at))}. Stock was put back.${t.note ? ' ' + escapeHtml(t.note) : ''}</small></td>` : ''}
  </tr>`;
  }
  return `<tr>
    <td class="sku">${fmtDate(t.created_at)}</td>
    ${viewingAll() ? `<td>${escapeHtml(t.office_name || '')}</td>` : ''}
    <td>${escapeHtml(t.item_name || '(deleted)')}</td>
    <td>${escapeHtml(t.user_name || '-')}</td>
    <td><span class="pill ${t.type}">${escapeHtml(TYPE_LABEL[t.type] || t.type)}</span> <span class="qty">${qty}</span></td>
    ${withNote ? `<td><small style="color:var(--muted)">${escapeHtml(t.note || '')}</small></td>` : ''}
  </tr>`;
}

// ---- SETTINGS -------------------------------------------------------------
let pendingLogo; // undefined = unchanged; '' = cleared; data-url = new logo

async function loadSettings() {
  await ensureTaxonomy();
  const s = await api.get('/api/settings');
  fill('setCompany', isDefaultName(s.company_name) ? '' : s.company_name);
  fill('setTagline', s.brand_tagline || '');
  pendingLogo = undefined;
  renderLogoPreview(s.logo_data_url || '');
  document.getElementById('setProvider').value = s.barcode_provider || 'upcitemdb';
  document.getElementById('setApiKey').placeholder = s.has_barcode_api_key ? '•••••• (saved)' : 'Leave blank for free tier';
  document.getElementById('setTheme').value = s.theme_default === 'light' ? 'light' : 'dark';
  renderChips('catList', categories, 'category');
  renderChips('unitList', units, 'unit');
  document.getElementById('setLabelSize').value = s.label_size || 'sheet';
  document.getElementById('setLabelName').checked = s.label_show_name === '1';
  document.getElementById('multiOfficeToggle').checked = multi;
  if (multi) document.getElementById('newLocationOffice').innerHTML = officeOptions(workOffice());
  renderLocations();
  renderOffices();
  loadKiosks();
  refreshAccountStatus();
  loadAbout();
  document.getElementById('recoveryBox').style.display = 'none';
}

async function loadAbout() {
  try {
    const v = await api.get('/api/version');
    document.getElementById('aboutName').textContent = v.name || 'Allokis';
    document.getElementById('aboutVersion').textContent = 'v' + v.version;
  } catch (e) { /* ignore */ }
}

function renderLogoPreview(dataUrl) {
  const box = document.getElementById('logoPreview');
  box.innerHTML = dataUrl
    ? `<img src="${escapeAttr(dataUrl)}" style="max-width:100%;max-height:100%;object-fit:contain;">`
    : '<span style="color:var(--muted); font-size:12px;">No logo</span>';
}

document.getElementById('logoFile').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > 2 * 1024 * 1024) return toast('That image is over 2 MB. Please use a smaller one.', true);
  const reader = new FileReader();
  reader.onload = () => { pendingLogo = reader.result; renderLogoPreview(pendingLogo); };
  reader.readAsDataURL(file);
});
document.getElementById('logoClear').addEventListener('click', () => {
  pendingLogo = '';
  renderLogoPreview('');
  document.getElementById('logoFile').value = '';
});

document.getElementById('setBrandSave').addEventListener('click', async () => {
  const body = {
    company_name: val('setCompany'),
    brand_tagline: val('setTagline'),
    theme_default: document.getElementById('setTheme').value,
  };
  if (pendingLogo !== undefined) body.logo_data_url = pendingLogo;
  await api.put('/api/settings', body);
  toast('Branding saved. Reloading to apply.');
  setTimeout(() => location.reload(), 800); // re-run branding.js across the app
});

document.getElementById('setSave').addEventListener('click', async () => {
  const body = { barcode_provider: val('setProvider') };
  const key = val('setApiKey');
  if (key) body.barcode_api_key = key;
  await api.put('/api/settings', body);
  toast('Lookup settings saved');
});
document.getElementById('addCat').addEventListener('click', async () => {
  const name = val('newCat'); if (!name) return;
  await api.post('/api/categories', { name });
  categories = await api.get('/api/categories');
  document.getElementById('newCat').value = '';
  renderChips('catList', categories, 'category');
});
document.getElementById('addUnit').addEventListener('click', async () => {
  const name = val('newUnit'); if (!name) return;
  await api.post('/api/units', { name });
  units = await api.get('/api/units');
  document.getElementById('newUnit').value = '';
  renderChips('unitList', units, 'unit');
});
document.getElementById('addLocation').addEventListener('click', async () => {
  const name = val('newLocation'); if (!name) return;
  try {
    await api.post('/api/locations', { name, office_id: multi ? Number(val('newLocationOffice')) : undefined });
    locations = await api.get('/api/locations');
    document.getElementById('newLocation').value = '';
    renderLocations();
  } catch (e) { toast(e.message, true); }
});
function renderLocations() {
  if (!multi) {
    const mine = mainOffice ? locationsFor(mainOffice.id) : locations;
    return renderChips('locationList', mine, 'location');
  }
  const el = document.getElementById('locationList');
  const html = activeOffices().map((o) => {
    const rooms = locationsFor(o.id);
    return `<div style="margin-bottom:8px;"><b style="font-size:13px;">${escapeHtml(o.name)}:</b> ` +
      (rooms.length ? rooms.map((r) => `<span class="pill adjustment" style="margin:0 6px 6px 0;">${escapeHtml(r.name)}</span>`).join('')
                    : '<span style="color:var(--muted);font-size:13px;">no rooms yet</span>') + '</div>';
  }).join('');
  el.innerHTML = html;
}

// ---- label printing settings ----------------------------------------------
document.getElementById('setLabelSave').addEventListener('click', async () => {
  try {
    await api.put('/api/settings', {
      label_size: document.getElementById('setLabelSize').value,
      label_show_name: document.getElementById('setLabelName').checked ? '1' : '0',
    });
    await loadLabelPrefs();
    toast('Label settings saved');
  } catch (e) { toast(e.message, true); }
});
document.getElementById('labelTest').addEventListener('click', () => {
  Print.labels([{ code: 'STK-00001', name: 'Test label' }], {
    size: document.getElementById('setLabelSize').value,
    showName: document.getElementById('setLabelName').checked,
    title: 'Test label',
  });
});

// ---- offices ------------------------------------------------------------
function officeAddress(o) {
  const cityLine = [o.city, o.state].filter(Boolean).join(', ') + (o.zip ? ' ' + o.zip : '');
  return [o.address_line1, o.address_line2, cityLine].filter((x) => x && x.trim()).join(', ');
}
function renderOffices() {
  const el = document.getElementById('officeList');
  const list = multi ? offices : offices.filter((o) => o.is_main);
  el.innerHTML = table(
    ['Office', 'Contact', 'Manager'].concat(multi ? ['Techs', 'Units'] : [], ['']),
    list.map((o) => `<tr style="${o.active ? '' : 'opacity:.55;'}">
      <td><b>${escapeHtml(o.name)}</b> ${o.is_main ? '<span class="pill main">MAIN</span>' : ''}${o.active ? '' : ' <span class="pill adjustment">inactive</span>'}
        <div class="office-addr">${escapeHtml(officeAddress(o)) || '<i>No address yet</i>'}</div></td>
      <td><div>${escapeHtml(o.phone || '')}</div><div class="office-addr">${escapeHtml(o.email || '')}</div></td>
      <td>${escapeHtml(o.manager || '')}</td>
      ${multi ? `<td class="num">${o.tech_count}</td><td class="num">${o.units_on_hand}</td>` : ''}
      <td><div class="item-actions">
        <button class="btn btn-sm" onclick="editOffice(${o.id})">Edit</button>
        ${multi && o.active ? `<button class="btn btn-sm" onclick="kioskLink(${o.id})">Kiosk link</button>` : ''}
      </div></td>
    </tr>`)
  ) + (multi ? '' : '<p style="color:var(--muted);font-size:12px;margin:8px 0 0;">Your office details print at the top of the reorder list and activity log.</p>');
}

document.getElementById('multiOfficeToggle').addEventListener('change', async (e) => {
  const on = e.target.checked;
  if (!on) {
    const others = offices.filter((o) => !o.is_main && (o.stocked_items || o.units_on_hand) > 0);
    if (others.length && !confirm(
      'Turn off multi-office?\n\nStock at ' + others.map((o) => o.name).join(', ') +
      ' will be hidden (not deleted) and the console will show only ' + (mainOffice ? mainOffice.name : 'the main office') +
      '. Turning it back on brings everything back.')) {
      e.target.checked = true;
      return;
    }
  }
  try {
    await api.put('/api/settings', { multi_office_enabled: on ? '1' : '0' });
    locations = [];
    await loadOffices();
    await ensureTaxonomy();
    loadSettings();
    toast(on ? 'Multi-office is on. Add your branch offices below.' : 'Multi-office is off');
  } catch (err) { e.target.checked = !on; toast(err.message, true); }
});

document.getElementById('addOffice').addEventListener('click', () => editOffice(null));

function editOffice(id) {
  const o = id ? officeById(id) : { active: 1 };
  const f = (k, label, ph, type) => `<div class="field"><label>${label}</label><input id="of_${k}" type="${type || 'text'}" value="${escapeAttr(o[k] || '')}" placeholder="${escapeAttr(ph || '')}"></div>`;
  openModal(`
    <h3>${id ? 'Edit office' : 'Add office'}</h3>
    ${f('name', 'Office name *', 'e.g. Ashland Branch')}
    ${f('address_line1', 'Street address', '123 Main St')}
    ${f('address_line2', 'Suite / unit (optional)', '')}
    <div class="row">${f('city', 'City', '')}<div class="field" style="max-width:90px;"><label>State</label><input id="of_state" value="${escapeAttr(o.state || '')}" maxlength="20"></div>${f('zip', 'ZIP', '')}</div>
    <div class="row">${f('phone', 'Phone', '(304) 555-0100', 'tel')}${f('email', 'Email', 'branch@yourcompany.com', 'email')}</div>
    <div class="row">${f('manager', 'Office manager', 'Full name')}${f('license_no', 'Business license # (optional)', 'e.g. state pesticide license')}</div>
    <div class="field"><label>Notes (optional)</label><input id="of_notes" value="${escapeAttr(o.notes || '')}" placeholder="Hours, delivery instructions, gate code…"></div>
    ${id && !o.is_main ? `<label class="check-row" style="margin-bottom:8px;"><input type="checkbox" id="of_active" ${o.active ? 'checked' : ''}> <span>Active <small>(inactive offices are hidden from pickers; their history is kept)</small></span></label>
      <label class="check-row"><input type="checkbox" id="of_main"> <span>Make this the main office</span></label>` : ''}
    <div class="modal-actions"><button class="btn btn-primary" onclick="saveOffice(${id || 'null'})">${id ? 'Save office' : 'Add office'}</button><button class="btn btn-ghost" onclick="closeModal()">Cancel</button></div>
  `);
}
async function saveOffice(id) {
  const body = {};
  ['name', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'phone', 'email', 'manager', 'license_no', 'notes']
    .forEach((k) => { body[k] = document.getElementById('of_' + k).value.trim(); });
  if (!body.name) return toast('Office name is required', true);
  const act = document.getElementById('of_active');
  if (act) body.active = act.checked;
  const mk = document.getElementById('of_main');
  if (mk && mk.checked) body.is_main = true;
  try {
    if (id) await api.patch('/api/offices/' + id, body);
    else await api.post('/api/offices', body);
    closeModal();
    await loadOffices();
    renderOffices();
    if (multi) document.getElementById('newLocationOffice').innerHTML = officeOptions(workOffice());
    renderLocations();
    toast(id ? 'Office saved' : 'Office added');
  } catch (e) { toast(e.message, true); }
}
function kioskLink(id) {
  const o = officeById(id);
  const link = location.origin + '/kiosk.html?office=' + id;
  openModal(`
    <h3>Kiosk link: ${escapeHtml(o.name)}</h3>
    <p style="color:var(--muted);font-size:13px;margin-top:-6px;">Open this link on the stock-room computer at ${escapeHtml(o.name)} (bookmark it or set it as the browser's home page). Every scan on that kiosk counts against ${escapeHtml(o.name)}'s stock.</p>
    <div class="field mono"><input id="kioskLinkInput" value="${escapeAttr(link)}" readonly></div>
    <p style="color:var(--muted);font-size:12px;">Without an office in the link, the kiosk uses each tech's home office. A kiosk paired to an office under Settings, Kiosks always uses that office, whatever the link says.</p>
    <div class="modal-actions"><button class="btn btn-primary" id="copyKiosk">Copy link</button><button class="btn btn-ghost" onclick="closeModal()">Close</button></div>
  `);
  document.getElementById('copyKiosk').addEventListener('click', async () => {
    const inp = document.getElementById('kioskLinkInput');
    try { await navigator.clipboard.writeText(inp.value); toast('Link copied'); }
    catch (e) { inp.select(); toast('Press Ctrl+C to copy'); }
  });
}
// ---- kiosks (pairing) -------------------------------------------------------
let kioskList = [];
function ago(stamp) {
  if (!stamp) return 'Never';
  const d = new Date(String(stamp).replace(' ', 'T') + 'Z');
  const m = Math.round((Date.now() - d.getTime()) / 60000);
  if (m < 2) return 'Just now';
  if (m < 60) return m + ' min ago';
  if (m < 60 * 24) return Math.round(m / 60) + ' hr ago';
  return fmtDate(stamp);
}
async function loadKiosks() {
  let r;
  try { r = await api.get('/api/kiosks'); } catch (e) { return; }
  kioskList = r.kiosks;
  document.getElementById('allowUnpaired').checked = !!r.allow_unpaired;
  const el = document.getElementById('kioskList');
  if (!kioskList.length) {
    el.innerHTML = `<div class="empty" style="padding:16px;">No kiosks paired yet.${r.allow_unpaired ? '' : ' Until you pair one, the kiosk page asks for a pairing code.'}</div>`;
    return;
  }
  el.innerHTML = table(['Kiosk'].concat(multi ? ['Office'] : [], ['Status', 'Last used', '']),
    kioskList.map((k) => {
      const status = k.paired
        ? '<span class="pill receive">Paired</span>' + (k.code_active ? ' <small style="color:var(--muted)">(new code waiting)</small>' : '')
        : (k.code_active ? '<span class="pill low">Waiting for code</span>' : '<span class="pill adjustment">Code expired</span>');
      return `<tr>
        <td><b>${escapeHtml(k.name)}</b></td>
        ${multi ? `<td>${k.office ? escapeHtml(k.office) : '<span style="color:var(--muted)">Tech\'s home office</span>'}</td>` : ''}
        <td>${status}</td>
        <td>${escapeHtml(ago(k.last_seen_at))}</td>
        <td><div class="item-actions">
          <button class="btn btn-sm" data-kcode="${k.id}">${k.paired ? 'Re-pair' : 'New code'}</button>
          <button class="btn btn-sm" data-kedit="${k.id}">Edit</button>
          <button class="btn btn-sm" data-krevoke="${k.id}">Unpair</button>
        </div></td>
      </tr>`;
    }));
}
function showPairCode(r, isNew) {
  const link = location.origin + '/kiosk.html';
  openModal(`
    <h3>Pairing code: ${escapeHtml(r.name)}</h3>
    <p class="muted-note" style="margin-top:-8px;">On the stock-room computer, open <b class="mono">${escapeHtml(link)}</b> and type this code. It works once, for the next ${r.expires_in_minutes} minutes.</p>
    <div class="pair-code-show mono">${escapeHtml(r.code)}</div>
    ${isNew ? '' : '<p class="field-hint">Once this code is used, the computer that was paired before stops working as a kiosk.</p>'}
    <div class="modal-actions"><button class="btn btn-primary" onclick="closeModal(); loadKiosks();">Done</button></div>
  `);
}
document.getElementById('kioskAdd').addEventListener('click', () => {
  openModal(`
    <h3>Pair a kiosk</h3>
    <div class="field"><label for="kName">Kiosk name</label><input id="kName" placeholder="e.g. Main stock room"></div>
    ${multi && !isMgr() ? `<div class="field"><label for="kOffice">Office</label><select id="kOffice"><option value="">Use each tech's home office</option>${officeOptions(workOffice())}</select>
      <p class="field-hint" style="margin:6px 0 0;">Scans at this kiosk count against this office's stock.</p></div>` : ''}
    <div class="modal-actions"><button class="btn btn-primary" id="kCreate">Get pairing code</button><button class="btn btn-ghost" onclick="closeModal()">Cancel</button></div>
  `);
  setTimeout(() => document.getElementById('kName').focus(), 0);
  document.getElementById('kCreate').addEventListener('click', async () => {
    const name = document.getElementById('kName').value.trim();
    if (!name) return toast('Give the kiosk a name', true);
    const o = document.getElementById('kOffice');
    try {
      const r = await api.post('/api/kiosks', { name, office_id: o && o.value ? Number(o.value) : null });
      showPairCode(r, true);
      loadKiosks();
    } catch (e) { toast(e.message, true); }
  });
});
document.getElementById('kioskList').addEventListener('click', async (e) => {
  const c = e.target.closest('button[data-kcode]');
  const ed = e.target.closest('button[data-kedit]');
  const rv = e.target.closest('button[data-krevoke]');
  if (c) {
    const k = kioskList.find((x) => String(x.id) === c.dataset.kcode);
    if (k.paired && !confirm(`Make a new pairing code for "${k.name}"? Use it to pair a replacement computer. The current one stops working once the new code is used.`)) return;
    try { showPairCode(await api.post('/api/kiosks/' + k.id + '/code', {}), !k.paired); loadKiosks(); } catch (err) { toast(err.message, true); }
  } else if (ed) {
    const k = kioskList.find((x) => String(x.id) === ed.dataset.kedit);
    openModal(`
      <h3>Edit kiosk</h3>
      <div class="field"><label for="keName">Kiosk name</label><input id="keName" value="${escapeAttr(k.name)}"></div>
      ${multi && !isMgr() ? `<div class="field"><label for="keOffice">Office</label><select id="keOffice"><option value="">Use each tech's home office</option>${officeOptions(k.office_id)}</select></div>` : ''}
      <div class="modal-actions"><button class="btn btn-primary" id="keSave">Save</button><button class="btn btn-ghost" onclick="closeModal()">Cancel</button></div>
    `);
    document.getElementById('keSave').addEventListener('click', async () => {
      const body = { name: document.getElementById('keName').value.trim() };
      const o = document.getElementById('keOffice');
      if (o) body.office_id = o.value ? Number(o.value) : null;
      try { await api.patch('/api/kiosks/' + k.id, body); closeModal(); loadKiosks(); toast('Kiosk saved'); } catch (err) { toast(err.message, true); }
    });
  } else if (rv) {
    const k = kioskList.find((x) => String(x.id) === rv.dataset.krevoke);
    if (!confirm(`Unpair "${k.name}"? It stops working right away. To use that computer again, pair it with a new code.`)) return;
    try { await api.post('/api/kiosks/' + k.id + '/revoke', {}); loadKiosks(); toast('Kiosk unpaired'); } catch (err) { toast(err.message, true); }
  }
});
document.getElementById('allowUnpaired').addEventListener('change', async (e) => {
  const on = e.target.checked;
  if (on && !confirm('Allow unpaired kiosks?\n\nAnyone who can reach this Allokis address could open the kiosk and record scans. Only turn this on for a private local network.')) {
    e.target.checked = false;
    return;
  }
  try {
    await api.put('/api/settings', { kiosk_allow_unpaired: on ? '1' : '0' });
    toast(on ? 'Unpaired kiosks are allowed' : 'Kiosks must be paired');
    loadKiosks();
  } catch (err) { e.target.checked = !on; toast(err.message, true); }
});

function renderChips(elId, rows, label) {
  document.getElementById(elId).innerHTML = rows.length
    ? rows.map((r) => `<span class="pill adjustment" style="margin:0 6px 6px 0;">${escapeHtml(r.name)}</span>`).join('')
    : `<div class="empty" style="padding:12px;">No ${label}s yet.</div>`;
}

// ---- STOCK COUNT ------------------------------------------------------------
// One open count per office. Scan (or find) an item, type what's on the shelf,
// press Enter, scan the next. Review the differences, then apply them all as
// adjustments. Uncounted items are left alone.
let countData = null;      // { open, history, office_id }
let countLinesById = {};
// Viewing "All offices": pick which office to count. Otherwise the office in view.
function cntOffice() {
  if (multi && viewingAll()) return Number(document.getElementById('cntOffice').value) || workOffice();
  return workOffice();
}
async function loadCount() {
  await ensureTaxonomy();
  const sel = document.getElementById('cntOffice');
  const pick = multi && viewingAll();
  if (pick) {
    const keep = sel.value;
    sel.innerHTML = officeOptions(workOffice());
    if (keep && [...sel.options].some((o) => o.value === keep)) sel.value = keep;
  }
  document.getElementById('cntOfficeField').style.display = pick ? '' : 'none';
  try { countData = await api.get('/api/counts?office_id=' + cntOffice()); } catch (e) { return toast(e.message, true); }
  renderCount();
}
document.getElementById('cntOffice').addEventListener('change', loadCount);

function renderCount() {
  const c = countData.open;
  document.getElementById('cntStart').style.display = c ? 'none' : '';
  document.getElementById('cntOpen').style.display = c ? '' : 'none';
  renderCountHistory();
  if (!c) {
    document.getElementById('cntCategory').innerHTML = categories.map((x) => `<option value="${x.id}">${escapeHtml(x.name)}</option>`).join('');
    const rooms = locationsFor(cntOffice());
    document.getElementById('cntRoom').innerHTML = rooms.length
      ? rooms.map((x) => `<option value="${x.id}">${escapeHtml(x.name)}</option>`).join('')
      : '<option value="">No rooms set up yet</option>';
    syncCountScope();
    return;
  }
  countLinesById = {};
  c.items.forEach((l) => { countLinesById[l.item_id] = l; });
  document.getElementById('cntTitle').textContent = `Count #${c.id}: ${c.scope}`;
  document.getElementById('cntMeta').textContent = `Started ${fmtDateLong(c.created_at)} by ${c.created_by_name || 'someone'}` +
    (multi ? ' at ' + (c.office || '') : '') + (c.note ? '. ' + c.note : '.');
  renderCountTable();
  renderCountProgress();
}
function syncCountScope() {
  const v = document.getElementById('cntScope').value;
  document.getElementById('cntCatField').style.display = v === 'category' ? '' : 'none';
  document.getElementById('cntRoomField').style.display = v === 'room' ? '' : 'none';
}
document.getElementById('cntScope').addEventListener('change', syncCountScope);

document.getElementById('cntBegin').addEventListener('click', async () => {
  const scope = document.getElementById('cntScope').value;
  const body = { office_id: cntOffice(), note: val('cntNote') };
  if (scope === 'category') body.category_id = Number(val('cntCategory')) || null;
  if (scope === 'room') {
    body.location_id = Number(val('cntRoom')) || null;
    if (!body.location_id) return toast('Add a stock room under Settings first', true);
  }
  try {
    await api.post('/api/counts', body);
    document.getElementById('cntNote').value = '';
    await loadCount();
    toast('Count started. Scan the first item.');
    document.getElementById('cntScan').focus();
  } catch (e) { toast(e.message, true); }
});

function lineDiff(l) {
  if (l.counted == null || l.expected == null) return null;
  return round2(l.counted - l.expected);
}
function diffHtml(l) {
  const d = lineDiff(l);
  if (d == null) return '<span style="color:var(--muted)">-</span>';
  if (d === 0) return '<span class="diff-ok">Matches</span>';
  return `<span class="${d > 0 ? 'diff-up' : 'diff-down'}">${d > 0 ? '+' : '−'}${escapeHtml(amt(l, Math.abs(d)))}</span>`;
}
function countRowHtml(l) {
  const w = isWeighed(l);
  const moved = l.counted != null && round2(l.on_hand) !== round2(l.expected);
  return `<tr data-line="${l.item_id}" class="${l.counted != null ? 'is-counted' : ''}">
    <td>${l.image_url ? `<img class="thumb-sm" src="${escapeAttr(l.image_url)}">` : '<span class="thumb-sm"></span>'}</td>
    <td>${escapeHtml(l.name)}${l.active ? '' : ' <span class="pill adjustment">inactive</span>'}<br><small style="color:var(--muted)">${escapeHtml([l.brand, l.barcode].filter(Boolean).join(' · '))}</small></td>
    <td>${escapeHtml(l.location || '')}</td>
    <td class="num">${escapeHtml(amtUnit(l, l.counted != null ? l.expected : l.on_hand))}${moved ? `<span class="stock-break">now ${escapeHtml(amt(l, l.on_hand))} (moved since counted)</span>` : ''}</td>
    <td class="num"><div class="count-in"><input type="number" min="0" step="${w ? '0.01' : '1'}" data-count="${l.item_id}" value="${l.counted != null ? l.counted : ''}" placeholder="" aria-label="Counted ${escapeAttr(l.name)}"><span>${w ? escapeHtml(wUnit(l)) : ''}</span></div></td>
    <td class="num" data-diff="${l.item_id}">${diffHtml(l)}</td>
  </tr>`;
}
function renderCountTable() {
  const c = countData.open;
  const q = document.getElementById('cntFilter').value.trim().toLowerCase();
  const words = q ? q.split(/\s+/) : [];
  const onlyLeft = document.getElementById('cntOnlyLeft').checked;
  const rows = c.items.filter((l) => (!onlyLeft || l.counted == null) && (!words.length || itemMatches(l, words)));
  document.getElementById('cntTable').innerHTML = rows.length
    ? table(['', 'Item', 'Room', 'Expected', 'Counted', 'Difference'], rows.map(countRowHtml))
    : `<div class="empty">${onlyLeft && !words.length ? 'Everything has been counted. Review and apply when ready.' : 'No items match.'}</div>`;
}
function renderCountProgress() {
  const c = countData.open;
  const done = c.items.filter((l) => l.counted != null).length;
  const diffs = c.items.filter((l) => { const d = lineDiff(l); return d != null && d !== 0; }).length;
  const pct = c.items.length ? Math.round((done / c.items.length) * 100) : 0;
  document.getElementById('cntBar').style.width = pct + '%';
  document.getElementById('cntProgress').textContent = `${done} of ${c.items.length} counted`;
  document.getElementById('cntSumm').textContent = done
    ? `${done} counted, ${diffs} with a difference, ${c.items.length - done} not counted.`
    : 'Nothing counted yet.';
  document.getElementById('cntReview').disabled = !done;
}
document.getElementById('cntFilter').addEventListener('input', renderCountTable);
document.getElementById('cntOnlyLeft').addEventListener('change', renderCountTable);

const lineSaves = {}; // item id -> { raw, promise } so Enter + change don't save twice
function saveCountLine(itemId, raw) {
  const p = lineSaves[itemId];
  if (p && p.raw === raw) return p.promise;
  const promise = doSaveCountLine(itemId, raw).finally(() => { if (lineSaves[itemId] && lineSaves[itemId].promise === promise) delete lineSaves[itemId]; });
  lineSaves[itemId] = { raw, promise };
  return promise;
}
async function doSaveCountLine(itemId, raw) {
  const c = countData.open;
  const l = countLinesById[itemId];
  let counted = null;
  if (String(raw).trim() !== '') {
    counted = readAmount(l, raw, true);
    if (counted == null) { toast(amountError(l, true), true); return false; }
  }
  if (counted === l.counted) return true;
  try {
    const r = await api.put(`/api/counts/${c.id}/lines/${itemId}`, { counted });
    Object.assign(l, r.line);
    const tr = document.querySelector(`#cntTable tr[data-line="${itemId}"]`);
    if (tr) {
      tr.classList.toggle('is-counted', l.counted != null);
      tr.querySelector(`[data-diff="${itemId}"]`).innerHTML = diffHtml(l);
    }
    renderCountProgress();
    return true;
  } catch (e) { toast(e.message, true); return false; }
}
// Save on change; Enter saves and goes back to the scan box for the next item.
document.getElementById('cntTable').addEventListener('change', (e) => {
  const inp = e.target.closest('input[data-count]');
  if (inp) saveCountLine(Number(inp.dataset.count), inp.value);
});
document.getElementById('cntTable').addEventListener('keydown', async (e) => {
  const inp = e.target.closest('input[data-count]');
  if (!inp || e.key !== 'Enter') return;
  e.preventDefault();
  if (await saveCountLine(Number(inp.dataset.count), inp.value)) {
    inp.dataset.saved = '1';
    const scan = document.getElementById('cntScan');
    scan.value = '';
    scan.focus();
  }
});

// Scan box: jump to that item's count. Items outside this count's scope are added.
document.getElementById('cntScan').addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const code = e.target.value.trim();
  if (!code) return;
  const c = countData.open;
  let line = c.items.find((l) => (l.barcode || '').toLowerCase() === code.toLowerCase());
  if (!line) {
    let res;
    try { res = await api.get('/api/lookup/' + encodeURIComponent(code) + '?office_id=' + c.office_id); } catch (err) { return toast(err.message, true); }
    if (res.found !== 'local') return toast('That barcode is not in your catalog. Add it under Receive Stock first.', true);
    if (!confirm(`"${res.item.name}" isn't part of this count (${c.scope}). Add it?`)) return;
    try {
      const r = await api.put(`/api/counts/${c.id}/lines/${res.item.id}`, {});
      c.items.push(r.line);
      line = r.line;
      countLinesById[line.item_id] = line;
      renderCountProgress();
    } catch (err) { return toast(err.message, true); }
  }
  // make sure the row is visible, then focus its input
  document.getElementById('cntFilter').value = '';
  document.getElementById('cntOnlyLeft').checked = false;
  renderCountTable();
  const inp = document.querySelector(`#cntTable input[data-count="${line.item_id}"]`);
  const tr = inp.closest('tr');
  tr.classList.add('flash');
  setTimeout(() => tr.classList.remove('flash'), 1200);
  tr.scrollIntoView({ behavior: 'smooth', block: 'center' });
  inp.focus();
  inp.select();
  e.target.value = '';
});

document.getElementById('cntCancel').addEventListener('click', async () => {
  const c = countData.open;
  if (!confirm(`Cancel count #${c.id}? Nothing on hand changes, and the counts entered so far are discarded.`)) return;
  try { await api.post(`/api/counts/${c.id}/cancel`, {}); await loadCount(); toast('Count cancelled'); } catch (e) { toast(e.message, true); }
});

document.getElementById('cntReview').addEventListener('click', () => {
  const c = countData.open;
  const counted = c.items.filter((l) => l.counted != null);
  const diffs = counted.filter((l) => lineDiff(l) !== 0);
  const left = c.items.length - counted.length;
  openModal(`
    <h3>Review count #${c.id}</h3>
    <p class="muted-note" style="margin-top:-8px;">${counted.length} item${counted.length === 1 ? '' : 's'} counted. ${diffs.length ? `${diffs.length} will be adjusted:` : 'Everything you counted matches. Applying just closes the count.'}</p>
    ${diffs.length ? `<div class="review-list">${table(['Item', 'Expected', 'Counted', 'Difference'], diffs.map((l) => `<tr>
      <td>${escapeHtml(l.name)}</td><td class="num">${escapeHtml(amt(l, l.expected))}</td><td class="num">${escapeHtml(amt(l, l.counted))}</td><td class="num">${diffHtml(l)}</td></tr>`))}</div>` : ''}
    ${left ? `<p class="field-hint" style="margin:12px 0 0;">${left} item${left === 1 ? ' was' : 's were'} not counted and will stay as they are.</p>` : ''}
    <div class="field" style="margin-top:14px;"><label for="cntApplyNote">Note for the activity log (optional)</label><input id="cntApplyNote" value="${escapeAttr(c.note || '')}" placeholder="e.g. Quarter-end count"></div>
    <div class="modal-actions"><button class="btn btn-go" id="cntApply">Apply ${diffs.length ? diffs.length + ' adjustment' + (diffs.length === 1 ? '' : 's') : 'and close'}</button><button class="btn btn-ghost" onclick="closeModal()">Back to counting</button></div>
  `);
  document.getElementById('cntApply').addEventListener('click', async (ev) => {
    ev.target.disabled = true;
    try {
      const r = await api.post(`/api/counts/${c.id}/apply`, { note: document.getElementById('cntApplyNote').value.trim() });
      closeModal();
      await loadCount();
      toast(r.adjusted ? `Count applied: ${r.adjusted} item${r.adjusted === 1 ? '' : 's'} adjusted` : 'Count closed. Everything matched.');
    } catch (e) { ev.target.disabled = false; toast(e.message, true); }
  });
});

// Printable count sheet for counting on paper (no expected amounts, so the
// count isn't influenced by what the system says).
document.getElementById('cntPrint').addEventListener('click', () => {
  const c = countData.open;
  const groups = {};
  c.items.forEach((l) => { (groups[l.location || 'No room set'] = groups[l.location || 'No room set'] || []).push(l); });
  const names = Object.keys(groups);
  const tableFor = (rows) => `<table><thead><tr><th>Item</th><th>Barcode</th><th>Unit</th><th class="num">Counted</th></tr></thead><tbody>${rows.map((l) => `<tr>
    <td><b>${escapeHtml(l.name)}</b>${l.brand ? `<br><small>${escapeHtml(l.brand)}</small>` : ''}</td>
    <td class="mono">${escapeHtml(l.barcode || '')}</td>
    <td>${escapeHtml(isWeighed(l) ? wUnit(l) : (l.unit || ''))}</td>
    <td class="box" style="width:1.2in;"></td></tr>`).join('')}</tbody></table>`;
  const o = officeById(c.office_id);
  const body = printHeader('Stock count sheet', `Count #${c.id} · ${c.scope}${multi && o ? ' · ' + o.name : ''} · ${c.items.length} items`) +
    (names.length > 1 ? names.map((n) => `<h2>${escapeHtml(n)}</h2>` + tableFor(groups[n])).join('') : tableFor(c.items)) +
    '<div class="foot">Counted by: ____________________ &nbsp; Date: ____________ &nbsp; Enter the counts in Allokis under Count.</div>';
  Print.html(body, { title: 'Count sheet', css: REPORT_CSS });
});

function renderCountHistory() {
  const h = countData.history || [];
  document.getElementById('cntHistory').innerHTML = h.length
    ? table(['#', 'Started', 'What', 'By', 'Result'], h.map((c) => `<tr>
        <td class="sku">${c.id}</td>
        <td>${escapeHtml(fmtDate(c.created_at))}</td>
        <td>${escapeHtml(c.scope || '')}${c.note ? `<br><small style="color:var(--muted)">${escapeHtml(c.note)}</small>` : ''}</td>
        <td>${escapeHtml(c.created_by_name || '')}</td>
        <td>${c.status === 'applied'
          ? `<span class="pill receive">Applied</span> <small style="color:var(--muted)">${c.counted} counted, ${c.adjusted} adjusted, ${escapeHtml(fmtDate(c.closed_at))}</small>`
          : `<span class="pill adjustment">Cancelled</span> <small style="color:var(--muted)">${escapeHtml(fmtDate(c.closed_at || c.created_at))}</small>`}</td>
      </tr>`))
    : '<div class="empty" style="padding:16px;">No finished counts yet.</div>';
}

// ---- REPORTS --------------------------------------------------------------
function loadReports() {
  // Default to the current month on first open.
  if (!document.getElementById('repFrom').value) presetThisMonth();
}
function fmtYMD(d) {
  const z = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + z(d.getMonth() + 1) + '-' + z(d.getDate());
}
function setRange(from, to) {
  document.getElementById('repFrom').value = fmtYMD(from);
  document.getElementById('repTo').value = fmtYMD(to);
  runReport();
}
function presetThisWeek() {
  const now = new Date();
  const dow = (now.getDay() + 6) % 7; // 0 = Monday
  const mon = new Date(now); mon.setDate(now.getDate() - dow);
  setRange(mon, now);
}
function presetThisMonth() {
  const now = new Date();
  setRange(new Date(now.getFullYear(), now.getMonth(), 1), now);
}
function presetLastMonth() {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const last = new Date(now.getFullYear(), now.getMonth(), 0);
  setRange(first, last);
}
document.getElementById('repThisWeek').addEventListener('click', presetThisWeek);
document.getElementById('repThisMonth').addEventListener('click', presetThisMonth);
document.getElementById('repLastMonth').addEventListener('click', presetLastMonth);
document.getElementById('repView').addEventListener('click', runReport);
document.getElementById('repDownload').addEventListener('click', () => {
  const q = reportQuery();
  if (!q) return;
  window.location = '/api/report.csv?' + q;
});
function reportQuery() {
  const from = document.getElementById('repFrom').value;
  const to = document.getElementById('repTo').value;
  if (!from || !to) { toast('Pick a start and end date', true); return null; }
  // Convert the admin's LOCAL day selection into absolute UTC instants so the
  // report matches their own calendar. End is the start of the day AFTER `to`.
  const startIso = new Date(from + 'T00:00:00').toISOString();
  const endLocal = new Date(to + 'T00:00:00');
  endLocal.setDate(endLocal.getDate() + 1);
  const endIso = endLocal.toISOString();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return (multi ? 'office_id=' + encodeURIComponent(officeView) + '&' : '') +
         'from=' + encodeURIComponent(startIso) +
         '&to=' + encodeURIComponent(endIso) +
         '&tz=' + encodeURIComponent(tz) +
         '&label=' + encodeURIComponent((multi && !viewingAll() ? ((officeById(officeView) || {}).name || '') + '_' : '') + from + '_to_' + to);
}
async function runReport() {
  const q = reportQuery();
  if (!q) return;
  const r = await api.get('/api/report/summary?' + q);
  const el = document.getElementById('repResults');
  if (!r.count) { el.innerHTML = '<div class="card"><div class="empty">No activity in this date range.</div></div>'; return; }
  // Weights are reported per unit, kept apart from counted units.
  const bw = r.byWeight || {};
  const hasWeight = Object.keys(bw).length > 0;
  const wsum = (type) => Object.entries(bw).filter(([, v]) => v[type] > 0)
    .map(([u, v]) => fmtNum(v[type]) + ' ' + u).join(' + ') || '0';
  const itemAmt = (i, n) => (i.unit_label ? fmtNum(n) + ' ' + i.unit_label : fmtNum(n));
  // An item that switched to weight mid-range shows twice: label the counted part.
  const seen = {};
  r.byItem.forEach((i) => { seen[i.item] = (seen[i.item] || 0) + 1; });
  const itemName = (i) => i.item + (seen[i.item] > 1 && !i.unit_label ? ' (by count)' : '');
  const techAmt = (t) => {
    const parts = [];
    if (t.taken) parts.push(fmtNum(t.taken) + (hasWeight ? ' units' : ''));
    Object.entries(t.weight || {}).forEach(([u, n]) => { if (n) parts.push(fmtNum(n) + ' ' + u); });
    return parts.join(' + ') || '0';
  };
  el.innerHTML =
    '<div class="grid stats">' +
      stat(r.byType.receive || 0, 'Units received') +
      stat(r.byType.checkout || 0, 'Units taken') +
      stat(r.byType.return || 0, 'Units returned') +
      stat(r.count, 'Total movements') +
    '</div>' +
    (hasWeight
      ? '<div class="grid stats stats-weight">' +
          stat(escapeHtml(wsum('receive')), 'Weight received') +
          stat(escapeHtml(wsum('checkout')), 'Weight taken') +
          stat(escapeHtml(wsum('return')), 'Weight returned') +
        '</div>'
      : '') +
    '<div class="card"><h3>By item</h3>' +
      table(['Item', 'Received', 'Taken', 'Returned'],
        r.byItem.map((i) => `<tr><td>${escapeHtml(itemName(i))}</td><td class="num">${escapeHtml(itemAmt(i, i.received))}</td><td class="num">${escapeHtml(itemAmt(i, i.taken))}</td><td class="num">${escapeHtml(itemAmt(i, i.returned))}</td></tr>`)) +
    '</div>' +
    '<div class="card"><h3>Taken by tech</h3>' +
      (r.byTech.length
        ? table(['Tech', 'Taken'], r.byTech.map((t) => `<tr><td>${escapeHtml(t.tech)}</td><td class="num">${escapeHtml(techAmt(t))}</td></tr>`))
        : '<div class="empty">No checkouts in this range.</div>') +
    '</div>';
}

// ---- table + util ---------------------------------------------------------
function table(headers, rows) {
  const NUM = ['On hand', 'Threshold', 'Expected', 'Counted', 'Difference'];
  const head = headers.map((h) => `<th class="${NUM.includes(h) ? 'num' : ''}">${h}</th>`).join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
}
function val(id) { return document.getElementById(id).value.trim(); }
function fill(id, v) { document.getElementById(id).value = v == null ? '' : v; }
function numOrNull(id) { const v = document.getElementById(id).value; return v ? Number(v) : null; }

function fmtDateLong(s) {
  const d = new Date(String(s).replace(' ', 'T') + 'Z');
  if (isNaN(d)) return s;
  return d.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function fmtDate(s) {
  // SQLite gives 'YYYY-MM-DD HH:MM:SS' in UTC; show local short form.
  const d = new Date(s.replace(' ', 'T') + 'Z');
  if (isNaN(d)) return s;
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

let toastTimer;
function toast(msg, isErr) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.toggle('err', !!isErr);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

// ---- account & security ---------------------------------------------------
document.getElementById('logoutBtn').addEventListener('click', async () => {
  try { await api.post('/api/logout', {}); } catch (e) { /* ignore */ }
  location.href = '/login.html';
});

document.getElementById('pwSave').addEventListener('click', async () => {
  const current_password = document.getElementById('pwCurrent').value;
  const new_password = document.getElementById('pwNew').value;
  if (new_password.length < 8) return toast('New password must be at least 8 characters', true);
  try {
    await api.post('/api/account/password', { current_password, new_password });
    document.getElementById('pwCurrent').value = '';
    document.getElementById('pwNew').value = '';
    toast('Password changed');
  } catch (e) { toast(e.message, true); }
});

document.getElementById('genRecovery').addEventListener('click', async () => {
  try {
    const r = await api.post('/api/account/recovery-code', {});
    document.getElementById('recoveryCode').textContent = r.recovery_code;
    document.getElementById('recoveryBox').style.display = 'block';
    document.getElementById('recoveryStatus').innerHTML = '<b>A recovery code is set.</b>';
  } catch (e) { toast(e.message, true); }
});

async function refreshAccountStatus() {
  try {
    const a = await api.get('/api/account');
    document.getElementById('recoveryStatus').innerHTML = a.recovery_set
      ? '<b>A recovery code is already set.</b> Generating a new one replaces it.'
      : '<b style="color:var(--signal);">No recovery code yet. Set one up now.</b>';
  } catch (e) { /* ignore */ }
}

// ---- session guard + init -------------------------------------------------
(async function init() {
  try {
    me = await api.get('/api/me'); // 401 if not signed in
    document.body.classList.toggle('role-manager', isMgr());
    document.getElementById('whoName').textContent = (me.name || 'Admin') +
      (isMgr() ? ' (Office manager' + (me.office ? ', ' + me.office : '') + ')' : '');
    await loadOffices();
    await loadLabelPrefs();
    loadDashboard();
    refreshAccountStatus();
  } catch (e) {
    location.href = '/login.html';
  }
})();
