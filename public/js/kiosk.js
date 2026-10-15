'use strict';

// ---- state ----------------------------------------------------------------
let currentUser = null;
let mode = 'checkout';           // 'checkout' (Take) or 'return'
let idleTimer = null;
const IDLE_MS = 45000;           // auto sign-out after 45s of no scans

const idleView = document.getElementById('idle');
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
const officeTag = document.getElementById('kioskOffice');
fetch('/api/branding').then((r) => r.json()).then(async (b) => {
  multiOffice = !!b.multi_office;
  if (multiOffice && pinnedOffice) {
    try { kioskOffice = await api.get('/api/kiosk/office/' + pinnedOffice); } catch (e) { kioskOffice = null; }
  }
  showOfficeTag();
}).catch(() => {});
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
  if (weighState) return; // the weight box handles its own keys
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
    toast('Badge not recognized', true);
  }
}

async function scanItem(code) {
  let item;
  try {
    const oid = activeOfficeId();
    item = await api.get('/api/items/barcode/' + encodeURIComponent(code) + (oid ? '?office_id=' + oid : ''));
  } catch (err) {
    toast('Item not in catalog. See an admin to add it.', true);
    return;
  }
  // Weighed items (e.g. bait by the pound): ask how much. Counted items are 1 per scan.
  let amount = 1;
  const weighed = item.track_by === 'weight';
  if (weighed) {
    amount = await askWeight(item);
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
      (weighed ? fmtNum(amount) + ' ' + unitOf(item) + ' of ' : '') + item.name);
  } catch (err) {
    toast(err.message, true);
  }
}

// ---- weight entry ---------------------------------------------------------
// Shown when a scanned item is tracked by weight. The tech weighs it on the
// stock-room scale and types the amount. If the barcode scanner fires while
// this box is open, the burst of keys is recognized and treated as a new scan
// instead of being recorded as a (huge) weight.
const weighBox = document.getElementById('weighBox');
const weighInput = document.getElementById('weighInput');
const weighErr = document.getElementById('weighErr');
const WEIGH_TIMEOUT_MS = 120000;  // give up after 2 minutes of no typing
let weighState = null;

function unitOf(item) { return item.weight_unit || 'lb'; }
function fmtNum(n) { return (Math.round((Number(n) + Number.EPSILON) * 100) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 }); }

function askWeight(item) {
  return new Promise((resolve) => {
    const unit = unitOf(item);
    document.getElementById('weighItem').textContent = item.name;
    document.getElementById('weighQ').textContent =
      mode === 'checkout' ? 'How many ' + unit + ' are you taking?' : 'How many ' + unit + ' are you returning?';
    document.getElementById('weighUnit').textContent = unit;
    document.getElementById('weighOnHand').textContent = 'On hand: ' + fmtNum(item.quantity) + ' ' + unit +
      (item.location ? ' · ' + item.location : '');
    const img = document.getElementById('weighImg');
    if (item.image_url) { img.src = item.image_url; img.hidden = false; } else { img.removeAttribute('src'); img.hidden = true; }
    weighErr.textContent = '';
    weighInput.value = '';
    weighState = { resolve, item, unit, mode, timer: null, burstStart: 0, burstLen: 0, lastKey: 0 };
    weighBox.hidden = false;
    clearTimeout(idleTimer); // don't sign the tech out while they weigh
    armWeighTimeout();
    setTimeout(() => weighInput.focus(), 0);
  });
}
function armWeighTimeout() {
  if (!weighState) return;
  clearTimeout(weighState.timer);
  weighState.timer = setTimeout(() => { closeWeigh(null); toast('Weight entry timed out', true); }, WEIGH_TIMEOUT_MS);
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
  const { item, unit } = weighState;
  const raw = weighInput.value.trim().replace(',', '.');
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
    if (scanned || /[^0-9.,\s]/.test(v)) {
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
function addSessionRow(item, txMode, result, amount) {
  const li = document.createElement('li');
  const weighed = item.track_by === 'weight';
  const shown = weighed ? fmtNum(amount) + ' ' + unitOf(item) : String(amount || 1);
  const sign = (txMode === 'checkout' ? '−' : '+') + shown;
  const onHand = weighed ? fmtNum(result.quantity) + ' ' + unitOf(item) : result.quantity;
  const where = item.location ? ' · ' + escapeHtml(item.location) : '';
  li.innerHTML =
    (item.image_url
      ? '<img class="thumb" src="' + escapeAttr(item.image_url) + '" alt="">'
      : '<div class="thumb"></div>') +
    '<div class="meta">' +
      '<div class="nm">' + escapeHtml(item.name) + '</div>' +
      '<div class="sub">' + (txMode === 'checkout' ? 'Taken' : 'Returned') +
        ' · now ' + escapeHtml(onHand) + ' on hand' + where + '</div>' +
    '</div>' +
    '<div class="amt ' + (txMode === 'checkout' ? 'take' : 'return') + '">' + escapeHtml(sign) + '</div>';
  sessionList.prepend(li);
}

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
  currentUser = null;
  showOfficeTag();
  showSession(false);
  clearTimeout(idleTimer);
}
function showSession(on) {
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
