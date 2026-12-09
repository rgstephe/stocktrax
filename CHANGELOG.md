# Changelog

All notable changes to Allokis (formerly StockTrax), newest first.

## 0.9.2: Receive by the box, take by the each
- **New: packages for counted items.** On an item (Items > Edit, or Receive
  Stock for a new item) set what it comes in and how many are in each, like
  a box of 72 glue boards. On Receive Stock, scanning that item defaults to
  **1 box** and records 72. You can switch the amount to single units for a
  partial box. Techs still take single boards at the kiosk.
- On-hand amounts for these items also show in packages ("3 box + 6") on the
  Items tab, the dashboard's low-stock list and the printed reorder list.
- **Automatic upgrade:** the new settings are added on first start. Nothing
  changes for existing items until you set a package.

## 0.9.1: Type how many at the kiosk
- **New: "Ask how many at the kiosk"** for counted items like glue boards and
  rat or mouse bait stations. Tick it on the item (Items > Edit, or when you
  receive a new item). At the kiosk the tech scans once, types the number and
  presses Enter. The box starts at 1, so Enter alone takes one. Works for
  Take and Return, won't let a tech take more than is on hand, and the whole
  amount is one line in the log (Undo puts all of it back).
- If the scanner fires while the "how many" box is open, it counts as a new
  scan, not as a quantity.
- Items set to ask show an "asks qty" tag on the Items tab.
- **Automatic upgrade:** the new setting is added on first start. Every
  existing item stays 1 per scan until you tick the box.

## 0.9.0: Undo, find by name, stock counts, office managers, paired kiosks
- **New: Undo at the kiosk.** Every line in a tech's session has an **Undo**
  button for a double scan or the wrong item. The stock goes back, the scan
  stays in the activity log marked "Undone", and reports leave it out. A tech
  can only undo their own scans, within 15 minutes.
- **New: "Can't scan it? Find it by name"** at the kiosk. Type part of the
  name, brand or barcode and tap the item (Enter picks the top match). Weighed
  items still ask for the weight.
- **New: item search** on the Items tab (name, brand, barcode, category, room).
- **New: Count tab (stock counts).** Start a count of all items, one category
  or one room. Scan an item, type what's on the shelf, press Enter, scan the
  next. A progress bar, a "Not counted yet" filter, and a printable count
  sheet for counting on paper. **Review and apply** turns every difference
  into an adjustment in one go, noted "Stock count #N" in the log. Items you
  don't count are left alone. The kiosk keeps working during a count: anything
  taken or returned after an item was counted is still accounted for. Past
  counts are listed with who ran them and how many items changed.
- **New: office managers and more admins.** The Techs tab is now **Team**.
  Add an **Office manager** (signs in to the console for their home office
  only: receive, adjust, count, reports, log, add techs there) or another
  **Admin**, with a console password. Admins can reset those passwords, edit
  anyone's name, role, office and badge, and deactivate people. You can't
  change your own role, and Allokis keeps at least one admin who can sign in.
  Sign-in names are no longer case sensitive.
- **New: paired kiosks (Settings > Kiosks).** The kiosk page now asks for a
  one-time pairing code before it can be used, so nobody who finds your
  Allokis address can look up badges or record scans. Pair each stock-room
  computer once; rename, re-pair (for a replacement laptop) or unpair it any
  time. A kiosk can be paired to an office. A browser where an admin or
  manager is signed in works as a kiosk without pairing. For a kiosk on a
  private network only, **Allow unpaired kiosks** turns pairing off (unknown
  badge scans are then rate limited).
- New badges get 6 random characters (TECH-XXXXXX). Existing badges keep working.
- **After upgrading, pair your kiosk once:** in the admin console go to
  Settings > Kiosks > Pair a kiosk, then type the code on the kiosk screen.
- **Automatic upgrade:** new tables and columns are added on first start and
  the users table gains the manager role. Nothing to do by hand, and
  `docker-compose.yml` is unchanged.

## 0.8.0: Track items by weight
- **New: track an item by weight instead of by count.** Each item can now be
  tracked by **Count** (whole units, as before) or by **Weight** in pounds,
  ounces, kilograms or grams, to the hundredth (2.5 lb). Built for bulk stock
  like rodenticide soft bait sold in 16 lb pails.
  - **Receiving:** pick "Track this item by: Weight", the weight unit, and an
    optional **weight per package** (16 lb per pail). Then receive "3 pails"
    and Allokis records 48 lb, or switch the box to lb and type a weight.
  - **Kiosk:** when a tech scans a weighed item, a box asks "How many lb are
    you taking?" They weigh it on the scale, type the amount and press Enter.
    Returns work the same way. Taking more than is on hand is blocked. If the
    barcode scanner fires while the box is open, Allokis treats it as a new
    scan rather than recording a huge weight.
  - **Items tab:** on hand shows as "37.5 lb (about 2.3 pail)". Adjust and
    Transfer accept decimal weights; low-stock alerts are set in the weight
    unit.
  - **Switching an existing item** (Items > Edit > Track by): with a weight per
    package entered, Allokis can convert the stock on hand and the low-stock
    alert for you (2 pails becomes 32 lb) and logs the change as an
    adjustment at each office. Changing a weighed item's unit (lb to oz)
    converts the amounts too.
  - **Reports, log and exports:** every movement records the unit it was made
    in. Reports show weights separately from counted units ("Weight taken:
    12.5 lb"), the activity log shows "-2.5 lb", and the report CSV has a new
    Unit column. The inventory CSV adds Tracked by, Package and Weight per
    package columns.
  - The dashboard's unit total now counts counted items only (it no longer adds
    pounds to boxes) and is labeled "Counted units on hand".
- **Sign-in screen:** the first field is now labeled **Username** and no
  longer shows a grey "Admin" placeholder that looked like it was already
  filled in. Same fix on the password recovery page. Placeholder hints across
  the app are lighter so they never read as real values.
- **Automatic upgrade:** new columns are added on first start; every existing
  item stays tracked by count. Nothing to do by hand, and
  `docker-compose.yml` is unchanged.

## 0.7.0: Allokis
- **Renamed to Allokis.** New name, tagline ("Everything accounted for."), logo
  and colors across the admin console, kiosk, sign-in, landing page and browser
  tab (new favicon). Your own company name and logo still replace it when set
  in Settings; a small "Powered by Allokis" line shows on the sign-in page.
- **Automatic upgrade:** on first start the database file `stocktrax.db` is
  renamed to `allokis.db`, and a company name still set to the old default
  "StockTrax" becomes "Allokis". Kiosk light/dark choices and the admin's
  selected office carry over. Nothing to do by hand.
- Downloaded CSVs are now named `allokis_…csv`.
- Logo files for reuse: `public/img/allokis-logo.svg` (dark text),
  `allokis-logo-light.svg` (light text), `allokis-mark.svg` (symbol only).
- Wording cleanup: removed em dashes throughout the app and docs.
- **Licensing groundwork for the hosted subscription:** this repo is now the
  Community Edition (still AGPL v3.0, copyright Ultra Pest Control). Outside
  contributions now require the new Contributor License Agreement (`CLA.md`)
  instead of a DCO sign-off, and the README has a Trademark section: forks may
  use the code but not the Allokis name or logo.
- The Docker service is still called `stocktrax` in `docker-compose.yml` so
  existing servers update with a plain `git pull`.

## 0.6.0
- **Fix (printing, for real this time):** labels, badges and reports now print from
  an isolated hidden frame, so only the label/sheet ever reaches the printer and never
  the admin page. Item labels print the **barcode only** by default.
- **New: Label printing settings**: label size (regular paper, or 2.25×1.25, 2×1,
  3×1, 4×2, 4×6 in for label printers), optional item name above the barcode, and a
  "Print a test label" button.
- **New: Print reorder list** on the Dashboard's low-stock card: a clean sheet with
  item, barcode, room, on hand, alert level, plus blank Order qty / Ordered ✓ columns
  and office name/address/phone in the header.
- **New: Activity log filters + Print log**: filter by date range, movement type
  and tech, then print exactly what's on screen.
- **New: Multi-office setup** (Settings → Offices, off by default). Each office has
  name, address, phone, email, manager, business license #, and notes. With it on:
  - each office keeps its own stock counts, low-stock levels and stock rooms
    (shared product catalog);
  - an **Office** switcher in the header (or "All offices" with a per-office breakdown);
  - **Transfer** stock between offices (logged at both ends);
  - techs have a home office; each kiosk can be pinned to an office with its
    **Kiosk link** (`/kiosk.html?office=ID`), otherwise it uses the tech's home office;
  - reports, CSV exports, log and printouts are office-aware.
- **Upgrade is automatic:** on first start your existing stock, rooms, techs and
  history are attached to a "main" office (named after your company). Single-office
  users see no change. Tip: fill in your office address in Settings → Offices so it
  prints on the reorder list.
- Fix: "Print badge" no longer breaks for names with an apostrophe (e.g. O'Brien).
- Static files are version-stamped so browsers pick up new versions right away.

## 0.5.1
- **Fix:** printing a barcode now prints only the label (item name or tech name +
  barcode), not the whole page.
- **Fix:** external product images display again. The Content-Security-Policy was
  blocking off-site images (from barcode lookups and pasted links); `img-src` now
  allows external images (scripts and everything else stay locked down).
- **Fix:** the Edit item dialog's category/unit/location dropdowns now populate.
- **Print sizing:** barcodes print at 3 inches wide to scale correctly.
- **New:** "Print all badges" prints every tech's badge, 10 per 8.5×11 sheet
  (2 columns × 5 rows), each with the tech's name.

## 0.5.0
- **About section** showing the app version (read from `package.json`).
- **Mobile camera badge login**: reusable camera scanner (native `BarcodeDetector`);
  wired to kiosk login. Requires HTTPS to run on phones; degrades gracefully with
  a clear message and a type-the-code fallback over plain HTTP.
- **Cancel button** on the Receive Stock form.
- **In-app barcode printing**: printable Code 39 labels for items; auto-generated
  in-house codes (`STK-#####`) for stock with no barcode, or enter your own.
- **Kiosk light/dark theme**: per-device choice with an admin-set default.
- **Edit / deactivate items**: edit any field; deactivate/reactivate keeps history;
  "Show inactive" toggle.
- **Manual stock adjustment** with a reason, recorded in the audit log (supports
  downward corrections like breakage).
- **CSV export** of the full current inventory.

## 0.4.0
- Configurable **stock locations** (rooms) assignable to items; shown on the kiosk.
- Branding fix: a blank company name renders the logo only instead of falling back
  to "StockTrax".

## 0.3.1
- Security hardening: CSRF same-origin check, Content-Security-Policy + headers,
  server-side logo validation (raster only), settings allowlist, sanitized DB
  errors, non-root container, HTTPS cookie option.

## 0.3.0
- Timezone-aware reports (local calendar boundaries; local times in CSV).
- Admin login with scrypt-hashed passwords and server-side sessions; login rate
  limiting; password recovery (recovery code + CLI reset).

## 0.2.0
- White-labeling (company name, tagline, logo).
- Date-range reports with summaries and CSV download.

## 0.1.0
- Initial release: kiosk (badge scan → take/return), admin console (receive with
  barcode lookup, items, techs + printable badges, activity log, low-stock
  dashboard, settings), self-hosted via Docker.
