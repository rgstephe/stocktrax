/*
 * Allokis: self-hosted barcode inventory. Everything accounted for.
 * Copyright (C) 2026 Ultra Pest Control.
 *
 * This program is free software: you can redistribute it and/or modify it under
 * the terms of the GNU Affero General Public License as published by the Free
 * Software Foundation, either version 3 of the License, or (at your option) any
 * later version. This program is distributed WITHOUT ANY WARRANTY; without even
 * the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 * See the GNU AGPL for more details: <https://www.gnu.org/licenses/>.
 */
'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execSync } = require('child_process');
const express = require('express');

// --- run as non-root -------------------------------------------------------
// If we start as root (default in the container), make the data directory
// owned by the unprivileged "node" user, then drop to it before we open the
// database or listen. This self-corrects an existing root-owned ./data volume,
// so no manual chown is needed on upgrade.
(function dropPrivileges() {
  try {
    if (process.platform !== 'linux' || !process.getuid || process.getuid() !== 0) return;
    const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    try { execSync(`chown -R node:node "${dataDir}"`); } catch (e) { /* best effort */ }
    process.setgid('node');
    process.setuid('node');
    console.log('[startup] dropped privileges to non-root user "node"');
  } catch (e) {
    console.error('[startup] could not drop privileges:', e.message);
  }
})();

const db = require('./db');
const { lookup } = require('./barcode');
const { hashPassword, verifyPassword, generateRecoveryCode, randomToken } = require('./auth');
const pkg = require('../package.json');

const app = express();
const PORT = process.env.PORT || 3000;
const SESSION_MS = 1000 * 60 * 60 * 12; // 12 hours

app.set('trust proxy', true);
app.use(express.json({ limit: '4mb' })); // headroom for base64 logo uploads

// Basic security headers.
// Security headers, including a Content-Security-Policy. 'unsafe-inline' is
// present because the app uses a few inline handlers; even so, the CSP blocks
// external script/object sources and clickjacking, which is the main benefit.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "img-src 'self' data: https: http:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self' 'unsafe-inline'",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'self'",
      "form-action 'self'",
    ].join('; ')
  );
  next();
});

// CSRF defense: for state-changing requests, require that the browser's Origin
// (or Referer) matches this host. Browsers always send Origin on cross-site
// POST/PUT/PATCH, so this blocks forged requests without needing token plumbing.
// Non-browser clients (no Origin/Referer) are allowed; they aren't a CSRF vector.
function isSameOrigin(req) {
  const host = req.headers.host;
  const source = req.headers.origin || req.headers.referer;
  if (!source) return true;
  try { return new URL(source).host === host; } catch (e) { return false; }
}
app.use((req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isSameOrigin(req)) {
    return res.status(403).json({ error: 'Cross-origin request blocked' });
  }
  next();
});

// ---- small helpers --------------------------------------------------------

function getSetting(key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

// ---- offices --------------------------------------------------------------
// There is always a main office. When multi-office mode is off, every request
// is quietly pinned to it, so single-office installs behave exactly as before.
function mainOfficeId() {
  const r = db.prepare('SELECT id FROM offices WHERE is_main = 1 ORDER BY id LIMIT 1').get();
  return r ? r.id : null;
}
function multiOffice() {
  return getSetting('multi_office_enabled', '0') === '1';
}
function officeExists(id) {
  return !!db.prepare('SELECT 1 FROM offices WHERE id = ?').get(id);
}
// Which office does this request act on?
//  - single-office mode: always the main office
//  - multi-office: the office_id sent (query or body); 'all'/missing -> null
//    (meaning "all offices") unless `required`, in which case main is used.
function officeFor(req, required) {
  if (!multiOffice()) return mainOfficeId();
  // Office managers, and kiosks pinned to an office, always work in that office.
  const forced = forcedOffice(req);
  if (forced) return forced;
  const raw = (req.body && req.body.office_id != null ? req.body.office_id : req.query.office_id);
  const id = Number(raw);
  if (raw != null && raw !== '' && raw !== 'all' && Number.isInteger(id) && officeExists(id)) return id;
  return required ? mainOfficeId() : null;
}

// The one office this request is locked to, if any (multi-office mode only).
function forcedOffice(req) {
  if (!multiOffice()) return null;
  if (req.user && req.user.role === 'manager' && req.user.office_id && officeExists(req.user.office_id)) {
    return req.user.office_id;
  }
  if (!req.user && req.kiosk && req.kiosk.office_id && officeExists(req.kiosk.office_id)) return req.kiosk.office_id;
  return null;
}
function isManager(req) { return !!(req.user && req.user.role === 'manager'); }

// Make sure an item has a stock row at an office (new offices start at 0,
// using the item's default low-stock level).
function ensureStock(itemId, officeId) {
  db.prepare(
    `INSERT OR IGNORE INTO item_stock (item_id, office_id, quantity, low_stock_threshold)
     SELECT id, ?, 0, low_stock_threshold FROM items WHERE id = ?`
  ).run(officeId, itemId);
}
function syncItemTotal(itemId) {
  db.prepare(
    `UPDATE items SET quantity = (SELECT ROUND(COALESCE(SUM(quantity),0), 2) FROM item_stock WHERE item_id = ?),
     updated_at = datetime('now') WHERE id = ?`
  ).run(itemId, itemId);
}

// Directions: how each transaction type changes on-hand quantity.
const DIRECTION = { receive: +1, return: +1, checkout: -1, adjustment: +1, transfer_out: -1, transfer_in: +1 };

// ---- counted vs weighed items ----------------------------------------------
// Most items are counted in whole numbers (each, box, bottle...). Items with
// track_by = 'weight' are stored in their weight unit (lb, oz, kg, g) to the
// hundredth, e.g. a 16 lb pail of bait is received as 16 and checked out as
// whatever the tech weighs on the scale (2.5, 0.75...). Every amount is rounded
// to 2 decimals on write so totals never drift.
const WEIGHT_UNITS = ['lb', 'oz', 'kg', 'g'];
const MAX_AMOUNT = 1e7;
function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
function isWeighed(item) { return !!item && item.track_by === 'weight'; }
function unitLabelFor(item) { return isWeighed(item) ? (item.weight_unit || 'lb') : null; }
function fmtAmount(item, n) {
  const u = unitLabelFor(item);
  return u ? `${round2(n)} ${u}` : String(n);
}
// Validate an amount for this item: whole numbers for counted items, up to two
// decimals for weighed items. Returns the cleaned number or throws.
function cleanAmount(item, raw, allowZero) {
  const n = Number(raw);
  if (raw === '' || raw == null || !Number.isFinite(n) || n < 0 || (!allowZero && n === 0)) {
    throw new Error(allowZero ? 'Enter an amount of 0 or more' : 'Enter an amount greater than 0');
  }
  if (n > MAX_AMOUNT) throw new Error('That amount is too large');
  if (isWeighed(item)) {
    const r = round2(n);
    if (!allowZero && r <= 0) throw new Error(`Enter at least 0.01 ${unitLabelFor(item)}`);
    return r;
  }
  if (!Number.isInteger(n)) throw new Error(`${item.name} is counted in whole numbers`);
  return n;
}
// Track-by settings from a request body (only the keys that were sent).
function cleanTracking(b) {
  const out = {};
  if ('track_by' in b) {
    if (!['count', 'weight'].includes(b.track_by)) throw new Error('Track by must be count or weight');
    out.track_by = b.track_by;
  }
  if ('weight_unit' in b) {
    if (b.weight_unit && !WEIGHT_UNITS.includes(b.weight_unit)) throw new Error('Unknown weight unit');
    out.weight_unit = b.weight_unit || null;
  }
  if ('pack_size' in b) {
    if (b.pack_size == null || b.pack_size === '') out.pack_size = null;
    else {
      const n = Number(b.pack_size);
      if (!Number.isFinite(n) || n <= 0 || n > MAX_AMOUNT) throw new Error('Weight per package must be more than 0');
      out.pack_size = round2(n);
    }
  }
  return out;
}

// Package settings for counted items (only the keys that were sent): how many
// units are in one package, and what the package is called (a unit, e.g. box).
// Blank or 1 clears it.
const MAX_PER_PACK = 100000;
function cleanPacking(b) {
  const out = {};
  if ('per_pack' in b) {
    if (b.per_pack == null || b.per_pack === '' || Number(b.per_pack) === 1) out.per_pack = null;
    else {
      const n = Number(b.per_pack);
      if (!Number.isInteger(n) || n < 2 || n > MAX_PER_PACK) throw new Error('How many in each package must be a whole number, 2 or more');
      out.per_pack = n;
    }
  }
  if ('pack_unit_id' in b) {
    if (b.pack_unit_id == null || b.pack_unit_id === '') out.pack_unit_id = null;
    else {
      const id = Number(b.pack_unit_id);
      if (!db.prepare('SELECT 1 FROM units WHERE id = ?').get(id)) throw new Error('Unknown package type');
      out.pack_unit_id = id;
    }
  }
  return out;
}

const applyMovement = db.transaction((itemId, userId, type, quantity, note, officeId) => {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
  if (!item) throw new Error('Item not found');
  const qty = cleanAmount(item, quantity);
  const office = officeId || mainOfficeId();
  ensureStock(itemId, office);
  const stock = db.prepare('SELECT quantity FROM item_stock WHERE item_id = ? AND office_id = ?').get(itemId, office);
  const newQty = round2(stock.quantity + DIRECTION[type] * qty);
  if (newQty < 0) {
    throw new Error(`Not enough stock on hand (${fmtAmount(item, stock.quantity)} left)`);
  }
  db.prepare('UPDATE item_stock SET quantity = ? WHERE item_id = ? AND office_id = ?').run(newQty, itemId, office);
  syncItemTotal(itemId);
  const info = db
    .prepare('INSERT INTO transactions (item_id, user_id, office_id, type, quantity, note, unit_label) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(itemId, userId, office, type, qty, note || null, unitLabelFor(item));
  return {
    transaction_id: Number(info.lastInsertRowid), quantity: newQty, amount: qty,
    unit_label: unitLabelFor(item), office_id: office,
  };
});

function itemWithLabels(row) {
  if (!row) return row;
  return { ...row, low: row.quantity <= row.low_stock_threshold && row.low_stock_threshold > 0 };
}

// Item rows as seen from one office (quantity/threshold/room at that office),
// or from "all offices" (total quantity; low if ANY office is low).
function itemSelect(officeId) {
  if (officeId) {
    return {
      sql: `SELECT i.*, COALESCE(s.quantity, 0) AS quantity,
                   COALESCE(s.low_stock_threshold, i.low_stock_threshold) AS low_stock_threshold,
                   s.location_id AS location_id, i.quantity AS total_quantity,
                   c.name AS category, u.name AS unit, l.name AS location, pu.name AS pack_unit
            FROM items i
            LEFT JOIN item_stock s ON s.item_id = i.id AND s.office_id = @office
            LEFT JOIN categories c ON c.id = i.category_id
            LEFT JOIN units u ON u.id = i.unit_id
            LEFT JOIN units pu ON pu.id = i.pack_unit_id
            LEFT JOIN locations l ON l.id = s.location_id`,
      params: { office: officeId },
    };
  }
  return {
    sql: `SELECT i.*, c.name AS category, u.name AS unit, NULL AS location,
                 i.quantity AS total_quantity, pu.name AS pack_unit
          FROM items i
          LEFT JOIN categories c ON c.id = i.category_id
          LEFT JOIN units u ON u.id = i.unit_id
          LEFT JOIN units pu ON pu.id = i.pack_unit_id`,
    params: {},
  };
}
// Per-office breakdown for "all offices" views.
function stockBreakdown() {
  const rows = db.prepare(
    `SELECT s.item_id, s.office_id, o.name AS office, s.quantity, s.low_stock_threshold
     FROM item_stock s JOIN offices o ON o.id = s.office_id
     WHERE o.active = 1 ORDER BY o.is_main DESC, o.sort_order, o.name`
  ).all();
  const by = {};
  for (const r of rows) {
    (by[r.item_id] = by[r.item_id] || []).push({
      office_id: r.office_id, office: r.office, quantity: r.quantity,
      low: r.low_stock_threshold > 0 && r.quantity <= r.low_stock_threshold,
    });
  }
  return by;
}

// Turn low-level SQLite constraint errors into friendly messages (and avoid
// leaking schema detail). Business errors thrown as plain Error pass through.
function cleanDbError(err) {
  const code = err && err.code;
  if (typeof code === 'string' && code.startsWith('SQLITE_')) {
    if (code.includes('UNIQUE')) return 'That value is already in use.';
    if (code.includes('NOTNULL')) return 'A required field is missing.';
    if (code.includes('CHECK')) return "That value isn't allowed.";
    if (code.includes('FOREIGNKEY')) return 'A related record was not found.';
    return 'Could not save. Please check the values and try again.';
  }
  return (err && err.message) ? err.message : 'Request failed';
}

// Only these settings keys may be written, and some are format-checked.
const ALLOWED_SETTINGS = new Set([
  'company_name', 'brand_tagline', 'logo_data_url', 'barcode_provider', 'barcode_api_key', 'theme_default',
  'multi_office_enabled', 'label_size', 'label_show_name', 'kiosk_allow_unpaired',
]);
const LABEL_SIZES = ['sheet', '2.25x1.25', '2x1', '3x1', '4x2', '4x6'];
const BARCODE_PROVIDERS = ['upcitemdb', 'openfoodfacts'];

// Accept only real raster-image data URLs. Rejecting SVG removes the stored-XSS
// vector (SVG can carry script); raster images cannot execute.
function isValidLogoDataUrl(v) {
  if (v === '') return true; // empty clears the logo
  if (typeof v !== 'string') return false;
  if (v.length > 3_000_000) return false; // ~2 MB of base64
  return /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v);
}

// ---- auth plumbing --------------------------------------------------------

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function setSessionCookie(res, token) {
  // Set COOKIE_SECURE=true once you serve Allokis over HTTPS.
  const secure = String(process.env.COOKIE_SECURE || '').toLowerCase() === 'true' ? ' Secure;' : '';
  res.setHeader('Set-Cookie', `st_session=${token}; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=${SESSION_MS / 1000}`);
}
function clearSessionCookie(res) {
  const secure = String(process.env.COOKIE_SECURE || '').toLowerCase() === 'true' ? ' Secure;' : '';
  res.setHeader('Set-Cookie', `st_session=; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=0`);
}

// Roles that can sign in to the console. Techs only use the kiosk.
const CONSOLE_ROLES = ['admin', 'manager'];
const ROLES = ['admin', 'manager', 'tech'];

function currentUser(req) {
  const token = parseCookies(req).st_session;
  if (!token) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(token);
  if (!s) return null;
  if (s.expires_at < Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
    return null;
  }
  return db.prepare(
    "SELECT id, name, role, office_id FROM users WHERE id = ? AND active = 1 AND role IN ('admin','manager')"
  ).get(s.user_id) || null;
}
function requireAuth(req, res, next) {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: 'Not authenticated' });
  req.user = u;
  next();
}
// Admin-only actions (company-wide settings, offices, console logins).
function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') return res.status(403).json({ error: 'Only an admin can do that.' });
  next();
}
function endSessions(userId) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

// ---- kiosk pairing ---------------------------------------------------------
// A kiosk browser is paired once: an admin creates a short pairing code in
// Settings > Kiosks, someone types it on the kiosk, and the kiosk receives a
// long random token in an httpOnly cookie. Kiosk routes (badge lookup, item
// lookup, take/return, undo, search) need that cookie, or a console session,
// unless "Allow unpaired kiosks" is switched on for a trusted local network.
const KIOSK_COOKIE = 'allokis_kiosk';
const KIOSK_COOKIE_AGE = 60 * 60 * 24 * 365 * 5; // 5 years, in seconds
const PAIR_CODE_MS = 15 * 60 * 1000;            // a pairing code works for 15 minutes
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function cookieSecure() { return String(process.env.COOKIE_SECURE || '').toLowerCase() === 'true' ? ' Secure;' : ''; }
function setKioskCookie(res, token) {
  res.setHeader('Set-Cookie', `${KIOSK_COOKIE}=${token}; HttpOnly;${cookieSecure()} SameSite=Lax; Path=/; Max-Age=${KIOSK_COOKIE_AGE}`);
}
// "K7Q4-9MZX": 8 characters, no look-alikes (0/O, 1/I).
function generatePairCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const g = () => Array.from({ length: 4 }, () => chars[crypto.randomInt(chars.length)]).join('');
  return `${g()}-${g()}`;
}
function normPairCode(c) { return String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
const kioskSeen = new Map(); // kiosk id -> last time we wrote last_seen_at
function kioskFromReq(req) {
  const token = parseCookies(req)[KIOSK_COOKIE];
  if (!token) return null;
  const k = db.prepare('SELECT id, name, office_id FROM kiosks WHERE token_hash = ? AND revoked_at IS NULL').get(sha256(token));
  if (!k) return null;
  const now = Date.now();
  if (now - (kioskSeen.get(k.id) || 0) > 60 * 1000) {
    kioskSeen.set(k.id, now);
    db.prepare("UPDATE kiosks SET last_seen_at = datetime('now') WHERE id = ?").run(k.id);
  }
  return k;
}
function allowUnpaired() { return getSetting('kiosk_allow_unpaired', '0') === '1'; }
// Gate for kiosk routes. Also picks up a console session, so receiving and
// adjusting (admin actions that share /api/transactions) keep working.
function requireKiosk(req, res, next) {
  req.user = currentUser(req);
  req.kiosk = kioskFromReq(req);
  if (req.kiosk || req.user || allowUnpaired()) return next();
  return res.status(401).json({ error: 'This kiosk is not paired yet.', code: 'KIOSK_UNPAIRED' });
}

// Simple in-memory rate limiting for login/recovery (per IP, 15-min window).
const attempts = new Map();
function tooMany(ip) {
  const now = Date.now();
  const rec = attempts.get(ip) || { count: 0, first: now };
  if (now - rec.first > 15 * 60 * 1000) { rec.count = 0; rec.first = now; }
  rec.count++;
  attempts.set(ip, rec);
  return rec.count > 10;
}
function clearAttempts(ip) { attempts.delete(ip); }

// Unknown badge scans from kiosks that aren't paired (only possible with
// "Allow unpaired kiosks" on) are rate limited, so badge codes can't be guessed.
const badgeMisses = new Map();
function tooManyBadgeMisses(ip, miss) {
  const now = Date.now();
  const rec = badgeMisses.get(ip) || { count: 0, first: now };
  if (now - rec.first > 15 * 60 * 1000) { rec.count = 0; rec.first = now; }
  if (miss) rec.count++;
  badgeMisses.set(ip, rec);
  return rec.count > 30;
}

// Purge expired sessions hourly.
setInterval(() => {
  try { db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()); } catch (e) { /* ignore */ }
}, 60 * 60 * 1000).unref();

// ===========================================================================
// PUBLIC routes (kiosk + auth). No login required: the kiosk identifies techs
// by badge scan, not by console login.
// ===========================================================================

// Gate the admin PAGE itself for a clean redirect (real protection is the API).
app.get('/admin.html', (req, res, next) => {
  if (currentUser(req)) return next();
  return res.redirect('/login.html');
});

app.get('/api/branding', (req, res) => {
  res.json({
    company_name: getSetting('company_name', 'Allokis'),
    tagline: getSetting('brand_tagline', 'Everything accounted for.'),
    logo_data_url: getSetting('logo_data_url', ''),
    theme_default: getSetting('theme_default', 'dark'),
    multi_office: multiOffice(),
  });
});

// --- kiosk pairing (public) -------------------------------------------------

// What the kiosk page needs to know before anyone scans.
app.get('/api/kiosk/status', (req, res) => {
  const kiosk = kioskFromReq(req);
  let office = null;
  if (kiosk && kiosk.office_id && multiOffice()) {
    office = db.prepare('SELECT id, name FROM offices WHERE id = ? AND active = 1').get(kiosk.office_id) || null;
  }
  res.json({
    paired: !!kiosk,
    allow_unpaired: allowUnpaired(),
    console_session: !!currentUser(req),
    kiosk: kiosk ? { name: kiosk.name, office } : null,
  });
});

// Pair this browser using the code shown in Settings > Kiosks.
app.post('/api/kiosk/pair', (req, res) => {
  if (tooMany(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
  const code = normPairCode((req.body || {}).code);
  if (code.length !== 8) return res.status(400).json({ error: 'Pairing codes are 8 letters and numbers, like K7Q4-9MZX.' });
  const k = db.prepare(
    'SELECT * FROM kiosks WHERE pair_code_hash = ? AND pair_expires_at > ? AND revoked_at IS NULL'
  ).get(sha256(code), Date.now());
  if (!k) return res.status(401).json({ error: "That code didn't work. It may have expired; make a new one in Settings > Kiosks." });
  clearAttempts(req.ip);
  const token = randomToken();
  db.prepare(
    "UPDATE kiosks SET token_hash = ?, pair_code_hash = NULL, pair_expires_at = NULL, paired_at = datetime('now'), last_seen_at = datetime('now') WHERE id = ?"
  ).run(sha256(token), k.id);
  setKioskCookie(res, token);
  res.json({ ok: true, name: k.name });
});

// ===========================================================================
// KIOSK routes: need a paired kiosk (or a console session, or "Allow unpaired
// kiosks" switched on).
// ===========================================================================

// Kiosk: which office is this kiosk for? Name only.
app.get('/api/kiosk/office/:id', requireKiosk, (req, res) => {
  const row = db.prepare('SELECT id, name FROM offices WHERE id = ? AND active = 1').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Office not found' });
  res.json(row);
});

app.get('/api/version', (req, res) => {
  res.json({ version: pkg.version, name: 'Allokis' });
});

app.get('/api/users/badge/:barcode', requireKiosk, (req, res) => {
  const trusted = !!(req.kiosk || req.user);
  if (!trusted && tooManyBadgeMisses(req.ip, false)) {
    return res.status(429).json({ error: 'Too many unknown badges. Wait a few minutes and try again.' });
  }
  const row = db
    .prepare(
      `SELECT u.id, u.name, u.role, u.badge_barcode, u.office_id, o.name AS office
       FROM users u LEFT JOIN offices o ON o.id = u.office_id
       WHERE u.badge_barcode = ? AND u.active = 1`
    )
    .get(req.params.barcode.trim());
  if (!row) {
    if (!trusted) tooManyBadgeMisses(req.ip, true);
    return res.status(404).json({ error: 'Badge not recognized' });
  }
  res.json(row);
});

app.get('/api/items/barcode/:barcode', requireKiosk, (req, res) => {
  const q = itemSelect(officeFor(req, true));
  const row = db
    .prepare(`${q.sql} WHERE i.barcode = @barcode`)
    .get({ ...q.params, barcode: req.params.barcode.trim() });
  if (!row) return res.status(404).json({ error: 'Not found' });
  res.json(itemWithLabels(row));
});

// "Can't scan it?" search at the kiosk: active items by name, brand or barcode.
app.get('/api/kiosk/items/search', requireKiosk, (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json([]);
  const sel = itemSelect(officeFor(req, true));
  const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  const rows = db.prepare(
    `${sel.sql} WHERE i.active = 1 AND (i.name LIKE @like ESCAPE '\\' OR i.brand LIKE @like ESCAPE '\\' OR i.barcode LIKE @like ESCAPE '\\')
     ORDER BY (i.name LIKE @starts ESCAPE '\\') DESC, i.name COLLATE NOCASE LIMIT 8`
  ).all({ ...sel.params, like, starts: like.slice(1) });
  res.json(rows.map(itemWithLabels));
});

// Undo a kiosk scan (a double scan, the wrong item). Only the tech who made
// it, only take/return scans, and only for a short while. The original row
// stays in the activity log marked "Undone", and the stock is put back.
const UNDO_WINDOW_MS = 15 * 60 * 1000;
const undoScan = db.transaction((txId, userId) => {
  const t = db.prepare('SELECT * FROM transactions WHERE id = ?').get(txId);
  if (!t) throw new Error('That scan was not found');
  if (t.undone_at) throw new Error('That scan was already undone');
  if (!['checkout', 'return'].includes(t.type)) throw new Error('Only take and return scans can be undone here');
  if (!userId || t.user_id !== userId) throw new Error('You can only undo your own scans');
  const age = Date.now() - Date.parse(String(t.created_at).replace(' ', 'T') + 'Z');
  if (!(age < UNDO_WINDOW_MS)) throw new Error('Too late to undo this scan. Ask an admin to adjust the count.');
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(t.item_id);
  if (!item) throw new Error('Item not found');
  if ((t.unit_label || null) !== unitLabelFor(item)) throw new Error('This item has changed since. Ask an admin to adjust the count.');
  const office = t.office_id || mainOfficeId();
  ensureStock(item.id, office);
  const stock = db.prepare('SELECT quantity FROM item_stock WHERE item_id = ? AND office_id = ?').get(item.id, office);
  const newQty = round2(stock.quantity - DIRECTION[t.type] * t.quantity);
  if (newQty < 0) throw new Error(`Can't undo: only ${fmtAmount(item, stock.quantity)} on hand now`);
  db.prepare('UPDATE item_stock SET quantity = ? WHERE item_id = ? AND office_id = ?').run(newQty, item.id, office);
  syncItemTotal(item.id);
  db.prepare("UPDATE transactions SET undone_at = datetime('now'), undone_by = ? WHERE id = ?").run(userId, t.id);
  return { ok: true, quantity: newQty, unit_label: unitLabelFor(item) };
});
app.post('/api/kiosk/undo', requireKiosk, (req, res) => {
  const b = req.body || {};
  try {
    res.json(undoScan(Number(b.transaction_id), Number(b.user_id) || null));
  } catch (err) {
    res.status(400).json({ error: cleanDbError(err) });
  }
});

// Kiosk records checkout/return. Receiving/adjusting stock is an admin
// action and requires a console session.
app.post('/api/transactions', requireKiosk, (req, res) => {
  const b = req.body || {};
  const { item_id, user_id, type } = b;
  const quantity = Number(b.quantity);
  if (!item_id || !type || !quantity || quantity <= 0) {
    return res.status(400).json({ error: 'item_id, type, and a positive quantity are required' });
  }
  if (!DIRECTION.hasOwnProperty(type)) {
    return res.status(400).json({ error: `Unknown transaction type: ${type}` });
  }
  if (type === 'transfer_in' || type === 'transfer_out') {
    return res.status(400).json({ error: 'Use the transfer action to move stock between offices' });
  }
  if ((type === 'receive' || type === 'adjustment') && !req.user) {
    return res.status(401).json({ error: 'Admin login required for this action' });
  }
  // Take/return scans must name an active tech (the one signed in at the kiosk).
  if ((type === 'checkout' || type === 'return') && !req.user) {
    const tech = db.prepare('SELECT id FROM users WHERE id = ? AND active = 1').get(Number(user_id) || 0);
    if (!tech) return res.status(400).json({ error: 'Sign in with your badge first' });
  }
  try {
    res.status(201).json(applyMovement(item_id, user_id || null, type, quantity, b.note, officeFor(req, true)));
  } catch (err) {
    res.status(400).json({ error: cleanDbError(err) });
  }
});

// --- login / session / recovery -------------------------------------------

app.post('/api/login', (req, res) => {
  if (tooMany(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
  const { name, password } = req.body || {};
  const user = db
    .prepare("SELECT * FROM users WHERE name = ? COLLATE NOCASE AND role IN ('admin','manager') AND active = 1 AND password_hash IS NOT NULL")
    .get((name || '').trim());
  if (!user || !verifyPassword(password || '', user.password_hash)) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  clearAttempts(req.ip);
  const token = randomToken();
  const now = Date.now();
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(token, user.id, now, now + SESSION_MS);
  setSessionCookie(res, token);
  res.json({ id: user.id, name: user.name, role: user.role, recovery_set: !!user.recovery_hash });
});

app.post('/api/logout', (req, res) => {
  const token = parseCookies(req).st_session;
  if (token) db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  clearSessionCookie(res);
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const u = currentUser(req);
  if (!u) return res.status(401).json({ error: 'Not authenticated' });
  const row = db.prepare('SELECT recovery_hash FROM users WHERE id = ?').get(u.id);
  const office = u.office_id ? db.prepare('SELECT name FROM offices WHERE id = ?').get(u.office_id) : null;
  res.json({ ...u, office: office ? office.name : null, recovery_set: !!(row && row.recovery_hash) });
});

// Forgot-password: reset using the saved recovery code. Rotates the code and
// invalidates existing sessions.
app.post('/api/recover', (req, res) => {
  if (tooMany(req.ip)) return res.status(429).json({ error: 'Too many attempts. Wait a few minutes and try again.' });
  const { name, code, new_password } = req.body || {};
  if (!new_password || String(new_password).length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  }
  const user = db
    .prepare("SELECT * FROM users WHERE name = ? COLLATE NOCASE AND role IN ('admin','manager') AND active = 1")
    .get((name || '').trim());
  const codeUpper = String(code || '').trim().toUpperCase();
  if (!user || !user.recovery_hash || !verifyPassword(codeUpper, user.recovery_hash)) {
    return res.status(401).json({ error: 'Username or recovery code is incorrect.' });
  }
  clearAttempts(req.ip);
  const newCode = generateRecoveryCode();
  db.prepare('UPDATE users SET password_hash = ?, recovery_hash = ? WHERE id = ?')
    .run(hashPassword(new_password), hashPassword(newCode), user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  res.json({ ok: true, recovery_code: newCode });
});

// ===========================================================================
// Everything below requires a valid admin session.
// ===========================================================================
app.use('/api', requireAuth);

// --- account (self-service password & recovery) ----------------------------

app.get('/api/account', (req, res) => {
  const u = db.prepare('SELECT name, recovery_hash FROM users WHERE id = ?').get(req.user.id);
  res.json({ name: u.name, recovery_set: !!u.recovery_hash });
});

app.post('/api/account/password', (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (!new_password || String(new_password).length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  }
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  if (!verifyPassword(current_password || '', user.password_hash)) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(new_password), user.id);
  res.json({ ok: true });
});

app.post('/api/account/recovery-code', (req, res) => {
  const code = generateRecoveryCode();
  db.prepare('UPDATE users SET recovery_hash = ? WHERE id = ?').run(hashPassword(code), req.user.id);
  res.json({ recovery_code: code });
});

// --- barcode lookup (receiving) --------------------------------------------

app.get('/api/lookup/:barcode', async (req, res) => {
  const barcode = req.params.barcode.trim();
  const q = itemSelect(officeFor(req, true));
  const existing = db.prepare(`${q.sql} WHERE i.barcode = @barcode`).get({ ...q.params, barcode });
  if (existing) return res.json({ found: 'local', item: itemWithLabels(existing) });
  try {
    const product = await lookup(barcode, {
      provider: getSetting('barcode_provider', 'upcitemdb'),
      apiKey: getSetting('barcode_api_key', ''),
    });
    if (product && product.name) return res.json({ found: 'external', product });
    return res.json({ found: 'none' });
  } catch (err) {
    return res.json({ found: 'error', error: cleanDbError(err) });
  }
});

// --- items -----------------------------------------------------------------

app.get('/api/items', (req, res) => {
  const includeInactive = req.query.include_inactive === '1';
  const office = officeFor(req, false);
  const q = itemSelect(office);
  const rows = db
    .prepare(`${q.sql} ${includeInactive ? '' : 'WHERE i.active = 1'} ORDER BY i.name COLLATE NOCASE`)
    .all(q.params);
  if (office) return res.json(rows.map(itemWithLabels));
  // All offices: attach the per-office breakdown; low if any office is low.
  const by = stockBreakdown();
  res.json(rows.map((r) => {
    const stock = by[r.id] || [];
    return { ...r, stock, low: stock.some((s) => s.low) };
  }));
});

// Suggest the next auto-generated in-house barcode (STK-#####) for stock that
// has no manufacturer barcode. Uniqueness is guaranteed by scanning existing.
function nextAutoBarcode() {
  const rows = db.prepare("SELECT barcode FROM items WHERE barcode LIKE 'STK-%'").all();
  let max = 0;
  for (const r of rows) {
    const m = /^STK-(\d+)$/.exec(r.barcode || '');
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return 'STK-' + String(max + 1).padStart(5, '0');
}
app.get('/api/items/next-barcode', (req, res) => {
  res.json({ barcode: nextAutoBarcode() });
});

app.post('/api/items', (req, res) => {
  const b = req.body || {};
  if (!b.name) return res.status(400).json({ error: 'Name is required' });
  let t, pk;
  try { t = cleanTracking(b); pk = cleanPacking(b); } catch (e) { return res.status(400).json({ error: e.message }); }
  const track_by = t.track_by || 'count';
  const weighed = track_by === 'weight';
  const tidy = (v) => (weighed ? round2(Number(v) || 0) : Math.round(Number(v) || 0));
  const startQty = Math.max(0, tidy(b.quantity));
  const startLow = Math.max(0, tidy(b.low_stock_threshold));
  try {
    const info = db
      .prepare(
        `INSERT INTO items (barcode, name, brand, category_id, unit_id, location_id, image_url, quantity, low_stock_threshold, notes,
                            track_by, weight_unit, pack_size, ask_quantity, per_pack, pack_unit_id)
         VALUES (@barcode, @name, @brand, @category_id, @unit_id, @location_id, @image_url, @quantity, @low_stock_threshold, @notes,
                 @track_by, @weight_unit, @pack_size, @ask_quantity, @per_pack, @pack_unit_id)`
      )
      .run({
        barcode: b.barcode || null,
        name: b.name,
        brand: b.brand || null,
        category_id: b.category_id || null,
        unit_id: b.unit_id || null,
        location_id: b.location_id || null,
        image_url: b.image_url || null,
        quantity: startQty,
        low_stock_threshold: startLow,
        notes: b.notes || null,
        track_by,
        weight_unit: weighed ? (t.weight_unit || 'lb') : null,
        pack_size: weighed ? (t.pack_size || null) : null,
        ask_quantity: !weighed && b.ask_quantity ? 1 : 0,
        per_pack: !weighed ? (pk.per_pack || null) : null,
        pack_unit_id: !weighed && pk.per_pack ? (pk.pack_unit_id || null) : null,
      });
    const itemId = Number(info.lastInsertRowid);
    const office = officeFor(req, true);
    db.prepare(
      'INSERT OR REPLACE INTO item_stock (item_id, office_id, quantity, low_stock_threshold, location_id) VALUES (?, ?, ?, ?, ?)'
    ).run(itemId, office, startQty, startLow, b.location_id || null);
    const row = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
    res.status(201).json(itemWithLabels(row));
  } catch (err) {
    res.status(400).json({ error: cleanDbError(err) });
  }
});

// Low-stock level and stock room are per office. In single-office mode (or
// when the admin is viewing one office) they're written to that office's stock
// row; the item-level copy is the default used when a new office is added.
// Switching an item between counted and weighed. With convert_stock, every
// office's on-hand amount and low-stock level is converted using the weight
// per package (2 pails x 16 lb = 32 lb), and an adjustment is logged per
// office so the change shows in the activity log.
function switchTracking(before, after, convert, userId) {
  const toWeight = after.track_by === 'weight';
  const pack = after.pack_size;
  if (convert && !pack) throw new Error('Enter the weight per package to convert the stock on hand');
  const pkgName = (db.prepare('SELECT name FROM units WHERE id = ?').get(after.unit_id) || {}).name || 'package';
  const conv = (n) => {
    if (!convert) return toWeight ? round2(n) : Math.round(n);
    return toWeight ? round2(n * pack) : Math.round(n / pack);
  };
  const rows = db.prepare('SELECT office_id, quantity, low_stock_threshold FROM item_stock WHERE item_id = ?').all(before.id);
  const upd = db.prepare('UPDATE item_stock SET quantity = ?, low_stock_threshold = ? WHERE item_id = ? AND office_id = ?');
  const log = db.prepare(
    "INSERT INTO transactions (item_id, user_id, office_id, type, quantity, note, unit_label) VALUES (?, ?, ?, 'adjustment', ?, ?, ?)"
  );
  const wu = after.weight_unit || 'lb';
  for (const r of rows) {
    const q = conv(r.quantity);
    upd.run(q, conv(r.low_stock_threshold), before.id, r.office_id);
    if (r.quantity === 0 && q === 0) continue;
    const was = toWeight ? `${r.quantity} ${pkgName}` : `${r.quantity} ${before.weight_unit || 'lb'}`;
    const now = toWeight ? `${q} ${wu}` : `${q} ${pkgName}`;
    const how = toWeight ? 'Switched to tracking by weight' : 'Switched to tracking by count';
    log.run(before.id, userId || null, r.office_id, q, `${how}: ${was} = ${now}.`, toWeight ? wu : null);
  }
  db.prepare('UPDATE items SET low_stock_threshold = ? WHERE id = ?').run(conv(before.low_stock_threshold), before.id);
  syncItemTotal(before.id);
}

// Changing a weighed item's unit (lb to oz, say) converts what's on hand so
// the physical amount stays the same, and logs it per office.
const GRAMS = { lb: 453.59237, oz: 28.349523125, kg: 1000, g: 1 };
function changeWeightUnit(before, after, packSent, userId) {
  const from = before.weight_unit || 'lb';
  const to = after.weight_unit || 'lb';
  const f = GRAMS[from] / GRAMS[to];
  const rows = db.prepare('SELECT office_id, quantity, low_stock_threshold FROM item_stock WHERE item_id = ?').all(before.id);
  const upd = db.prepare('UPDATE item_stock SET quantity = ?, low_stock_threshold = ? WHERE item_id = ? AND office_id = ?');
  const log = db.prepare(
    "INSERT INTO transactions (item_id, user_id, office_id, type, quantity, note, unit_label) VALUES (?, ?, ?, 'adjustment', ?, ?, ?)"
  );
  for (const r of rows) {
    const q = round2(r.quantity * f);
    upd.run(q, round2(r.low_stock_threshold * f), before.id, r.office_id);
    if (r.quantity === 0) continue;
    log.run(before.id, userId || null, r.office_id, q, `Weight unit changed: ${r.quantity} ${from} = ${q} ${to}.`, to);
  }
  db.prepare('UPDATE items SET low_stock_threshold = ? WHERE id = ?').run(round2(before.low_stock_threshold * f), before.id);
  // Package weight converts too, unless a new one was sent with this change.
  if (!packSent && before.pack_size) {
    db.prepare('UPDATE items SET pack_size = ? WHERE id = ?').run(round2(before.pack_size * f), before.id);
  }
  syncItemTotal(before.id);
}

const updateItem = db.transaction((id, b, office, tracking, userId) => {
  const fields = ['barcode', 'name', 'brand', 'category_id', 'unit_id', 'image_url', 'notes', 'active', 'ask_quantity'];
  const perOffice = ['low_stock_threshold', 'location_id'];
  const before = db.prepare('SELECT * FROM items WHERE id = ?').get(id);
  tracking = tracking || {};
  const after = { ...before, ...tracking };
  if ('unit_id' in b) after.unit_id = b.unit_id;
  if (after.track_by === 'weight' && !after.weight_unit) { after.weight_unit = 'lb'; tracking.weight_unit = 'lb'; }
  // "Ask how many at the kiosk" is a yes/no for counted items (weighed items always ask).
  if ('ask_quantity' in b) b = { ...b, ask_quantity: b.ask_quantity && after.track_by !== 'weight' ? 1 : 0 };
  // Thresholds follow the item's (new) tracking: hundredths for weight, whole for count.
  if ('low_stock_threshold' in b) {
    const n = Math.max(0, Number(b.low_stock_threshold) || 0);
    b = { ...b, low_stock_threshold: after.track_by === 'weight' ? round2(n) : Math.round(n) };
  }
  if (after.track_by !== before.track_by) switchTracking(before, after, !!b.convert_stock, userId);
  else if (after.track_by === 'weight' && (after.weight_unit || 'lb') !== (before.weight_unit || 'lb')) {
    const packSent = 'pack_size' in tracking && tracking.pack_size !== before.pack_size;
    changeWeightUnit(before, after, packSent, userId);
    if (!packSent) delete tracking.pack_size; // keep the converted package weight
  }
  const sets = [];
  const params = { id };
  for (const f of fields) if (f in b) { sets.push(`${f} = @${f}`); params[f] = b[f]; }
  for (const [k, v] of Object.entries(tracking)) { sets.push(`${k} = @${k}`); params[k] = v; }
  if (!office || !multiOffice()) {
    // item-level default (and legacy column): only from single-office / all view
    for (const f of perOffice) if (f in b) { sets.push(`${f} = @${f}`); params[f] = b[f]; }
  }
  if (sets.length) {
    sets.push("updated_at = datetime('now')");
    db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = @id`).run(params);
  }
  if (office && perOffice.some((f) => f in b)) {
    ensureStock(id, office);
    const s2 = []; const p2 = { id, office };
    for (const f of perOffice) if (f in b) { s2.push(`${f} = @${f}`); p2[f] = b[f]; }
    db.prepare(`UPDATE item_stock SET ${s2.join(', ')} WHERE item_id = @id AND office_id = @office`).run(p2);
  }
  return sets.length > 0 || perOffice.some((f) => f in b);
});

app.patch('/api/items/:id', (req, res) => {
  const b = req.body || {};
  if (!db.prepare('SELECT 1 FROM items WHERE id = ?').get(req.params.id)) {
    return res.status(404).json({ error: 'Item not found' });
  }
  let tracking;
  try { tracking = { ...cleanTracking(b), ...cleanPacking(b) }; } catch (e) { return res.status(400).json({ error: e.message }); }
  // per-office fields go to the chosen office (main in single-office mode)
  const office = officeFor(req, false) || (multiOffice() ? null : mainOfficeId());
  try {
    if (!updateItem(Number(req.params.id), b, office, tracking, req.user.id)) return res.status(400).json({ error: 'Nothing to update' });
    const row = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
    res.json(itemWithLabels(row));
  } catch (err) {
    res.status(400).json({ error: cleanDbError(err) });
  }
});

// Manual stock adjustment: set the on-hand count to a corrected value and log
// why (physical recount, breakage, etc.). Recorded as an 'adjustment' movement.
const applyAdjustment = db.transaction((itemId, userId, newCount, note, officeId) => {
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
  if (!item) throw new Error('Item not found');
  newCount = cleanAmount(item, newCount, true);
  const office = officeId || mainOfficeId();
  ensureStock(itemId, office);
  const was = db.prepare('SELECT quantity FROM item_stock WHERE item_id = ? AND office_id = ?').get(itemId, office).quantity;
  db.prepare('UPDATE item_stock SET quantity = ? WHERE item_id = ? AND office_id = ?').run(newCount, itemId, office);
  syncItemTotal(itemId);
  const fullNote = `Set to ${fmtAmount(item, newCount)} (was ${fmtAmount(item, was)}).` + (note ? ' ' + note : '');
  db.prepare('INSERT INTO transactions (item_id, user_id, office_id, type, quantity, note, unit_label) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(itemId, userId, office, 'adjustment', newCount, fullNote, unitLabelFor(item));
  return { quantity: newCount, was, unit_label: unitLabelFor(item) };
});
app.post('/api/items/:id/adjust', (req, res) => {
  const b = req.body || {};
  if (b.count === '' || b.count == null || !Number.isFinite(Number(b.count)) || Number(b.count) < 0) {
    return res.status(400).json({ error: 'Enter an amount of 0 or more.' });
  }
  try {
    res.json(applyAdjustment(Number(req.params.id), req.user.id, Number(b.count), (b.note || '').trim(), officeFor(req, true)));
  } catch (err) {
    res.status(400).json({ error: cleanDbError(err) });
  }
});

// Per-office stock rows for one item (every office, including zero rows).
app.get('/api/items/:id/stock', (req, res) => {
  res.json(db.prepare(
    `SELECT o.id AS office_id, o.name AS office, o.active,
            COALESCE(s.quantity, 0) AS quantity,
            COALESCE(s.low_stock_threshold, i.low_stock_threshold) AS low_stock_threshold,
            s.location_id
     FROM offices o
     JOIN items i ON i.id = @id
     LEFT JOIN item_stock s ON s.office_id = o.id AND s.item_id = i.id
     ORDER BY o.is_main DESC, o.sort_order, o.name`
  ).all({ id: Number(req.params.id) }));
});

// Move stock from one office to another. Logged as a transfer_out at the
// sending office and a transfer_in at the receiving office.
const applyTransfer = db.transaction((itemId, userId, from, to, qty, note) => {
  const n = (note ? note + ' ' : '');
  const fromName = db.prepare('SELECT name FROM offices WHERE id = ?').get(from).name;
  const toName = db.prepare('SELECT name FROM offices WHERE id = ?').get(to).name;
  const out = applyMovement(itemId, userId, 'transfer_out', qty, `${n}To ${toName}`.trim(), from);
  const inn = applyMovement(itemId, userId, 'transfer_in', qty, `${n}From ${fromName}`.trim(), to);
  return { from_quantity: out.quantity, to_quantity: inn.quantity };
});
app.post('/api/items/:id/transfer', (req, res) => {
  const b = req.body || {};
  const from = Number(b.from_office_id);
  const to = Number(b.to_office_id);
  const qty = Number(b.quantity);
  if (!multiOffice()) return res.status(400).json({ error: 'Turn on multi-office setup to transfer stock' });
  if (!officeExists(from) || !officeExists(to)) return res.status(400).json({ error: 'Pick both offices' });
  if (from === to) return res.status(400).json({ error: 'Pick two different offices' });
  if (isManager(req) && from !== req.user.office_id) {
    return res.status(403).json({ error: 'You can only transfer stock out of your own office' });
  }
  if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'Enter an amount greater than 0' });
  try {
    res.json(applyTransfer(Number(req.params.id), req.user.id, from, to, qty, (b.note || '').trim()));
  } catch (err) {
    res.status(400).json({ error: cleanDbError(err) });
  }
});

// Full inventory export as CSV (includes inactive items, flagged).
// Weighed items show their weight unit (lb...) in the Unit column.
function csvUnit(r) { return isWeighed(r) ? (r.weight_unit || 'lb') : r.unit; }
function csvTracking(r) {
  return isWeighed(r) ? ['Weight', r.unit || '', r.pack_size ? `${r.pack_size} ${r.weight_unit || 'lb'}` : ''] : ['Count', '', ''];
}
app.get('/api/items.csv', (req, res) => {
  const office = officeFor(req, false);
  const q = itemSelect(office);
  const rows = db.prepare(`${q.sql} ORDER BY i.name COLLATE NOCASE`).all(q.params);
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  let header, lines;
  if (office) {
    header = ['Name', 'Brand', 'Category', 'Location', 'Unit', 'Quantity', 'Low stock at', 'Barcode', 'Active', 'Tracked by', 'Package', 'Weight per package'];
    lines = [header.join(',')];
    for (const r of rows) {
      lines.push([r.name, r.brand, r.category, r.location, csvUnit(r), r.quantity, r.low_stock_threshold, r.barcode, r.active ? 'Yes' : 'No']
        .concat(csvTracking(r)).map(esc).join(','));
    }
  } else {
    // All offices: total plus one column per office.
    const offices = db.prepare('SELECT id, name FROM offices WHERE active = 1 ORDER BY is_main DESC, sort_order, name').all();
    const by = stockBreakdown();
    header = ['Name', 'Brand', 'Category', 'Unit', 'Total quantity'].concat(offices.map((o) => o.name),
      ['Barcode', 'Active', 'Tracked by', 'Package', 'Weight per package']);
    lines = [header.map(esc).join(',')];
    for (const r of rows) {
      const st = by[r.id] || [];
      const per = offices.map((o) => { const x = st.find((s) => s.office_id === o.id); return x ? x.quantity : 0; });
      lines.push([r.name, r.brand, r.category, csvUnit(r), r.quantity].concat(per, [r.barcode, r.active ? 'Yes' : 'No'], csvTracking(r))
        .map(esc).join(','));
    }
  }
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="allokis_inventory_${stamp}.csv"`);
  res.send(lines.join('\r\n'));
});

// Activity log with optional filters: from/to (UTC ISO instants, like the
// reports), type, user_id, office_id.
app.get('/api/transactions', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 5000);
  const where = [];
  const p = { limit };
  if (req.query.from) { where.push('t.created_at >= @from'); p.from = toStamp(req.query.from, '1970-01-01 00:00:00'); }
  if (req.query.to) { where.push('t.created_at < @to'); p.to = toStamp(req.query.to, '9999-12-31 00:00:00'); }
  if (req.query.type && DIRECTION.hasOwnProperty(req.query.type)) { where.push('t.type = @type'); p.type = req.query.type; }
  if (req.query.type === 'transfer') where.push("t.type IN ('transfer_in','transfer_out')");
  if (req.query.user_id) { where.push('t.user_id = @user'); p.user = Number(req.query.user_id); }
  const office = officeFor(req, false);
  if (office && multiOffice()) { where.push('t.office_id = @office'); p.office = office; }
  const rows = db
    .prepare(
      `SELECT t.*, i.name AS item_name, i.barcode AS item_barcode, u.name AS user_name, o.name AS office_name
       FROM transactions t
       LEFT JOIN items i ON i.id = t.item_id
       LEFT JOIN users u ON u.id = t.user_id
       LEFT JOIN offices o ON o.id = t.office_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY t.created_at DESC, t.id DESC
       LIMIT @limit`
    )
    .all(p);
  res.json(rows);
});

// --- users / techs ---------------------------------------------------------

// Roles: admin (whole console), manager (console for their home office only)
// and tech (kiosk only). Admins and managers sign in with their name and a
// password an admin sets for them; techs never get a password.
const USER_COLS = `SELECT u.id, u.name, u.role, u.badge_barcode, u.active, u.created_at, u.office_id, o.name AS office,
    CASE WHEN u.password_hash IS NOT NULL THEN 1 ELSE 0 END AS has_password
  FROM users u LEFT JOIN offices o ON o.id = u.office_id`;
app.get('/api/users', (req, res) => {
  const mine = isManager(req) && multiOffice();
  res.json(db.prepare(`${USER_COLS} ${mine ? 'WHERE u.office_id = @office' : ''} ORDER BY u.name COLLATE NOCASE`)
    .all(mine ? { office: req.user.office_id } : {}));
});

// New badges: TECH- plus 6 random characters (older 4-character badges keep working).
function randomBadge() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let tries = 0; tries < 20; tries++) {
    const code = 'TECH-' + Array.from({ length: 6 }, () => chars[crypto.randomInt(chars.length)]).join('');
    if (!db.prepare('SELECT 1 FROM users WHERE badge_barcode = ?').get(code)) return code;
  }
  throw new Error('Could not make a unique badge. Try again.');
}
function activeAdminCount(exceptId) {
  return db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND password_hash IS NOT NULL AND id != ?")
    .get(exceptId || 0).n;
}
// Two console users can't share a sign-in name (names are matched ignoring case).
function consoleNameTaken(name, exceptId) {
  return !!db.prepare(
    "SELECT 1 FROM users WHERE name = ? COLLATE NOCASE AND role IN ('admin','manager') AND id != ?"
  ).get(String(name || '').trim(), exceptId || 0);
}
function checkPassword(pw) {
  if (!pw || String(pw).length < 8) throw new Error('Passwords must be at least 8 characters.');
  if (String(pw).length > 200) throw new Error('That password is too long.');
  return String(pw);
}

app.post('/api/users', (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Name is required' });
  let role = ROLES.includes(b.role) ? b.role : 'tech';
  let office = b.office_id && officeExists(Number(b.office_id)) ? Number(b.office_id) : mainOfficeId();
  if (isManager(req)) {
    if (role !== 'tech') return res.status(403).json({ error: 'Office managers can add techs only.' });
    office = req.user.office_id || mainOfficeId();
  }
  let pwHash = null;
  try {
    if (CONSOLE_ROLES.includes(role)) {
      if (consoleNameTaken(name)) throw new Error('Someone who signs in to the console already uses that name.');
      pwHash = hashPassword(checkPassword(b.password));
    }
    const badge = (b.badge_barcode || randomBadge()).toUpperCase();
    const info = db
      .prepare('INSERT INTO users (name, role, badge_barcode, office_id, password_hash) VALUES (?, ?, ?, ?, ?)')
      .run(name, role, badge, office, pwHash);
    res.status(201).json(db.prepare(`${USER_COLS} WHERE u.id = ?`).get(info.lastInsertRowid));
  } catch (err) {
    res.status(400).json({ error: cleanDbError(err) });
  }
});

app.patch('/api/users/:id', (req, res) => {
  const b = { ...(req.body || {}) };
  const id = Number(req.params.id);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  const fields = ['name', 'role', 'badge_barcode', 'active', 'office_id'];
  if ('office_id' in b && !officeExists(Number(b.office_id))) return res.status(400).json({ error: 'Unknown office' });
  if ('role' in b && !ROLES.includes(b.role)) return res.status(400).json({ error: 'Unknown role' });
  if ('active' in b) b.active = b.active ? 1 : 0;
  if ('name' in b) {
    b.name = String(b.name || '').trim();
    if (!b.name) return res.status(400).json({ error: 'Name is required' });
  }
  if ('badge_barcode' in b) b.badge_barcode = b.badge_barcode ? String(b.badge_barcode).trim().toUpperCase() : null;
  const newRole = 'role' in b ? b.role : target.role;
  if (isManager(req)) {
    if (target.role !== 'tech' || newRole !== 'tech') return res.status(403).json({ error: 'Office managers can edit techs only.' });
    if (multiOffice() && target.office_id !== req.user.office_id) return res.status(403).json({ error: 'That tech is at another office.' });
    if ('office_id' in b && Number(b.office_id) !== req.user.office_id && multiOffice()) {
      return res.status(403).json({ error: 'You can only keep techs at your own office.' });
    }
  }
  const leavingAdmin = target.role === 'admin' && target.active && (newRole !== 'admin' || ('active' in b && !b.active));
  if (id === req.user.id && (newRole !== target.role || ('active' in b && !b.active))) {
    return res.status(400).json({ error: "You can't change your own role or deactivate yourself." });
  }
  if (leavingAdmin && target.password_hash && activeAdminCount(id) === 0) {
    return res.status(400).json({ error: 'Allokis needs at least one active admin who can sign in.' });
  }
  const nextName = 'name' in b ? b.name : target.name;
  if (CONSOLE_ROLES.includes(newRole) && consoleNameTaken(nextName, id)) {
    return res.status(400).json({ error: 'Someone who signs in to the console already uses that name.' });
  }
  const sets = [];
  const params = { id };
  for (const f of fields) if (f in b) { sets.push(`${f} = @${f}`); params[f] = b[f]; }
  // Becoming a tech removes console access entirely.
  if (newRole === 'tech' && target.role !== 'tech') sets.push('password_hash = NULL', 'recovery_hash = NULL');
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  try {
    db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = @id`).run(params);
    if (newRole !== target.role || ('active' in b && !b.active)) endSessions(id);
    res.json(db.prepare(`${USER_COLS} WHERE u.id = ?`).get(id));
  } catch (err) {
    res.status(400).json({ error: cleanDbError(err) });
  }
});

// Admins set (or reset) the console password for an admin or office manager.
app.post('/api/users/:id/password', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const target = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  if (!CONSOLE_ROLES.includes(target.role)) return res.status(400).json({ error: 'Techs use their badge and have no password. Make them an admin or office manager first.' });
  if (id === req.user.id) return res.status(400).json({ error: 'Change your own password under Account & security.' });
  try {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(checkPassword((req.body || {}).password)), id);
    endSessions(id);
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: cleanDbError(err) });
  }
});

// --- categories & units ----------------------------------------------------

app.get('/api/categories', (req, res) => {
  res.json(db.prepare('SELECT * FROM categories ORDER BY sort_order, name').all());
});
app.post('/api/categories', (req, res) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Name is required' });
  try {
    const info = db.prepare('INSERT INTO categories (name) VALUES (?)').run(name);
    res.status(201).json(db.prepare('SELECT * FROM categories WHERE id = ?').get(info.lastInsertRowid));
  } catch (err) { res.status(400).json({ error: cleanDbError(err) }); }
});

app.get('/api/units', (req, res) => {
  res.json(db.prepare('SELECT * FROM units ORDER BY name').all());
});
app.post('/api/units', (req, res) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Name is required' });
  try {
    const info = db.prepare('INSERT INTO units (name) VALUES (?)').run(name);
    res.status(201).json(db.prepare('SELECT * FROM units WHERE id = ?').get(info.lastInsertRowid));
  } catch (err) { res.status(400).json({ error: cleanDbError(err) }); }
});

// Stock rooms. Each belongs to an office; the list includes office_id so the
// admin UI can filter per office.
app.get('/api/locations', (req, res) => {
  res.json(db.prepare(
    `SELECT l.*, o.name AS office FROM locations l LEFT JOIN offices o ON o.id = l.office_id
     ORDER BY o.is_main DESC, o.name, l.sort_order, l.name`
  ).all());
});
app.post('/api/locations', (req, res) => {
  const { name } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Name is required' });
  const office = officeFor(req, true);
  try {
    const info = db.prepare('INSERT INTO locations (name, office_id) VALUES (?, ?)').run(name, office);
    res.status(201).json(db.prepare('SELECT * FROM locations WHERE id = ?').get(info.lastInsertRowid));
  } catch (err) { res.status(400).json({ error: cleanDbError(err) }); }
});

// --- offices ---------------------------------------------------------------

const OFFICE_FIELDS = ['name', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'phone', 'email', 'manager', 'license_no', 'notes', 'active'];
function cleanOffice(b) {
  const out = {};
  for (const f of OFFICE_FIELDS) {
    if (!(f in b)) continue;
    if (f === 'active') { out.active = b.active ? 1 : 0; continue; }
    const v = b[f] == null ? '' : String(b[f]).trim();
    if (v.length > 300) throw new Error('One of the office fields is too long');
    out[f] = v || null;
  }
  if ('email' in out && out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email)) {
    throw new Error("That email address doesn't look right");
  }
  return out;
}
app.get('/api/offices', (req, res) => {
  const rows = db.prepare(
    `SELECT o.*,
       (SELECT COUNT(*) FROM users u WHERE u.office_id = o.id AND u.active = 1) AS tech_count,
       (SELECT COALESCE(SUM(s.quantity),0) FROM item_stock s JOIN items i ON i.id = s.item_id
          WHERE s.office_id = o.id AND i.track_by != 'weight') AS units_on_hand,
       (SELECT COUNT(*) FROM item_stock s WHERE s.office_id = o.id AND s.quantity > 0) AS stocked_items
     FROM offices o ORDER BY o.is_main DESC, o.sort_order, o.name`
  ).all();
  res.json({ enabled: multiOffice(), offices: rows });
});
app.post('/api/offices', requireAdmin, (req, res) => {
  let o;
  try { o = cleanOffice(req.body || {}); } catch (e) { return res.status(400).json({ error: e.message }); }
  if (!o.name) return res.status(400).json({ error: 'Office name is required' });
  try {
    const cols = Object.keys(o);
    const info = db.prepare(`INSERT INTO offices (${cols.join(', ')}) VALUES (${cols.map((c) => '@' + c).join(', ')})`).run(o);
    res.status(201).json(db.prepare('SELECT * FROM offices WHERE id = ?').get(info.lastInsertRowid));
  } catch (err) { res.status(400).json({ error: cleanDbError(err) }); }
});
app.patch('/api/offices/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const cur = db.prepare('SELECT * FROM offices WHERE id = ?').get(id);
  if (!cur) return res.status(404).json({ error: 'Office not found' });
  let o;
  try { o = cleanOffice(req.body || {}); } catch (e) { return res.status(400).json({ error: e.message }); }
  if ('name' in o && !o.name) return res.status(400).json({ error: 'Office name is required' });
  if (cur.is_main && o.active === 0) return res.status(400).json({ error: "The main office can't be deactivated" });
  try {
    const setMain = req.body && req.body.is_main === true && !cur.is_main;
    const run = db.transaction(() => {
      const cols = Object.keys(o);
      if (cols.length) db.prepare(`UPDATE offices SET ${cols.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...o, id });
      if (setMain) {
        db.prepare('UPDATE offices SET is_main = 0').run();
        db.prepare('UPDATE offices SET is_main = 1, active = 1 WHERE id = ?').run(id);
      }
    });
    run();
    res.json(db.prepare('SELECT * FROM offices WHERE id = ?').get(id));
  } catch (err) { res.status(400).json({ error: cleanDbError(err) }); }
});

// --- kiosks (pairing management) -------------------------------------------
// Admins see every kiosk; office managers see and pair their own office's.

function kioskRows(req) {
  const mine = isManager(req) && multiOffice();
  return db.prepare(
    `SELECT k.id, k.name, k.office_id, o.name AS office, k.created_at, k.paired_at, k.last_seen_at,
            k.pair_expires_at, (k.token_hash IS NOT NULL) AS paired, u.name AS created_by_name
     FROM kiosks k LEFT JOIN offices o ON o.id = k.office_id LEFT JOIN users u ON u.id = k.created_by
     WHERE k.revoked_at IS NULL ${mine ? 'AND k.office_id = @office' : ''}
     ORDER BY k.name COLLATE NOCASE`
  ).all(mine ? { office: req.user.office_id } : {}).map((k) => ({
    ...k,
    paired: !!k.paired,
    code_active: !!(k.pair_expires_at && k.pair_expires_at > Date.now()),
  }));
}
function kioskForReq(req, id) {
  const k = db.prepare('SELECT * FROM kiosks WHERE id = ? AND revoked_at IS NULL').get(id);
  if (!k) return null;
  if (isManager(req) && multiOffice() && k.office_id !== req.user.office_id) return null;
  return k;
}
function newPairCode(kioskId) {
  const code = generatePairCode();
  db.prepare('UPDATE kiosks SET pair_code_hash = ?, pair_expires_at = ? WHERE id = ?')
    .run(sha256(normPairCode(code)), Date.now() + PAIR_CODE_MS, kioskId);
  return code;
}

app.get('/api/kiosks', (req, res) => {
  res.json({ allow_unpaired: allowUnpaired(), kiosks: kioskRows(req) });
});
// Create a kiosk and get a pairing code to type on the kiosk device.
app.post('/api/kiosks', (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ error: 'Give the kiosk a name, like "Main stock room".' });
  if (name.length > 80) return res.status(400).json({ error: 'That name is too long' });
  let office = null;
  if (multiOffice()) {
    if (isManager(req)) office = req.user.office_id;
    else if (b.office_id && officeExists(Number(b.office_id))) office = Number(b.office_id);
  }
  try {
    const info = db.prepare('INSERT INTO kiosks (name, office_id, created_by) VALUES (?, ?, ?)').run(name, office, req.user.id);
    const id = Number(info.lastInsertRowid);
    const code = newPairCode(id);
    res.status(201).json({ id, name, code, expires_in_minutes: PAIR_CODE_MS / 60000 });
  } catch (err) { res.status(400).json({ error: cleanDbError(err) }); }
});
// A fresh code for an existing kiosk (re-pair a replaced laptop, or a code that expired).
// The old device stops working once the new code is used.
app.post('/api/kiosks/:id/code', (req, res) => {
  const k = kioskForReq(req, Number(req.params.id));
  if (!k) return res.status(404).json({ error: 'Kiosk not found' });
  res.json({ id: k.id, name: k.name, code: newPairCode(k.id), expires_in_minutes: PAIR_CODE_MS / 60000 });
});
app.patch('/api/kiosks/:id', (req, res) => {
  const k = kioskForReq(req, Number(req.params.id));
  if (!k) return res.status(404).json({ error: 'Kiosk not found' });
  const b = req.body || {};
  const sets = []; const p = { id: k.id };
  if ('name' in b) {
    const name = String(b.name || '').trim();
    if (!name || name.length > 80) return res.status(400).json({ error: 'Enter a kiosk name' });
    sets.push('name = @name'); p.name = name;
  }
  if ('office_id' in b && !isManager(req)) {
    if (b.office_id != null && b.office_id !== '' && !officeExists(Number(b.office_id))) return res.status(400).json({ error: 'Unknown office' });
    sets.push('office_id = @office_id'); p.office_id = b.office_id ? Number(b.office_id) : null;
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to update' });
  db.prepare(`UPDATE kiosks SET ${sets.join(', ')} WHERE id = @id`).run(p);
  res.json({ ok: true });
});
// Unpair: the device stops working at once and needs a new code to come back.
app.post('/api/kiosks/:id/revoke', (req, res) => {
  const k = kioskForReq(req, Number(req.params.id));
  if (!k) return res.status(404).json({ error: 'Kiosk not found' });
  db.prepare("UPDATE kiosks SET revoked_at = datetime('now'), token_hash = NULL, pair_code_hash = NULL, pair_expires_at = NULL WHERE id = ?").run(k.id);
  res.json({ ok: true });
});

// --- stock counts (stocktake) -------------------------------------------------
// Start a count for one office (everything, one category, or one room), enter
// what's actually on the shelf, review the differences, and apply them as
// adjustments in one go. Each line remembers what Allokis expected at the
// moment it was counted, so kiosk scans during a long count don't skew it:
// applying sets on hand to (on hand now) + (counted - expected).

function countForReq(req, id) {
  const c = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(id);
  if (!c) return null;
  if (isManager(req) && multiOffice() && c.office_id !== req.user.office_id) return null;
  return c;
}
function countSummary(c) {
  if (!c) return null;
  const t = db.prepare(
    `SELECT COUNT(*) AS lines, SUM(CASE WHEN counted IS NOT NULL THEN 1 ELSE 0 END) AS counted,
            SUM(CASE WHEN counted IS NOT NULL AND ROUND(counted - expected, 2) != 0 THEN 1 ELSE 0 END) AS differences
     FROM stock_count_lines WHERE count_id = ?`
  ).get(c.id);
  const who = (id) => (id ? (db.prepare('SELECT name FROM users WHERE id = ?').get(id) || {}).name || null : null);
  const office = c.office_id ? (db.prepare('SELECT name FROM offices WHERE id = ?').get(c.office_id) || {}).name : null;
  return {
    ...c, office, created_by_name: who(c.created_by), closed_by_name: who(c.closed_by),
    lines: t.lines || 0, counted: t.counted || 0, differences: t.differences || 0,
  };
}
function countLines(c) {
  return db.prepare(
    `SELECT l.item_id, l.expected, l.counted, l.counted_at, cu.name AS counted_by_name,
            i.name, i.brand, i.barcode, i.image_url, i.track_by, i.weight_unit, i.pack_size, i.active,
            un.name AS unit, cat.name AS category, loc.name AS location,
            COALESCE(s.quantity, 0) AS on_hand
     FROM stock_count_lines l
     JOIN items i ON i.id = l.item_id
     LEFT JOIN item_stock s ON s.item_id = l.item_id AND s.office_id = @office
     LEFT JOIN units un ON un.id = i.unit_id
     LEFT JOIN categories cat ON cat.id = i.category_id
     LEFT JOIN locations loc ON loc.id = s.location_id
     LEFT JOIN users cu ON cu.id = l.counted_by
     WHERE l.count_id = @id
     ORDER BY (loc.name IS NULL), loc.name COLLATE NOCASE, i.name COLLATE NOCASE`
  ).all({ id: c.id, office: c.office_id });
}

app.get('/api/counts', (req, res) => {
  const office = officeFor(req, true);
  const open = db.prepare("SELECT * FROM stock_counts WHERE office_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(office);
  const history = db.prepare("SELECT * FROM stock_counts WHERE office_id = ? AND status != 'open' ORDER BY id DESC LIMIT 15").all(office);
  res.json({
    office_id: office,
    open: open ? { ...countSummary(open), items: countLines(open) } : null,
    history: history.map(countSummary),
  });
});

app.post('/api/counts', (req, res) => {
  const b = req.body || {};
  const office = officeFor(req, true);
  if (db.prepare("SELECT 1 FROM stock_counts WHERE office_id = ? AND status = 'open'").get(office)) {
    return res.status(400).json({ error: 'A count is already open for this office. Finish or cancel it first.' });
  }
  const cat = b.category_id ? db.prepare('SELECT id, name FROM categories WHERE id = ?').get(Number(b.category_id)) : null;
  const loc = b.location_id ? db.prepare('SELECT id, name FROM locations WHERE id = ? AND office_id = ?').get(Number(b.location_id), office) : null;
  if (b.category_id && !cat) return res.status(400).json({ error: 'Unknown category' });
  if (b.location_id && !loc) return res.status(400).json({ error: 'Unknown room for this office' });
  const scope = [cat ? 'Category: ' + cat.name : '', loc ? 'Room: ' + loc.name : ''].filter(Boolean).join(', ') || 'All items';
  const note = String(b.note || '').trim().slice(0, 300) || null;
  try {
    const id = db.transaction(() => {
      const info = db.prepare(
        'INSERT INTO stock_counts (office_id, scope, category_id, location_id, note, created_by) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(office, scope, cat ? cat.id : null, loc ? loc.id : null, note, req.user.id);
      const cid = Number(info.lastInsertRowid);
      const where = ['i.active = 1'];
      const p = { cid, office };
      if (cat) { where.push('i.category_id = @cat'); p.cat = cat.id; }
      if (loc) { where.push('s.location_id = @loc'); p.loc = loc.id; }
      const n = db.prepare(
        `INSERT INTO stock_count_lines (count_id, item_id)
         SELECT @cid, i.id FROM items i LEFT JOIN item_stock s ON s.item_id = i.id AND s.office_id = @office
         WHERE ${where.join(' AND ')}`
      ).run(p).changes;
      if (!n) throw new Error('No active items match. Pick a different category or room.');
      return cid;
    })();
    const c = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(id);
    res.status(201).json({ ...countSummary(c), items: countLines(c) });
  } catch (err) { res.status(400).json({ error: cleanDbError(err) }); }
});

// Record (or clear, with counted: null) the count for one item. Sending no
// `counted` just adds the item to the count (a scanned item outside the scope).
app.put('/api/counts/:id/lines/:itemId', (req, res) => {
  const c = countForReq(req, Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Count not found' });
  if (c.status !== 'open') return res.status(400).json({ error: 'This count is closed' });
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(req.params.itemId));
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const b = req.body || {};
  try {
    db.prepare('INSERT OR IGNORE INTO stock_count_lines (count_id, item_id) VALUES (?, ?)').run(c.id, item.id);
    if ('counted' in b) {
      if (b.counted === null || b.counted === '') {
        db.prepare('UPDATE stock_count_lines SET counted = NULL, expected = NULL, counted_at = NULL, counted_by = NULL WHERE count_id = ? AND item_id = ?')
          .run(c.id, item.id);
      } else {
        const n = cleanAmount(item, b.counted, true);
        ensureStock(item.id, c.office_id);
        const onHand = db.prepare('SELECT quantity FROM item_stock WHERE item_id = ? AND office_id = ?').get(item.id, c.office_id).quantity;
        db.prepare(
          "UPDATE stock_count_lines SET counted = ?, expected = ?, counted_at = datetime('now'), counted_by = ? WHERE count_id = ? AND item_id = ?"
        ).run(n, onHand, req.user.id, c.id, item.id);
      }
    }
    const line = countLines(c).find((l) => l.item_id === item.id);
    res.json({ line, summary: countSummary(c) });
  } catch (err) { res.status(400).json({ error: cleanDbError(err) }); }
});

const applyCount = db.transaction((c, userId, note) => {
  const lines = db.prepare('SELECT * FROM stock_count_lines WHERE count_id = ? AND counted IS NOT NULL').all(c.id);
  const ins = db.prepare(
    "INSERT INTO transactions (item_id, user_id, office_id, type, quantity, note, unit_label) VALUES (?, ?, ?, 'adjustment', ?, ?, ?)"
  );
  let adjusted = 0;
  for (const l of lines) {
    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(l.item_id);
    if (!item) continue;
    const diff = round2(l.counted - l.expected);
    if (diff === 0) continue;
    ensureStock(item.id, c.office_id);
    const now = db.prepare('SELECT quantity FROM item_stock WHERE item_id = ? AND office_id = ?').get(item.id, c.office_id).quantity;
    let next = Math.max(0, round2(now + diff));
    if (!isWeighed(item)) next = Math.round(next);
    db.prepare('UPDATE item_stock SET quantity = ? WHERE item_id = ? AND office_id = ?').run(next, item.id, c.office_id);
    syncItemTotal(item.id);
    const sign = diff > 0 ? '+' : '';
    ins.run(item.id, userId, c.office_id, next,
      `Stock count #${c.id}: counted ${fmtAmount(item, l.counted)}, expected ${fmtAmount(item, l.expected)} (${sign}${fmtAmount(item, diff)}).` +
      (note ? ' ' + note : ''), unitLabelFor(item));
    adjusted++;
  }
  db.prepare("UPDATE stock_counts SET status = 'applied', closed_by = ?, closed_at = datetime('now'), adjusted = ? WHERE id = ?")
    .run(userId, adjusted, c.id);
  return { adjusted, counted: lines.length };
});
app.post('/api/counts/:id/apply', (req, res) => {
  const c = countForReq(req, Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Count not found' });
  if (c.status !== 'open') return res.status(400).json({ error: 'This count is already closed' });
  const note = String((req.body || {}).note || '').trim().slice(0, 300);
  if (!db.prepare('SELECT 1 FROM stock_count_lines WHERE count_id = ? AND counted IS NOT NULL').get(c.id)) {
    return res.status(400).json({ error: 'Nothing has been counted yet.' });
  }
  try {
    res.json(applyCount(c, req.user.id, note));
  } catch (err) { res.status(400).json({ error: cleanDbError(err) }); }
});
app.post('/api/counts/:id/cancel', (req, res) => {
  const c = countForReq(req, Number(req.params.id));
  if (!c) return res.status(404).json({ error: 'Count not found' });
  if (c.status !== 'open') return res.status(400).json({ error: 'This count is already closed' });
  db.prepare("UPDATE stock_counts SET status = 'cancelled', closed_by = ?, closed_at = datetime('now') WHERE id = ?").run(req.user.id, c.id);
  res.json({ ok: true });
});

// --- dashboard -------------------------------------------------------------

// Low-stock rows: one per (item, office) that is at/below its level.
function lowStockRows(office) {
  return db
    .prepare(
      `SELECT i.id, i.name, i.brand, i.barcode, i.image_url, c.name AS category, u.name AS unit,
              i.track_by, i.weight_unit, i.pack_size, i.per_pack, pu.name AS pack_unit,
              s.quantity, s.low_stock_threshold, s.office_id, o.name AS office, l.name AS location
       FROM item_stock s
       JOIN items i ON i.id = s.item_id
       JOIN offices o ON o.id = s.office_id
       LEFT JOIN categories c ON c.id = i.category_id
       LEFT JOIN units u ON u.id = i.unit_id
       LEFT JOIN units pu ON pu.id = i.pack_unit_id
       LEFT JOIN locations l ON l.id = s.location_id
       WHERE i.active = 1 AND o.active = 1 AND s.low_stock_threshold > 0 AND s.quantity <= s.low_stock_threshold
         ${office ? 'AND s.office_id = @office' : ''}
       ORDER BY o.is_main DESC, o.name, (s.quantity * 1.0 / s.low_stock_threshold) ASC, i.name COLLATE NOCASE`
    )
    .all(office ? { office } : {})
    .map((r) => ({ ...r, low: true }));
}

app.get('/api/dashboard', (req, res) => {
  const office = officeFor(req, false);
  const totals = office
    ? db.prepare(
        `SELECT COUNT(*) AS items,
                COALESCE(SUM(CASE WHEN i.track_by = 'weight' THEN 0 ELSE s.quantity END),0) AS units
         FROM items i LEFT JOIN item_stock s ON s.item_id = i.id AND s.office_id = ?
         WHERE i.active = 1`
      ).get(office)
    : db.prepare(
        `SELECT COUNT(*) AS items, COALESCE(SUM(CASE WHEN track_by = 'weight' THEN 0 ELSE quantity END),0) AS units
         FROM items WHERE active = 1`
      ).get();
  const lowStock = lowStockRows(office);
  const recent = db
    .prepare(
      `SELECT t.*, i.name AS item_name, u.name AS user_name, o.name AS office_name
       FROM transactions t
       LEFT JOIN items i ON i.id = t.item_id
       LEFT JOIN users u ON u.id = t.user_id
       LEFT JOIN offices o ON o.id = t.office_id
       ${office && multiOffice() ? 'WHERE t.office_id = @office' : ''}
       ORDER BY t.created_at DESC, t.id DESC LIMIT 10`
    )
    .all(office && multiOffice() ? { office } : {});
  res.json({ totals, lowStock, recent });
});

// --- settings --------------------------------------------------------------

app.get('/api/settings', (req, res) => {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  delete out.barcode_api_key;
  out.has_barcode_api_key = !!getSetting('barcode_api_key', '');
  res.json(out);
});
app.put('/api/settings', requireAdmin, (req, res) => {
  const b = req.body || {};
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(b)) {
    if (!ALLOWED_SETTINGS.has(k)) continue; // ignore unknown keys
    const val = String(v);
    if (k === 'logo_data_url' && !isValidLogoDataUrl(val)) {
      return res.status(400).json({ error: 'Logo must be a PNG, JPG, WebP, or GIF image.' });
    }
    if (k === 'barcode_provider' && !BARCODE_PROVIDERS.includes(val)) {
      return res.status(400).json({ error: 'Unknown barcode provider.' });
    }
    if (k === 'theme_default' && !['light', 'dark'].includes(val)) {
      return res.status(400).json({ error: 'Theme must be light or dark.' });
    }
    if ((k === 'multi_office_enabled' || k === 'label_show_name' || k === 'kiosk_allow_unpaired') && !['0', '1'].includes(val)) {
      return res.status(400).json({ error: 'Invalid on/off value.' });
    }
    if (k === 'label_size' && !LABEL_SIZES.includes(val)) {
      return res.status(400).json({ error: 'Unknown label size.' });
    }
    up.run(k, val);
  }
  res.json({ ok: true });
});

// --- reports (timezone-aware, downloadable) --------------------------------
//
// The client sends `from` and `to` as absolute UTC instants (ISO strings it
// computed from the admin's LOCAL calendar selection), so a "July" report lines
// up with the admin's own July, wherever they are. `tz` is used only to format
// the human-readable timestamps in the CSV.

function toStamp(iso, fallback) {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return fallback;
  return d.toISOString().slice(0, 19).replace('T', ' '); // 'YYYY-MM-DD HH:MM:SS' UTC
}

function reportRows(fromIso, toIso, office) {
  const start = toStamp(fromIso, '1970-01-01 00:00:00');
  const end = toStamp(toIso, '9999-12-31 00:00:00');
  const byOffice = office && multiOffice();
  return db
    .prepare(
      `SELECT t.created_at, t.type, t.quantity, t.note, t.unit_label,
              i.name AS item_name, i.barcode AS item_barcode, un.name AS unit_name,
              c.name AS category, u.name AS user_name, o.name AS office_name
       FROM transactions t
       LEFT JOIN items i ON i.id = t.item_id
       LEFT JOIN units un ON un.id = i.unit_id
       LEFT JOIN categories c ON c.id = i.category_id
       LEFT JOIN users u ON u.id = t.user_id
       LEFT JOIN offices o ON o.id = t.office_id
       WHERE t.created_at >= @start AND t.created_at < @end AND t.undone_at IS NULL
         ${byOffice ? 'AND t.office_id = @office' : ''}
       ORDER BY t.created_at ASC, t.id ASC`
    )
    .all(byOffice ? { start, end, office } : { start, end });
}

function fmtLocal(stamp, tz) {
  const d = new Date(stamp.replace(' ', 'T') + 'Z');
  if (isNaN(d.getTime())) return stamp;
  try {
    return d.toLocaleString('en-US', {
      timeZone: tz || 'UTC',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    });
  } catch (e) {
    return stamp + ' UTC';
  }
}

app.get('/api/report/summary', (req, res) => {
  const rows = reportRows(req.query.from, req.query.to, officeFor(req, false));
  // Counted units and weights are kept apart (adding pails to pounds means
  // nothing): byType holds counted units, byWeight holds per-unit weights.
  const byType = { receive: 0, checkout: 0, return: 0, adjustment: 0, transfer_in: 0, transfer_out: 0 };
  const byWeight = {};
  const byItem = {};
  const byTech = {};
  const add = (obj, k, n) => { obj[k] = round2((obj[k] || 0) + n); };
  for (const r of rows) {
    const wu = r.unit_label || null;
    if (wu) {
      if (['receive', 'checkout', 'return'].includes(r.type)) {
        byWeight[wu] = byWeight[wu] || { receive: 0, checkout: 0, return: 0 };
        add(byWeight[wu], r.type, r.quantity);
      }
    } else {
      byType[r.type] = (byType[r.type] || 0) + r.quantity;
    }
    const name = r.item_name || '(deleted item)';
    const ik = name + '|' + (wu || '');
    // By item: received / taken / returned (adjustments and transfers aren't flows).
    const col = { receive: 'received', checkout: 'taken', return: 'returned' }[r.type];
    if (col) {
      byItem[ik] = byItem[ik] || { item: name, unit_label: wu, received: 0, taken: 0, returned: 0 };
      add(byItem[ik], col, r.quantity);
    }
    if (r.type === 'checkout') {
      const tk = r.user_name || '-';
      byTech[tk] = byTech[tk] || { tech: tk, taken: 0, weight: {} };
      if (wu) add(byTech[tk].weight, wu, r.quantity);
      else byTech[tk].taken += r.quantity;
    }
  }
  const techWeight = (t) => Object.values(t.weight).reduce((a, n) => a + n, 0);
  res.json({
    count: rows.length,
    byType,
    byWeight,
    byItem: Object.values(byItem).sort((a, b) => b.taken - a.taken || a.item.localeCompare(b.item)),
    byTech: Object.values(byTech).sort((a, b) => b.taken - a.taken || techWeight(b) - techWeight(a)),
  });
});

app.get('/api/report.csv', (req, res) => {
  const rows = reportRows(req.query.from, req.query.to, officeFor(req, false));
  const tz = req.query.tz || 'UTC';
  const multi = multiOffice();
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const header = [`Date/Time (${tz})`, 'Type', 'Quantity', 'Unit', 'Item', 'Barcode', 'Category', 'Tech']
    .concat(multi ? ['Office'] : [], ['Note']);
  const lines = [header.map(esc).join(',')];
  for (const r of rows) {
    lines.push([fmtLocal(r.created_at, tz), r.type, r.quantity, r.unit_label || r.unit_name || '', r.item_name, r.item_barcode, r.category, r.user_name]
      .concat(multi ? [r.office_name] : [], [r.note]).map(esc).join(','));
  }
  const label = (req.query.label || 'report').replace(/[^\w.-]+/g, '_');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="allokis_${label}.csv"`);
  res.send(lines.join('\r\n'));
});

// Static files last, so the gated routes above take precedence.
app.use(express.static(path.join(__dirname, '..', 'public')));

app.listen(PORT, () => {
  console.log(`Allokis running on http://localhost:${PORT}`);
});
