# Allokis

**Everything accounted for.**

*(Formerly StockTrax.)*

A deliberately simple, self-hosted barcode inventory system. Scan stock in when
it arrives, scan it out when someone takes it, and every movement is logged to the
person who did it. Built for a single stock-room kiosk with a USB barcode
scanner, plus an admin console for receiving stock and running the show.

This is the **Community Edition**: free to self-host, no build step, one
Docker container. A hosted subscription version of Allokis is also offered by
Ultra Pest Control.

---

## Screenshots

**The stock-room kiosk.** A tech scans their badge, then scans what they take.
Every line can be undone.

![Kiosk session](docs/screenshots/kiosk.png)

**"How many?"** Items like glue boards and bait stations ask for a number, so
techs scan once instead of once per item. Items sold by weight ask for pounds.

![Kiosk asking how many](docs/screenshots/kiosk-how-many.png)

**The admin dashboard.** Low-stock alerts, totals and recent activity.

![Admin dashboard](docs/screenshots/dashboard.png)

**The activity log.** Every movement: who, what, when.

![Activity log](docs/screenshots/activity-log.png)

*Screenshots use sample data.*

---

## What it does

- **Receive stock by barcode.** Scan a new product and Allokis looks it up in
  an online barcode database to auto-fill the name, brand, and packaging image.
  Known products just add quantity.
- **Kiosk check-out / check-in.** A tech scans their printed badge to sign in,
  then scans items to **take** or **return**. Each scan is logged with their
  name and a timestamp. Scanned twice by mistake? Tap **Undo** on that line.
  Barcode torn off? Tap **Can't scan it? Find it by name**.
- **Paired kiosks.** Each stock-room computer is paired once with a short code
  from Settings, so nobody else who finds the web address can use the kiosk.
- **Stock counts.** Count everything, one category or one room: scan an item,
  type what's on the shelf, press Enter, scan the next. Review the differences
  and apply them all at once. Print a blank count sheet for counting on paper.
- **Admins and office managers.** Add more people who can sign in to the
  console. Office managers see and manage only their own office.
- **Printable badges & labels.** Generates real, scannable Code 39 barcodes in
  the browser. Print a badge per tech straight from the Team screen.
- **Low-stock dashboard.** Set a threshold per item; the dashboard flags
  anything at or below it.
- **Date-range reports.** Pick a week, a month, or any custom range, see a
  summary (received / taken / returned, by item and by tech), and download a
  CSV for your records.
- **Track by count or by weight.** Most items are counted (each, box, bottle),
  but bulk products like bait or granules can be tracked by weight in lb, oz,
  kg or g. Receive a 16 lb pail as "1 pail" (or by weight); techs weigh what
  they take on the stock-room scale and type it in at the kiosk (2.5 lb).
  Low-stock alerts, reports and the audit log all use the weight.
- **Stock locations.** Define your own rooms/areas (warehouse, chemical room,
  tool room…) and assign one to each item, so techs can see where to grab it.
- **Item search.** Find any item on the Items tab by name, brand, barcode,
  category or room.
- **Edit, adjust & retire items.** Edit any item's details, correct the on-hand
  count with a reason (kept in the audit log), and deactivate discontinued
  products without losing their history.
- **In-app barcode labels.** Print tech badges and item labels as real scannable
  Code 39 barcodes. Stock with no manufacturer barcode gets an auto-generated
  in-house code (STK-#####), or type your own.
- **Camera scanning on mobile.** On a phone (over HTTPS), a tech can sign in by
  scanning their badge with the camera when no USB scanner is handy.
- **Light or dark kiosk.** Each device picks light or dark; the admin sets the
  default. **CSV inventory export** for backups.
- **White-labeling.** Set your company name, tagline, and logo in Settings and
  Allokis rebrands itself across the kiosk, landing page, and browser tab.
- **Full audit log.** Who took what, and when: receives, checkouts, returns,
  adjustments and transfers. Filter by date, movement or tech and print it.
- **Printable reorder list.** One click prints everything that's low, with blank
  order-quantity columns, ready for placing supplier orders.
- **Label printer support.** Barcode-only labels on regular paper or common
  label sizes (2.25×1.25, 2×1, 3×1, 4×2, 4×6 in).
- **Multi-office (optional).** Turn it on in Settings → Offices to run branch
  offices: per-office stock, low-stock alerts, stock rooms, techs and kiosks,
  plus transfers between offices. Off by default; single-location shops never see it.

## Quick start (Docker)

```bash
git clone <your-repo-url> allokis
cd allokis
docker compose up -d --build
```

Then open:

- **Landing:** http://localhost:3000
- **Stock-room kiosk:** http://localhost:3000/kiosk.html
- **Admin console:** http://localhost:3000/admin.html

Your database persists in `./data/allokis.db`. (Installs from before the
rename have `stocktrax.db`; it is renamed automatically on first start.)

### Without Docker

```bash
npm install
npm start
```

Requires Node 18+. (`better-sqlite3` compiles a native module; on a bare host
you may need build tools: `python3`, `make`, and a C++ compiler.)

## First run

1. Open the **Admin console**.
2. Go to **Settings** → set your company name and confirm the barcode provider.
3. Go to **Team** → add each tech; a badge is generated and shown for printing.
   Print one per tech (laminate them; they live in a stock room). Add office
   managers or other admins here too, with a console password.
4. Go to **Receive Stock** → scan your existing inventory in to seed quantities
   (or receive it, then do a full **Count** to set exact numbers).
5. Go to **Settings → Kiosks → Pair a kiosk** and note the code. On the
   stock-room laptop, open the **Kiosk** page, type the code, and go
   full-screen (F11). Plug in the USB scanner. That's the whole tech-facing
   experience.

The scanner just needs to act as a **keyboard wedge** (type the barcode, then
send Enter). This is the default mode for nearly every USB scanner.

## The kiosk workflow

```
  ┌─────────────┐   scan badge    ┌──────────────┐   scan item   ┌────────────┐
  │  Waiting…   │ ───────────────▶│  Signed in   │ ─────────────▶│  Logged.   │
  │ scan badge  │                 │  Take/Return │◀───────────── │  Scan next │
  └─────────────┘                 └──────────────┘   or Done      └────────────┘
```

- Default mode is **Take**. Tap **Return** to switch to check-ins.
- **Undo** on any line of the session reverses that scan (only the tech's own
  scans, within 15 minutes). The scan stays in the activity log marked
  "Undone" and is left out of reports.
- **Can't scan it? Find it by name** opens a search; tap the item (or press
  Enter for the top match).
- Sessions auto-close after 45 seconds of inactivity, or when the tech taps
  **Done**.

## Architecture

```
src/
  server.js       Express API (kiosk + admin, session auth, reports, settings)
  auth.js         Password hashing (scrypt), recovery codes, tokens (no deps)
  reset-admin.js  Command-line admin password reset (lockout fallback)
  db.js           SQLite init, migrations, first-run seed
  schema.sql      Tables: users, items, transactions, sessions, settings,
                  offices, kiosks, stock counts
  barcode.js      Pluggable barcode-lookup providers
public/
  index.html      Landing
  login.html / recover.html   Admin sign-in and password recovery
  kiosk.html   / js/kiosk.js   Tech-facing scan station
  admin.html   / js/admin.js   Admin console
  js/branding.js  Applies company name/logo/tagline across pages
  js/code39.js    Barcode SVG generator (no deps)
  css/style.css
```

- **Backend:** Node + Express, SQLite via `better-sqlite3`. Stock movements are
  applied inside a transaction so on-hand counts can never drift from the log.
- **Frontend:** plain HTML/CSS/JS. No framework, no bundler. Easy to fork.

## Built to extend

This started as a pest-control stock room, but nothing pest-specific is baked
into the code:

- **Categories and units are data, not code** (Settings screen). Swap
  "Chemicals / Bait / Traps" for "Fertilizer / Fuel / Mowers" and it's a
  landscaping tool; for "Wire / Breakers / Conduit" it's an electrician's.
- **Barcode providers are pluggable**: add a function in `src/barcode.js` for a
  distributor API or a different database; no other file changes.
- **Transaction types are generic** (receive / checkout / return / adjustment).

### Roadmap ideas
- Photo upload for products without a database image
- Camera-based take/return on mobile (the scanner is already reusable)
- Supplier field on items, so the reorder list can group by supplier
- Report breakdowns by location

## Accounts & security

The admin console is protected by a password login with server-side sessions.
Passwords are hashed with scrypt (via Node's built-in `crypto`; no plaintext,
no external dependency). Techs never log in: they identify themselves by
scanning their badge at a paired kiosk.

**Roles:** *Admin* (everything), *Office manager* (the console for their home
office only: receive, adjust, count, reports, log, and adding techs there; no
company settings, offices or console logins) and *Tech* (kiosk only). Admins
set a password when they add an admin or manager, and can reset it from the
Team tab. Allokis won't let you remove the last admin who can sign in.

**Kiosk pairing:** the kiosk page only works on a browser that was paired with
a one-time code from **Settings → Kiosks** (or one where an admin is signed
in). The code works once, for 15 minutes; the kiosk then keeps a long random
token in a cookie. **Unpair** a kiosk to shut it out at once. A kiosk paired
to an office always counts scans against that office. For a kiosk on a private
local network only, you can switch on **Allow unpaired kiosks**; unknown badge
scans are then rate limited so badge codes can't be guessed.

**First login:** user `Admin`, password from `ADMIN_PASSWORD` (default `admin`).
Change it immediately under **Settings → Account & security**, and generate a
**recovery code** while you're there. It's shown once, so save it somewhere safe.

**If you forget your password:** click **Forgot password?** on the sign-in page
and enter your recovery code to set a new one (a fresh recovery code is issued).

**If you're fully locked out** (no recovery code), reset from the server shell.
Only someone with access to the machine can do this:

```bash
docker compose exec stocktrax node src/reset-admin.js "YourNewPassword"
# ("stocktrax" is the service name in docker-compose.yml; use yours if you renamed it)
```

It sets the new password, prints a new recovery code, and signs out all sessions.

**Upgrading from an older version:** the first boot migrates your database
automatically and turns your existing admin PIN into your new password. Log
in with `Admin` and your old PIN, then change it.

**Network exposure:** Allokis is built to run on your own trusted network,
like your other self-hosted tools. If you expose it to the public internet, put
it behind a reverse proxy with HTTPS and set `COOKIE_SECURE=true`.

**Additional hardening (v0.3.1):** admin sessions with scrypt-hashed passwords;
a same-origin (CSRF) check on all state-changing requests; a Content-Security-
Policy plus `nosniff`/`X-Frame-Options`/`Referrer-Policy` headers; server-side
validation of uploaded logos (raster images only; SVG is rejected); a strict
allowlist for settings keys; sanitized database error messages; and the app
drops to a non-root user inside the container on startup.

## License

**GNU Affero General Public License v3.0**: see [LICENSE](LICENSE).
Copyright (C) 2026 Ultra Pest Control.

In plain terms: you're free to use, modify, and self-host Allokis. If you
modify it and run it as a network service for others, the AGPL requires you to
make your modified source available to those users.

This repository is the **Community Edition**. Ultra Pest Control also offers
Allokis as a paid, hosted subscription service, which builds on this same core.
As the copyright holder, Ultra Pest Control may offer the code under other
license terms as well.

Outside contributions are welcome and require agreeing to the
[Contributor License Agreement](CLA.md). See [CONTRIBUTING.md](CONTRIBUTING.md).

## Trademark

"Allokis" and the Allokis logo are trademarks of Ultra Pest Control. The AGPL
covers the code only; it does not grant permission to use the name or logo.

- You may say your software is "based on Allokis" or "a fork of Allokis."
- If you distribute a modified version or run it as a service for others, give
  it a different name and remove the Allokis logo (the files in `public/img/`
  and the default logo in the page headers).
- Self-hosting unmodified Allokis for your own business is fine as is.

*Not legal advice.*
