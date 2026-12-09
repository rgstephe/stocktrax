'use strict';

// ---- state ----------------------------------------------------------------
let currentUser = null;
let mode = 'checkout';           // 'checkout' (Take) or 'return'
let idleTimer = null;
const IDLE_MS = 45000;           // auto sign-out after 45s of no scans

const idleView = document.getElementById('idle');
const pairView = document.getElementById('pair');
const sessionView = document.getElementById('session');
const techName = document.getElementById('techName');
const sessionList = document.getElementById('sessionList');
const modeToggle = document.getElementById('modeToggle');
const modeWord = document.getElementById('modeWord');
const toastEl = document.getElementById('toast');

// ---- office ---------------------------------------------------------------
// Multi-office: a kiosk can be pinned to an office with ?office=<id> in its
// URL (Settings → Offices → Kiosk link). Otherwise each tech's scans count
// against their home office.
const pinnedOffice = (() => {
  const v = new URLSearchParams(location.search).get('office');
  return v && /^\d+$/.test(v) ? Number(v) : null;
})();
let multiOffice = false;
let kioskOffice = null;          // { id, name } when pinned
let pairing = false;             // true while the "Pair this kiosk" screen shows
const officeTag = document.getElementById('kioskOffice');

// Start-up: is this browser a paired kiosk? A kiosk paired to an office uses
// that office; otherwise the ?office= link (if any), otherwise each tech's
// home office.
async function boot() {
  let b = {};
  let st = { paired: false, allow_unpaired: true };
  try { b = await api.get('/api/branding'); } catch (e) { /* keep defaults */ }
  try { st = await api.get('/api/kiosk/status'); } catch (e) { /* offline: try scanning anyway */ }
  multiOffice = !!b.multi_office;
  kioskOffice = null;
  if (st.paired && st.kiosk && st.kiosk.office) {
    kioskOffice = st.kiosk.office;
  } else if (multiOffice && pinnedOffice && (st.paired || st.allow_unpaired || st.console_session)) {
    try { kioskOffice = await api.get('/api/kiosk/office/' + pinnedOffice); } catch (e) { kioskOffice = null; }
  }
  showOfficeTag();
  if (!st.paired && !st.allow_unpaired && !st.console_session) showPair();
  else showSession(false);
}
boot();
function activeOfficeId() {
  if (!multiOffice) return undefined;
  if (kioskOffice) return kioskOffice.id;
  return currentUser && currentUser.office_id ? currentUser.office_id : undefined;
}
function showOfficeTag() {
  if (!officeTag) return;
  let name = '';
  if (multiOffice) name = kioskOffice ? kioskOffice.name : (currentUser && currentUser.office) || '';
  officeTag.textContent = name;
  officeTag.style.display = name ? '' : 'none';
}

// ---- scanner capture (keyboard wedge) -------------------------------------
// A USB scanner "types" the barcode then presses Enter. We buffer printable
// keys and process the whole string on Enter. Works no matter what's focused.
let buffer = '';
let lastKey = 0;

document.addEventListener('keydown', (e) => {
  if (weighState || findState || pairing) return; // those screens handle their own keys
  const now = Date.now();
  // If a big gap between keys, assume a fresh scan (a human typing is slower,
  // but this page has no other inputs so buffering is safe).
  if (now - lastKey > 120) buffer = '';
  lastKey = now;

  if (e.key === 'Enter') {
    const code = buffer.trim();
    buffer = '';
    if (code) handleScan(code);
    e.preventDefault();
    return;
  }
  if (e.key.length === 1) buffer += e.key; // printable char
});

// ---- routing a scan -------------------------------------------------------
async function handleScan(code) {
  resetIdle();
  if (!currentUser) {
    await loginByBadge(code);
  } else {
    await scanItem(code);
  }
}

// Any kiosk call can come back "not paired" (an admin unpaired this kiosk).
function checkUnpaired(err) {
  if (err && err.code === 'KIOSK_UNPAIRED') {
    signOut();
    showPair();
    return true;
  }
  return false;
}

async function loginByBadge(code) {
  try {
    const user = await api.get('/api/users/badge/' + encodeURIComponent(code));
    currentUser = user;
    techName.textContent = user.name;
    showOfficeTag();
    sessionList.innerHTML = '';
    setMode('checkout');
    showSession(true);
    toast('Welcome, ' + user.name);
  } catch (err) {
    if (checkUnpaired(err)) return;
    toast(err.status === 429 ? err.message : 'Badge not recognized', true);
  }
}

async function scanItem(code) {
  let item;
  try {
    const oid = activeOfficeId();
    item = await api.get('/api/items/barcode/' + encodeURIComponent(code) + (oid ? '?office_id=' + oid : ''));
  } catch (err) {
    if (checkUnpaired(err)) return;
    toast('Item not in catalog. Try "Find it by name", or see an admin to add it.', true);
    return;
  }
  await recordItem(item);
}

// Take or return one scanned (or found) item.
async function recordItem(item) {
  if (!currentUser) return;
  // Weighed items (e.g. bait by the pound): ask how much. Counted items marked
  // "Ask how many" (glue boards, bait stations): ask for a whole number.
  // Every other counted item is 1 per scan.
  let amount = 1;
  const weighed = item.track_by === 'weight';
  const asksCount = !weighed && !!item.ask_quantity;
  if (weighed || asksCount) {
    amount = await askAmount(item, asksCount);
    if (amount == null || !currentUser) return;
  }
  try {
    const result = await api.post('/api/transactions', {
      item_id: item.id,
      user_id: currentUser.id,
      type: mode,
      quantity: amount,
      office_id: activeOfficeId(),
    });
    addSessionRow(item, mode, result, amount);
    toast((mode === 'checkout' ? 'Took ' : 'Returned ') +
      (weighed ? fmtNum(amount) + ' ' + unitOf(item) + ' of ' : asksCount ? amount + ' × ' : '') + item.name);
  } catch (err) {
    if (checkUnpaired(err)) return;
    toast(err.message, true);
  }
}

// ---- amount entry (weight or count) ------------------------------------------
// Shown when a scanned item is tracked by weight (the tech weighs it on the
// stock-room scale and types the amount) or is a counted item set to "Ask how
// many at the kiosk" (the tech types a whole number; 1 is filled in, so Enter
// alone takes one). If the barcode scanner fires while
// this box is open, the burst of keys is recognized and treated as a new scan
// instead of being recorded as a (huge) weight.
const weighBox = document.getElementById('weighBox');
const weighInput = document.getElementById('weighInput');
const weighErr = document.getElementById('weighErr');
const WEIGH_TIMEOUT_MS = 120000;  // give up after 2 minutes of no typing
let weighState = null;

function unitOf(item) { return item.weight_unit || 'lb'; }
function fmtNum(n) { return (Math.round((Number(n) + Number.EPSILON) * 100) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 }); }

function askAmount(item, counted) {
  return new Promise((resolve) => {
    const unit = counted ? (item.unit || '') : unitOf(item);
    document.getElementById('weighItem').textContent = item.name;
    const verb = mode === 'checkout' ? 'taking' : 'returning';
    document.getElementById('weighQ').textContent = counted
      ? 'How many are you ' + verb + '?'
      : 'How many ' + unit + ' are you ' + verb + '?';
    document.getElementById('weighHint').textContent = counted
      ? 'Type the number, then press Enter.'
      : 'Weigh it on the scale, then type the amount.';
    document.getElementById('weighUnit').textContent = unit;
    weighInput.setAttribute('inputmode', counted ? 'numeric' : 'decimal');
    weighInput.setAttribute('aria-label', counted ? 'Quantity' : 'Weight');
    document.getElementById('weighOnHand').textContent = 'On hand: ' + fmtNum(item.quantity) + (unit ? ' ' + unit : '') +
      (item.location ? ' · ' + item.location : '');
    const img = document.getElementById('weighImg');
    if (item.image_url) { img.src = item.image_url; img.hidden = false; } else { img.removeAttribute('src'); img.hidden = true; }
    weighErr.textContent = '';
    weighInput.value = counted ? '1' : '';
    weighState = { resolve, item, unit, mode, counted, timer: null, burstStart: 0, burstLen: 0, lastKey: 0 };
    weighBox.hidden = false;
    clearTimeout(idleTimer); // don't sign the tech out while they weigh or count
    armWeighTimeout();
    weighInput.focus();
    weighInput.select(); // typing replaces the 1
    setTimeout(() => { if (weighState) { weighInput.focus(); weighInput.select(); } }, 0);
  });
}
function armWeighTimeout() {
  if (!weighState) return;
  clearTimeout(weighState.timer);
  const what = weighState.counted ? 'Quantity' : 'Weight';
  weighState.timer = setTimeout(() => { closeWeigh(null); toast(what + ' entry timed out', true); }, WEIGH_TIMEOUT_MS);
}
function closeWeigh(result) {
  if (!weighState) return;
  const { resolve, timer } = weighState;
  clearTimeout(timer);
  weighState = null;
  weighBox.hidden = true;
  weighInput.blur();
  resolve(result);
  resetIdle();
}
function submitWeigh() {
  if (!weighState) return;
  const { item, unit, counted } = weighState;
  const raw = weighInput.value.trim().replace(',', '.');
  if (counted) {
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n <= 0) {
      weighErr.textContent = 'Type a whole number, like 6';
      weighInput.select();
      return;
    }
    if (weighState.mode === 'checkout' && n > Number(item.quantity || 0)) {
      weighErr.textContent = 'Only ' + fmtNum(item.quantity) + ' on hand. Check the count or see an admin.';
      weighInput.select();
      return;
    }
    closeWeigh(n);
    return;
  }
  const n = Math.round((Number(raw) + Number.EPSILON) * 100) / 100;
  if (!raw || !Number.isFinite(Number(raw)) || n <= 0) {
    weighErr.textContent = 'Type the weight as a number, like 2.5';
    weighInput.select();
    return;
  }
  if (weighState.mode === 'checkout' && n > Number(item.quantity || 0)) {
    weighErr.textContent = 'Only ' + fmtNum(item.quantity) + ' ' + unit + ' on hand. Check the scale or see an admin.';
    weighInput.select();
    return;
  }
  closeWeigh(n);
}
weighInput.addEventListener('keydown', (e) => {
  if (!weighState) return;
  e.stopPropagation();
  armWeighTimeout();
  const now = Date.now();
  if (e.key === 'Escape') { e.preventDefault(); closeWeigh(null); return; }
  if (e.key === 'Enter') {
    e.preventDefault();
    const v = weighInput.value.trim();
    const s = weighState;
    // The whole box was filled by one fast burst of keys: that's the scanner.
    const scanned = v.length >= 4 && s.burstLen === v.length && now - s.burstStart < 30 * v.length + 80;
    // Nobody takes 100,000 glue boards: a long run of digits in the "how many"
    // box is a barcode (e.g. a UPC) from a slower scanner.
    const looksLikeCode = s.counted && /^\d{6,}$/.test(v);
    if (scanned || looksLikeCode || /[^0-9.,\s]/.test(v)) {
      closeWeigh(null);
      setTimeout(() => handleScan(v), 0);
      return;
    }
    submitWeigh();
    return;
  }
  if (e.key.length === 1) {
    if (now - weighState.lastKey > 50) { weighState.burstStart = now; weighState.burstLen = 0; }
    weighState.burstLen++;
    weighState.lastKey = now;
    weighErr.textContent = '';
  }
});
document.getElementById('weighOk').addEventListener('click', submitWeigh);
document.getElementById('weighCancel').addEventListener('click', () => closeWeigh(null));
// Keep the cursor in the weight box so scanner/keyboard input lands there.
weighBox.addEventListener('mousedown', (e) => {
  if (e.target.closest('button')) return;
  e.preventDefault();
  weighInput.focus();
});

// ---- session list ---------------------------------------------------------
// Each row has an Undo button (for a double scan or the wrong item). Undo puts
// the stock back; the scan stays in the admin's activity log marked "Undone".
function addSessionRow(item, txMode, result, amount) {
  const li = document.createElement('li');
  const weighed = item.track_by === 'weight';
  const shown = weighed ? fmtNum(amount) + ' ' + unitOf(item) : String(amount || 1);
  const sign = (txMode === 'checkout' ? '−' : '+') + shown;
  const onHandText = (q) => (weighed ? fmtNum(q) + ' ' + unitOf(item) : String(q));
  const where = item.location ? ' · ' + escapeHtml(item.location) : '';
  li.innerHTML =
    (item.image_url
      ? '<img class="thumb" src="' + escapeAttr(item.image_url) + '" alt="">'
      : '<div class="thumb"></div>') +
    '<div class="meta">' +
      '<div class="nm">' + escapeHtml(item.name) + '</div>' +
      '<div class="sub">' + (txMode === 'checkout' ? 'Taken' : 'Returned') +
        ' · now ' + escapeHtml(onHandText(result.quantity)) + ' on hand' + where + '</div>' +
    '</div>' +
    '<div class="amt ' + (txMode === 'checkout' ? 'take' : 'return') + '">' + escapeHtml(sign) + '</div>' +
    (result.transaction_id ? '<button class="undo-btn" type="button">Undo</button>' : '');
  const btn = li.querySelector('.undo-btn');
  if (btn) {
    btn.addEventListener('click', async () => {
      btn.blur();
      resetIdle();
      if (!currentUser) return;
      btn.disabled = true;
      try {
        const r = await api.post('/api/kiosk/undo', { transaction_id: result.transaction_id, user_id: currentUser.id });
        li.classList.add('undone');
        li.querySelector('.sub').innerHTML = (txMode === 'checkout' ? 'Taken' : 'Returned') +
          ', then undone · now ' + escapeHtml(onHandText(r.quantity)) + ' on hand' + where;
        li.querySelector('.amt').textContent = 'Undone';
        btn.remove();
        toast('Undone: ' + item.name);
      } catch (err) {
        if (checkUnpaired(err)) return;
        btn.disabled = false;
        toast(err.message, true);
      }
    });
  }
  sessionList.prepend(li);
}

// ---- "Can't scan it?" find by name ------------------------------------------
const findBox = document.getElementById('findBox');
const findInput = document.getElementById('findInput');
const findList = document.getElementById('findList');
let findState = null;  // { results, timer, seq }

document.getElementById('findBtn').addEventListener('click', (e) => { e.currentTarget.blur(); openFind(); });
function openFind() {
  if (!currentUser || weighState) return;
  findState = { results: [], timer: null, seq: 0 };
  findInput.value = '';
  findList.innerHTML = '<li class="find-empty">Start typing to search.</li>';
  findBox.hidden = false;
  resetIdle();
  findInput.focus();
}
function closeFind() {
  if (!findState) return;
  clearTimeout(findState.timer);
  findState = null;
  findBox.hidden = true;
  findInput.blur();
}
async function runFind() {
  if (!findState) return;
  const q = findInput.value.trim();
  const seq = ++findState.seq;
  if (q.length < 2) {
    findState.results = [];
    findList.innerHTML = '<li class="find-empty">' + (q ? 'Keep typing…' : 'Start typing to search.') + '</li>';
    return;
  }
  let rows;
  try {
    const oid = activeOfficeId();
    rows = await api.get('/api/kiosk/items/search?q=' + encodeURIComponent(q) + (oid ? '&office_id=' + oid : ''));
  } catch (err) {
    if (checkUnpaired(err)) return;
    findList.innerHTML = '<li class="find-empty">' + escapeHtml(err.message) + '</li>';
    return;
  }
  if (!findState || seq !== findState.seq) return; // a newer search is on its way
  findState.results = rows;
  findList.innerHTML = rows.length
    ? rows.map((it, i) => {
        const weighed = it.track_by === 'weight';
        const oh = weighed ? fmtNum(it.quantity) + ' ' + unitOf(it) : String(it.quantity);
        return '<li><button type="button" class="find-item' + (i === 0 ? ' first' : '') + '" data-i="' + i + '">' +
          (it.image_url ? '<img class="thumb" src="' + escapeAttr(it.image_url) + '" alt="">' : '<div class="thumb"></div>') +
          '<span class="meta"><span class="nm">' + escapeHtml(it.name) + '</span>' +
          '<span class="sub">' + escapeHtml([it.brand, oh + ' on hand', it.location].filter(Boolean).join(' · ')) + '</span></span>' +
          '</button></li>';
      }).join('')
    : '<li class="find-empty">No items match. Check the spelling, or see an admin.</li>';
}
function pickFound(i) {
  const item = findState && findState.results[i];
  if (!item) return;
  closeFind();
  resetIdle();
  recordItem(item);
}
findInput.addEventListener('input', () => {
  if (!findState) return;
  resetIdle();
  clearTimeout(findState.timer);
  findState.timer = setTimeout(runFind, 200);
});
findInput.addEventListener('keydown', async (e) => {
  if (!findState) return;
  e.stopPropagation();
  if (e.key === 'Escape') { e.preventDefault(); closeFind(); return; }
  if (e.key === 'Enter') {
    e.preventDefault();
    clearTimeout(findState.timer);
    await runFind();
    if (!findState) return;
    if (findState.results.length) return pickFound(0);
    // Nothing by name: it might be a barcode typed by hand (or the scanner).
    const v = findInput.value.trim();
    if (v) { closeFind(); scanItem(v); }
  }
});
findList.addEventListener('click', (e) => {
  const b = e.target.closest('button.find-item');
  if (b) pickFound(Number(b.dataset.i));
});
document.getElementById('findCancel').addEventListener('click', closeFind);

// ---- pairing ------------------------------------------------------------------
function showPair() {
  pairing = true;
  sessionView.style.display = 'none';
  idleView.style.display = 'none';
  pairView.style.display = 'block';
  document.getElementById('pairErr').textContent = '';
  setTimeout(() => document.getElementById('pairCode').focus(), 0);
}
document.getElementById('pairForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('pairCode');
  const err = document.getElementById('pairErr');
  const btn = document.getElementById('pairBtn');
  err.textContent = '';
  btn.disabled = true;
  try {
    const r = await api.post('/api/kiosk/pair', { code: input.value });
    input.value = '';
    pairing = false;
    pairView.style.display = 'none';
    toast('Paired as "' + r.name + '"');
    await boot();
  } catch (ex) {
    err.textContent = ex.message;
    input.select();
  } finally {
    btn.disabled = false;
  }
});

// ---- mode toggle ----------------------------------------------------------
modeToggle.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-mode]');
  if (btn) setMode(btn.dataset.mode);
});
function setMode(m) {
  mode = m;
  [...modeToggle.children].forEach((b) => {
    const on = b.dataset.mode === m;
    b.classList.toggle('active', on);
    b.classList.toggle('take', b.dataset.mode === 'checkout');
    b.classList.toggle('return', b.dataset.mode === 'return');
  });
  modeWord.textContent = m === 'checkout' ? 'take it out' : 'put it back';
}

// ---- sign out -------------------------------------------------------------
document.getElementById('doneBtn').addEventListener('click', signOut);
function signOut() {
  closeWeigh(null);
  closeFind();
  currentUser = null;
  showOfficeTag();
  showSession(false);
  clearTimeout(idleTimer);
}
function showSession(on) {
  if (pairing) return;
  sessionView.style.display = on ? 'flex' : 'none';
  idleView.style.display = on ? 'none' : 'block';
}

function resetIdle() {
  clearTimeout(idleTimer);
  if (currentUser) idleTimer = setTimeout(signOut, IDLE_MS);
}

// ---- theme + camera login ------------------------------------------------
if (window.Theme) Theme.init();

const camBtn = document.getElementById('camLoginBtn');
if (camBtn) {
  // Hide the camera button entirely if this browser can't use it at all,
  // so the stock-room USB kiosk isn't cluttered.
  if (window.Scanner && !Scanner.detectorSupported() && Scanner.secureContextOk()) {
    // supported check is best-effort; keep the button (it explains itself on tap)
  }
  camBtn.addEventListener('click', () => {
    if (pairing) return;
    Scanner.scan((code) => { handleScan(code); }, { title: 'Scan your badge barcode' });
  });
}

// ---- toast + escaping ------------------------------------------------------
let toastTimer;
function toast(msg, isErr) {
  toastEl.textContent = msg;
  toastEl.classList.toggle('err', !!isErr);
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }
