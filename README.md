<div align="center">
  <a id="readme-top"></a>
  <h1>
    <img src="assets/shopbear-logo.svg" alt="ShopBear" width="440" />
  </h1>

  **Local-first, self-hosted repair and retail shop management system. No account, no AI, no nonsense.**

  [![Version: v0.2.0](https://img.shields.io/badge/Version-v0.2.0-success.svg)](https://github.com/Aureustaur/ShopBear/releases)
  [![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)
  [![Platform: Linux | Docker](https://img.shields.io/badge/Platform-Linux_%7C_Docker-orange.svg)](#quick-start)
  [![Stack: TypeScript | Fastify | React | PostgreSQL](https://img.shields.io/badge/Stack-TypeScript_%7C_Fastify_%7C_React_%7C_PostgreSQL-red.svg)](#architecture)
  [![Local: No AI | No Telemetry](https://img.shields.io/badge/Local-No_AI_%7C_No_Telemetry-success.svg)](#why-shopbear)

  [**Releases**](https://github.com/Aureustaur/ShopBear/releases) · [**Report Bug**](https://github.com/Aureustaur/ShopBear/issues) · [**Request Feature**](https://github.com/Aureustaur/ShopBear/issues) · [**Security**](SECURITY.md)

  ---

  [Highlights](#highlights) · [Why ShopBear](#why-shopbear) · [Ecosystem](#bear-built-ecosystem) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Testing](#development--testing) · [Roadmap](#roadmap) · [FAQ](#faq) · [License](#license--acknowledgements)
</div>

---

ShopBear (`v0.2.0`) is a self-hosted, multi-location shop management platform built for repair benches, parts counters, and retail shops. It runs on a local Linux server with PostgreSQL, a versioned Fastify REST API (`/api/v1/...` with live OpenAPI docs), and a responsive React web client.

Everything stays on your LAN with zero mandatory cloud accounts, zero shipped AI/ML runtimes, and zero telemetry. See [CHANGELOG.md](CHANGELOG.md) for slice history, [ROADMAP.md](ROADMAP.md) for upcoming modules, and [docs/BRANDING.md](docs/BRANDING.md) for logos, icons, and theme specifications.

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## Highlights

* **Multi-Location & White-Label Branding**
  * Location-scoped operational records with organization defaults and per-location branding overrides.
  * Configurable shop name, logo, favicon, contact metadata, receipt/invoice headers and footers, and live SSE branding updates.
  * Four built-in Bear Built themes (**Bear Dark**, **Midnight Shop**, **Bear Light**, **High Contrast**) plus `Shop default` and `System` modes with live contrast checking.
* **Authentication, RBAC & Shared Terminals**
  * Role-based access control (`SuperAdmin`, `Manager`, `Tech`, `Counter`) with location-scoped assignments and hashed API keys.
  * Password sign-in for sensitive settings and user management, plus fast 4-digit PIN and badge-barcode sign-in for shared shop counters.
  * Per-address lockouts plus a rolling organization-wide PIN lockout window to protect shared-terminal logins.
* **Customers & Equipment Assets (CRM)**
  * Company-wide customer lookup with home-location write scoping, resale certificates, tax-exempt flags, credit limits, and payment terms.
  * Linked customer assets (make, model, serial number, VIN, purchase date, notes) and image attachments capped at 2 MiB.
* **Inventory, Bins, Barcodes & Serialized Units**
  * Shared organization catalog (`part_bulk`, `part_serialized`, `service`, `non_inventory`) with barcode resolution and SuperAdmin catalog protection.
  * Location-scoped bins, stock receipts, weighted-average costing, serialized unit cost tracking, stock reservations, and append-only movement ledgers.
* **Procurement & Receiving**
  * Organization-wide vendors with product links, preferred suppliers, costs, lead times, and reorder thresholds.
  * Location-scoped reorder queue, draft purchase orders grouped by vendor, PO lifecycle actions, and immutable goods receipts.
  * Barcode receiving lookup, bin placement, serialized units, and damaged or quarantine dispositions.

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## Bear Built Ecosystem

ShopBear sits alongside the Bear Built suite of local-first desktop and workshop tools, each maintained as an independent repository:

| Application | Focus | Repository |
| :--- | :--- | :--- |
| **ShopBear** | Local-first multi-location repair and retail shop system with CRM, inventory, barcodes, and white-label theming | **This repository** |
| **[SliceBear](https://github.com/Aureustaur/SliceBear)** | Deterministic Rust 3D slicer: TOML machine profiles, Klipper/Marlin G-code, delta, Cartesian, and CoreXY envelopes | `Aureustaur/SliceBear` |
| **[BenchBear](https://github.com/Aureustaur/BenchBear)** | Hardware project wiki, parts inventory, BOMs, driverless thermal barcode labels, and the **3D Printing Bench** with spool sync | `Aureustaur/BenchBear` |
| **[ImageBear](https://github.com/Aureustaur/ImageBear)** | Raster and vector image editing, text, layer styles, and animation (`editor-core`) | `Aureustaur/ImageBear` |
| **[InkBear](https://github.com/Aureustaur/InkBear)** | Layer-based painting and illustration studio built on `editor-core` | `Aureustaur/InkBear` |
| **[CutBear](https://github.com/Aureustaur/CutBear)** | Sign-vinyl cutting, nesting, preflight, and HP-GL / GP-GL / DMPL plotter output | `Aureustaur/CutBear` |
| **[Kodiak](https://github.com/Aureustaur/Kodiak)** | Local-first desktop coding orchestrator with grant matrix and hard deny-list | `Aureustaur/Kodiak` |
| **[SyncBear](https://github.com/Aureustaur/SyncBear)** | Strictly RAM-capped multi-provider and local/NAS file sync engine | `Aureustaur/SyncBear` |

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## Why ShopBear?

> **Core Philosophy:** Local-first PostgreSQL integrity + white-label customization + API-first hardware compatibility.

* **LAN-first resilience:** Your counter, benches, and barcode scanners keep running even when the internet drops.
* **Strict financial & audit safety:** Append-only audit logs, transactional row-level locking for stock moves, and reversible versioned migrations.
* **100% white-label ready:** Every logo, color token, document header, and footer lives in PostgreSQL `branding_config` and injects through CSS custom properties.
* **Scanner & API native:** Versioned REST endpoints with OpenAPI/Swagger documentation keep USB scanners and custom ESP32 hardware integrations decoupled from the UI.

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## Architecture

ShopBear splits cleanly into a versioned Node/Fastify service, a PostgreSQL schema managed with Kysely migrations, and a thin React/Vite frontend:

```mermaid
flowchart TD
    UI["Web UI (React + Vite :5173)<br/>Themes &amp; Branding · CRM · Inventory · Procurement"] --> API["Fastify REST API (:3000)<br/>/api/v1/* · OpenAPI / Swagger"]
    HW["USB / Wi-Fi Barcode Scanners<br/>API Key Clients"] --> API
    API --> AUTH["Auth &amp; RBAC<br/>Sessions · PIN · Badge · API Keys"]
    API --> PLAT["Platform &amp; Branding<br/>Locations · SSE · Media · Sequences"]
    API --> CRM["CRM &amp; Assets<br/>Customers · Equipment · Attachments"]
    API --> INV["Inventory<br/>Products · Bins · Stock · Serials"]
    API --> PROC["Procurement<br/>Vendors · Reorder · POs · Receiving"]
    AUTH --> DB[("PostgreSQL<br/>citext · pg_trgm · Audit Logs")]
    PLAT --> DB
    CRM --> DB
    INV --> DB
    PROC --> DB
```

| Path | Responsibility |
| :--- | :--- |
| `assets/` | Bear Built logo, icon, raster derivatives, and dark/light footer badges |
| `db/migrations/` | Versioned, reversible Kysely PostgreSQL migrations (`0001`–`0052`) |
| `server/src/` | Fastify app, auth/RBAC, platform/branding, CRM, inventory, work order, procurement, POS, tax, invoicing, and time clock modules |
| `server/test/` | Vitest integration and unit test suites |
| `web/src/` | React 19 UI, CSS custom-property theme engine, and views |
| `web/public/` | Static default ShopBear SVG icon and logo served by Vite |
| `docs/` | Branding, theme palette, and artwork regeneration guide |
| `scripts/` | Release metadata parity checker |
| `.github/workflows/` | CI test pipeline and tag-triggered GitHub Release workflow |

<details>
<summary><strong>Module Map</strong></summary>

* `server/src/platform.ts` & `platform-routes.ts` — Locations, branding config, contrast warnings, SSE stream, media uploads, document sequences.
* `server/src/auth.ts` & `auth-routes.ts` — Password/PIN/badge login, rolling PIN lockout, sessions, RBAC checks, scoped API keys.
* `server/src/crm.ts` & `crm-routes.ts` — Customers, equipment assets, calendar date handling, and attachment lifecycle.
* `server/src/inventory.ts` & `inventory-routes.ts` — Products, barcodes, bins, receipts, adjustments, reservations, serialized units, weighted-average costing.
* `server/src/work-orders.ts` & `work-orders-routes.ts` — Work order lifecycle stages, stage history, notes, part lines with stock reservations, quotes, and sales tasks.
* `server/src/procurement.ts` & `procurement-routes.ts` — Vendors, vendor products, reorder queue, purchase orders, goods receipts, and barcode receiving lookup.
* `server/src/pos.ts` & `pos-routes.ts` — OTC POS registers, sessions, sales, tenders, returns, and Z-reports.
* `server/src/tax.ts` & `tax-routes.ts` — Multi-jurisdiction tax engine, per-location rules, item taxability, and customer exemption.
* `server/src/invoices.ts`, `invoices-routes.ts`, `invoice-pdf.ts`, `invoice-print.ts`, `invoice-delivery.ts` & `invoice-delivery-routes.ts` — Immutable invoices with frozen line and tax snapshots, payments, customer and walk-in deposits, unapplied deposit refunds with an append-only refund ledger, voids, balance due, white-label PDF export, print-ready HTML view, and queued SMTP email delivery with retries.
* `server/src/backups.ts` & `backups-routes.ts` — Scheduled and manual local backups, retention, encrypted offsite upload with retries, and the admin console API.
* `server/src/timeclock.ts` & `timeclock-routes.ts` — Shift clock with breaks and adjustments, weekly shift schedules, per-location weekly overtime rules with an overtime pay multiplier, payroll CSV export with regular and overtime minutes and pay hours, job timers that add work-order labor lines priced from per-location billable labor rates with timer controls on the work-order screen and live timer sync, tech efficiency summary, and payroll processing into snapshot payroll runs.
* `server/src/expenses.ts` & `expenses-routes.ts` — Append-only expense ledger with vendor, category, manager-only voids, photo/PDF receipt uploads, and recurring expense schedules that post due rows automatically or on demand.
* `server/src/reports.ts`, `reports-routes.ts`, `report-pdf.ts`, & `tax-filing.ts` — Read-only P&L summary, accrual-based P&L, cash flow, e-commerce revenue, store credit activity, customer deposit activity, invoice receivables, and tax activity reports, tax liability by jurisdiction from invoice snapshots, sales tax filing worksheets with a print-ready HTML packet, inventory valuation at weighted average cost, CSV export for P&L, accrual-based P&L, cash flow, e-commerce revenue, store credit, customer deposits, invoice receivables, tax activity, and tax liability, and white-label PDF export for P&L, accrual-based P&L, cash flow, e-commerce revenue, store credit, customer deposits, invoice receivables, tax activity, tax liability, inventory valuation, and tax filing forms.
* `web/src/procurement.tsx` — Vendors, reorder queue, purchase order, and receiving workspace.
* `web/src/pos.tsx` — POS register, sale, return, and Z-report screen.
* `web/src/invoices.tsx` — Invoice list, detail, payment, void, and tax settings workspace.
* `web/src/timeclock.tsx` — Shift clock, job timer, payroll, and efficiency screen.
* `server/src/seed.ts` — Idempotent first-install seed loading `assets/shopbear-icon.svg` and the default **Bear Dark** palette.
* `web/src/themes.ts` — Theme presets (`Bear Dark`, `Midnight Shop`, `Bear Light`, `High Contrast`), contrast helpers, and `localStorage` preference persistence.

</details>

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## Quick Start

### Requirements

* Linux and **Fish shell** (all commands below are Fish-compatible).
* Node.js 22.12+ (in the 22, 24, or 26+ release lines) and npm.
* Docker Engine and Docker Compose running with access to the Docker socket.
* Free local ports `3000`, `5173`, `55432`, and `55433`.

Run all commands from the project root. Each terminal needs its own environment variables.

### 1. Install and start PostgreSQL

```fish
npm ci
read --silent --prompt-str 'PostgreSQL password: ' postgres_password
set -gx POSTGRES_PASSWORD $postgres_password
set -gx DATABASE_URL "postgresql://shopbear:$postgres_password@127.0.0.1:55432/shopbear"
docker compose up -d --wait postgres
npm run migrate:up --workspace server
npm run seed --workspace server
```

The seed command creates the default `ShopBear` organization, Bear Dark branding, default icon, and `MAIN` location on a new install. It never overwrites existing database choices.

### 2. Create the first administrator

Generate and store a random secret outside the project. Reuse the same value every time the server starts; changing it invalidates existing PINs and badges.

```fish
openssl rand -hex 32
```

In the terminal with `DATABASE_URL` set:

```fish
read --silent --prompt-str 'Saved authentication secret: ' auth_secret
set -gx AUTH_SECRET $auth_secret
set -e auth_secret
read --prompt-str 'Administrator name: ' admin_name
read --prompt-str 'Administrator email: ' admin_email
read --silent --prompt-str 'Administrator password: ' admin_password
printf '%s' "$admin_password" | npm run first-admin --workspace server -- "$admin_name" "$admin_email"
set -e admin_password
```

Passwords require at least 12 characters. `first-admin` runs only when no users exist. Password sign-in is required to edit settings or manage users.

### 3. Start the dev servers

In the terminal with `DATABASE_URL` and `AUTH_SECRET` set:

```fish
set -gx HOST 127.0.0.1
set -gx PORT 3000
npm run dev:server
```

In a second terminal:

```fish
npm run dev:web
```

* Web app: http://127.0.0.1:5173
* OpenAPI docs: http://127.0.0.1:3000/api/v1/docs/

PostgreSQL data persists in the `shopbear_pgdata` Docker volume. Stop the main database without removing data using `docker compose stop postgres`.

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## Development & Testing

Use a dedicated temporary test database whose name ends in `_test` and contains no applied migrations or `citext`/`pg_trgm` extensions. Never point `TEST_DATABASE_URL` at a real shop database.

```fish
read --silent --prompt-str 'Test PostgreSQL password: ' test_password
set -gx POSTGRES_PASSWORD $test_password
set -gx TEST_DATABASE_URL "postgresql://shopbear:$test_password@127.0.0.1:55433/shopbear_test"
docker compose --profile test up -d --wait postgres-test
npm run check
```

`npm run check` runs ESLint, server type checking, the Vite web build, and the Vitest suites. The server suite covers inventory, procurement, auth, RBAC, location scoping, PIN lockout, API keys, branding, themes, audit logs, and document sequences. The web suite covers report loading behavior.

```fish
# Stop only the temporary test database
docker compose --profile test stop postgres-test

# Reverse the latest migration (review before running on shop data)
npm run migrate:down --workspace server
```

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## Exchange-Rate Feed

The exchange-rate feed is optional and off by default. Each location keeps its own base currency and append-only exchange rates. Managers can add rates by hand, and can also import rates from one manually configured HTTP JSON feed. Imported rates sit in the same table beside manual rates and are marked with their source name.

Environment variables for the API server:

* `EXCHANGE_RATE_FEED_URL` — optional http or https URL for the feed. Leave unset to disable imports.
* `EXCHANGE_RATE_FEED_TIMEOUT_MS` — optional request timeout from 100 to 30000 milliseconds. Default `5000`.

Feed contract: `GET` the URL and return JSON with `base` (3-letter uppercase currency code), `as_of` (`YYYY-MM-DD`), `source` (source name, 1 to 200 characters), and `rates` (1 to 200 uppercase 3-letter currency codes mapped to positive rates with up to 10 decimal places). Example:

```json
{"base":"USD","as_of":"2026-04-01","source":"Manual JSON feed","rates":{"EUR":"1.10","GBP":1.25}}
```

Routes: `GET /api/v1/reports/exchange-rate-feed?location_id=...` shows whether the feed is configured, and `POST /api/v1/reports/exchange-rate-feed/import?location_id=...` starts one import. The import requires a manager and only runs when that manager starts it.

Limits: the feed base must match the location base currency. Responses over 100 KB, redirects, non-200 statuses, timeouts, invalid JSON, invalid dates, and out-of-range rates fail with a clear error and save nothing. Only one as-of date is imported per run; earlier dates are not filled. The base currency and rows with the same currency, date, and value are skipped. A newer imported row with the same date adds another immutable row and wins for later conversions by save order. There are no built-in provider feeds, provider API keys, schedules, automatic retries, or history downloads. The Reports page shows feed status, source names, and the import button.

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## Backups and Restore

The Admin page (SuperAdmin only) shows database health, backup history, and backup settings. It also runs a backup on demand. The API server runs local `pg_dump` backups on the schedule in backup settings and rotates them by day, week, and month. If offsite upload is enabled, each backup is encrypted with AES-256-CBC and uploaded with `rclone copyto`. Failed uploads retry with backoff up to five attempts.

Environment variables for the API server:

* `BACKUP_DIR` — local folder for backups. Default `backups` under the server working folder.
* `PG_DUMP_BIN` — path or name of `pg_dump`. Default `pg_dump`.
* `BACKUP_ENCRYPTION_KEY` — passphrase for the encrypted offsite copy. Required for offsite upload.
* `BACKUP_OFFSITE_BIN` — upload tool. Default `rclone`.
* `BACKUP_OFFSITE_TARGET` — remote path for the encrypted file, for example `b2:shopbear-backups`. Required for offsite upload.
* `OPENSSL_BIN` — path or name of `openssl`. Default `openssl`.

`pg_dump`, `openssl`, and `rclone` must be installed on the API server host.

Backup, offsite upload, restore, and terminal commerce sync failures create an unacknowledged alert in the Admin page (`GET /api/v1/admin/alerts`). Existing alerts have no delivery rows. Set either optional environment variable to also send each new alert through a durable delivery queue with up to five attempts and backoff:

* `ALERT_EMAIL_TO` — recipient for alert email. Uses the existing `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_TLS`, `SMTP_USER`, `SMTP_PASSWORD`, and `SMTP_FROM` settings.
* `ALERT_WEBHOOK_URL` — http or https URL that receives a POST with JSON `{event: "admin_alert", alert_id, organization_id, kind, message, backup_run_id, created_at}` and an `x-shopbear-event: admin_alert` header. Timeout is 5 seconds.
* `ALERT_WEBHOOK_SECRET` — optional secret. When set, the webhook POST includes `x-shopbear-signature`, a hex HMAC-SHA256 of the raw JSON body.

Delivery status, attempts, and the last error are shown on each alert. Failed deliveries stay in the queue and retry until five attempts fail. A delivery is sent once per channel for each alert.

Restore from a local backup (Fish shell):

```fish
set -gx DATABASE_URL "postgresql://shopbear:$postgres_password@127.0.0.1:55432/shopbear"
pg_restore --clean --if-exists --no-owner --dbname $DATABASE_URL backups/shopbear-YYYYMMDDTHHMMSSZ.dump
```

Decrypt and restore an encrypted offsite copy:

```fish
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_ENCRYPTION_KEY -in shopbear-YYYYMMDDTHHMMSSZ.dump.enc -out shopbear-YYYYMMDDTHHMMSSZ.dump
pg_restore --clean --if-exists --no-owner --dbname $DATABASE_URL shopbear-YYYYMMDDTHHMMSSZ.dump
```

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## Invoice PDFs, Printing, and Email Delivery

Each invoice downloads as a white-label PDF rendered from its frozen snapshot using the branding header, footer, primary color, tax ID, support contacts, and the location address. The invoice page adds a **Download PDF** link, a **Print invoice** link, an **Email invoice** form (optional recipient and note; the customer email is used when no recipient is entered), and email history. The Print invoice link opens a print-ready HTML page built from the same frozen snapshot and branding, with a Print invoice button for the browser print dialog and a print stylesheet that prints only the invoice.

Customer or walk-in deposits are recorded on the invoice page and can be applied to an invoice in part or in full. New invoices for a customer automatically apply that customer's available deposits at the same location, oldest first, up to the invoice total; send `apply_deposits: false` or clear the **Apply available customer deposits automatically** checkbox to apply manually. Walk-in deposits stay manual. Applied deposits reduce the balance due, show on invoice views and documents, and count as invoice receipts in the existing payment-based P&L when applied. The unapplied balance can be refunded through `POST /api/v1/invoice-deposits/{id}/refunds` with a refund method and optional reference; each refund is stored as an append-only row in `invoice_deposit_refunds`. The invoice page adds a refund form, a **Refunded** column, and a refund ledger table. Refunds of unapplied deposits are not revenue and do not change the payment-based P&L. Applied deposits can be unapplied in part or in full through `POST /api/v1/invoices/{id}/deposits/unapply` with an `application_id`, amount, and optional reason; each unapplication is an append-only immutable row in `invoice_deposit_unapplications`, which raises the invoice balance due and returns the money to the deposit's remaining balance so it can be applied again or refunded. Unapplying works on voided invoices too. Deposit rows add `unapplied`, and invoice views show the unapplied amount per application. The invoice screen adds an unapply form on each invoice, an **Unapplied** column on applied deposits, and an **Unapplied** column on the deposit list. Payment-based P&L invoice receipts subtract unapplications.

## Expense History

The expense history API and expense view show append-only snapshots for expense creation, edits, and voids, including recurring expense entries. Each snapshot is recorded in the same database transaction as the change. Viewing history requires `expenses.read`.

At upgrade, existing expenses get a starting snapshot of their then-current values and void status. Earlier edits are not reconstructed. History is ordered by sequence; timestamps use database transaction-start time, not commit time. The existing accrual-based P&L does not use this history. Later edits or voids can still change its past results.

## Historical Expense Report

The historical expense report uses recorded snapshots for a selected location, expense date range, and as-of date. It selects the latest snapshot by sequence through the as-of date before filtering by expense date. It excludes voided expenses. The report provides JSON, CSV, and a white-label PDF.

A starting snapshot records only the state at upgrade. Earlier history remains unknown even after that snapshot. If a starting snapshot is later than the as-of date, the report counts that expense as unknown. It also warns when an excluded, later-dated snapshot precedes the selected snapshot in sequence, because the selected state can include that change. Both warning counts cover the whole location, not only the selected expense date range.

Dates use the database session time zone. Snapshot timestamps use transaction-start time, not commit time; a late commit can change a historical result. This is not a complete profit and loss report or balance sheet. The existing accrual-based P&L is unchanged.

## Accrual-Based P&L Report

The reports page includes a separate accrual-based profit and loss report for the selected location and date range. It counts invoice revenue and line costs when an invoice is created, and reverses them when the invoice is voided, regardless of payment. POS sales, refunds, costs, and expenses follow the existing P&L rules. Use `GET /api/v1/reports/accrual-pnl` for the report, or download `/api/v1/reports/accrual-pnl.csv` or the white-label `/api/v1/reports/accrual-pnl.pdf`.

This is partial accrual reporting, not a complete general ledger. Editing or voiding an expense changes historical results. Invoice line costs may be missing. Online orders are excluded and currencies are not converted. A separate ledger with automatic postings, opening balance import, and a trial balance is built; this report is unchanged.

## Cash Flow Report

The reports page adds a Cash flow section for the selected location and date range. It shows cash inflows and outflows by category and method, with totals and net cash flow. Inflows are POS cash and card sale tenders, invoice payments by method, and customer deposits received by method. Outflows are POS cash and card refund tenders, unapplied deposit refunds by method, and non-voided expenses. Store credit issue and redemption do not move cash, so they are excluded. The report downloads as CSV or as a white-label PDF.

## Store Connectors and Automatic Stock Sync

The Fulfillment page store connector form saves a platform (`custom`, `woocommerce`, or `shopify`). Custom connectors send signed JSON webhooks to the outbound webhook URL. Platform connectors can also save a store API base URL, WooCommerce consumer key and consumer secret, or a Shopify Admin API access token and numeric Shopify location ID. Secrets and the consumer key are not returned after saving. Without a store API URL, platform stock snapshots still use the signed webhook. Tracking updates always use the signed webhook.

Stock snapshots include products with a stock record at the location even when stock is zero, so a sell-out sends zero to the store. Snapshots sent through a store API use available stock: on-hand quantity minus active reservations. WooCommerce looks up each product by SKU and updates its stock quantity with Basic auth. Shopify finds each SKU through Admin GraphQL and sets its inventory level at the saved location with the access token. The Shopify Admin API version is `2024-10`.

When automatic stock sync is enabled on an enabled connector, the server scheduler queues a stock snapshot when available stock changes. It skips unchanged stock and waits while a stock snapshot is already pending. Manual stock queueing still works. Failed store API writes use the existing retry queue and failure alerts. Platform APIs are used for stock snapshots only; order pull, tracking API calls, and carrier API labels are not built.

## E-Commerce Revenue Report

The reports page adds an E-commerce revenue section for the selected location and date range. It shows shipped online order revenue by source and currency: order count, gross revenue, returned count and revenue, and net revenue. A returned order subtracts its full order total. Open and cancelled orders are not revenue. Currencies are not converted, so totals are shown per currency. The report downloads as CSV or as a white-label PDF.

## Store Credit Activity Report

The reports page shows store credit activity for the selected location and date range. It calculates the opening and closing balances from transaction history and shows the credit issued and redeemed in the range. Use `GET /api/v1/reports/store-credit` for JSON, `/api/v1/reports/store-credit.csv` for CSV, or `/api/v1/reports/store-credit.pdf` for a white-label PDF. No migration is needed.

Transaction dates use the database session time zone. Amounts include tax and cover POS store credit only. Issuing or redeeming credit is not cash flow or new revenue. This report is not a complete liability ledger.

## Customer Deposit Activity Report

The reports page shows the opening and closing unapplied deposit balances and the amounts and counts received, applied, unapplied, and refunded for the selected location and date range. Balances come from recorded transactions, including customer and walk-in deposits. With no start date, the opening balance is zero. Use `GET /api/v1/reports/customer-deposits` for JSON, `/api/v1/reports/customer-deposits.csv` for CSV, or `/api/v1/reports/customer-deposits.pdf` for a white-label PDF. All require `reports.read`. No migration is needed.

Amounts are gross. Voiding an invoice does not reverse its deposit applications; a later unapplication restores the balance. Timestamps use the database transaction-start time and dates use the database session time zone. POS store credit is excluded. This is not a complete liability ledger.

## Tax Activity Report

The separate tax activity report groups invoice and POS sale tax by jurisdiction and rate. It subtracts invoice voids and POS refunds in the periods when those events occur. It provides JSON, CSV, and white-label PDF output. Dates use the database session time zone, and timestamps use database transaction-start time.

Tax on an issued invoice is not necessarily collected. The report does not track remittances to tax authorities. It is not an amount due, an official filing worksheet, or a complete liability report. The existing tax reports and filing worksheets are unchanged.

## Inventory Valuation Report

The inventory valuation report uses stock movements through the selected date, inclusive. Bulk stock uses the average cost from the latest included movement by sequence. Serialized stock is counted from unit movements and valued at each unit's stored cost. Reserved stock is included.

Dates use the database session time zone, and movement timestamps use database transaction-start time. Movement sequence can differ from timestamp order, so a recorded cost can include movements outside the selected date. Sequence is not commit order. Product metadata and stored unit costs are current, not historical snapshots. This report is not a complete balance sheet.

## Invoice Receivables Report

The invoice receivables report shows nonzero invoice balances for the selected location as of a chosen date. Each balance is the invoice total including tax, minus payments and deposit applications, plus unapplications through that date. Invoices voided by that date are excluded. Negative balances keep their sign. The report is available as JSON, CSV, and a white-label PDF.

Dates use the database session time zone. Timestamps use the database transaction-start time. This report is not a complete balance sheet.

## Liability Balances Report

The liability balances report shows store credit and unapplied customer deposit balances for one location as of a selected date. Store credit is issued minus redeemed. Deposits are received plus unapplied, minus applied and refunded, through that date. The report provides JSON at `GET /api/v1/reports/liability-balances`, CSV at `.csv`, and white-label PDF at `.pdf` (`reports.read`).

Dates use the database session time zone, and timestamps use database transaction-start time. It excludes invoice receivables, sales tax, and other liabilities. This is not a complete balance sheet or liability ledger.

## Invoice Age Report

The invoice age report groups positive invoice balances for the selected location and date by calendar days since issue: 0–30, 31–60, 61–90, and 91 or more. Negative balances have a separate signed total and do not reduce the age groups. Zero balances are excluded. The report provides JSON, CSV, and white-label PDF output.

Each balance is the original invoice total including tax, less payments and deposit applications through the selected date, plus deposit unapplications through that date. Invoices voided by that date are excluded. Age is not a due date or a measure of overdue invoices. Dates use the database session time zone, and timestamps use database transaction-start time, not commit time. This is not a complete balance sheet.

## Tax Filing Forms

The reports page loads sales tax filing worksheets for the selected location and date range. Each form shows invoice taxable sales and tax, POS taxable sales and tax net of refunds, and total tax due. **Open tax filing forms** opens a print-ready, white-label HTML packet with one form per jurisdiction. The worksheets come from frozen invoice and POS tax snapshots and are not official government forms; confirm amounts and format with the tax authority before filing. Per-jurisdiction form layouts can be configured, and e-filing submission records with status events and a plain JSON export are available. Nothing is transmitted to a tax authority, and official government form layouts are not built.

Queued emails are stored in `invoice_deliveries` and sent by a background worker with up to five attempts and exponential backoff. Email delivery is optional. Configure the API server with:

* `SMTP_HOST` — SMTP server host name or address. Required to send email.
* `SMTP_FROM` — sender address, for example `Shop Name <billing@example.com>`. Required to send email.
* `SMTP_PORT` — SMTP server port. Default `587`.
* `SMTP_SECURE` — set to `true` for implicit TLS (port 465). Default `false`.
* `SMTP_TLS` — set to `false` to skip STARTTLS on a local relay without TLS. Default `true`.
* `SMTP_USER` and `SMTP_PASSWORD` — optional SMTP sign-in using AUTH PLAIN.

When `SMTP_HOST` or `SMTP_FROM` is missing, queueing an email returns a clear 409 error.

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## Roadmap

See [ROADMAP.md](ROADMAP.md) for the full phased plan derived from [SPEC.md](SPEC.md) and [CHANGELOG.md](CHANGELOG.md) for completed slices.

| Milestone | Scope | Status |
| :--- | :--- | :--- |
| **Phase 1 Core** | Multi-location platform, branding/themes, auth/RBAC/PINs, CRM & assets, inventory & barcodes | In progress (`v0.2.0`) |
| **Phase 1 Finish** | Work orders, job lifecycle, quotes, and estimates | Work orders, quotes, and sales tasks complete |
| **Phase 2** | Procurement & receiving complete; OTC POS complete including store credit, logged cash-drawer kick, printable 40-column sale and refund receipts with a print stylesheet, and network, USB, and serial ESC/POS receipt printer settings with code pages, printer discovery, test print, and automatic receipt print after a sale when the printer is enabled; tax engine, immutable invoice snapshots, POS sales tax with refund tax reversal, and white-label PDF, print view, and email invoice delivery complete, invoice deposits, automatic deposit application, and unapplied deposit refunds complete, tax filing worksheets complete, and configurable tax form layouts with e-filing submission records and JSON export complete (official government form layouts and transmission pending); time clock and job timers complete, including weekly shift schedules, per-location billable labor rates for timer labor lines, per-location weekly overtime rules with an overtime pay multiplier and pay hours in the payroll CSV, and payroll processing into snapshot payroll runs | In progress |
| **Phase 3** | Expense ledger, receipt photo/PDF uploads, editing and recurring expenses, P&L, partial accrual-based P&L, cash flow, e-commerce revenue, store credit activity, customer deposit activity, invoice receivables, tax activity, and tax liability reports with CSV export, tax filing worksheets, inventory valuation, and white-label PDF report export complete; balance sheet complete with fixed asset straight-line depreciation and disposals, bank statement partial and automatic matching, manual-rate multi-currency conversion, automatic ledger postings, opening import, trial balance, and inter-location bulk and serialized stock transfers; sales tasks; e-commerce inbound order webhook and fulfillment queue with stock reservation at intake, stock deduction at ship, restock on return, shipment tracking, printable shipping labels, store connector settings, WooCommerce and Shopify stock APIs, automatic stock sync, and a signed outbound sync queue with scheduler and retries (carrier labels, platform order pull and tracking APIs, and official government tax forms/transmission pending); automated backups and admin console with optional external media archive, multiple offsite targets, restore verification, SuperAdmin restore, in-app, email, and webhook failure alerts, supplier price/stock adapters, and first-run setup wizard | In progress |

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## FAQ

<details>
<summary><strong>Does ShopBear require an internet connection or cloud account?</strong></summary>

No. ShopBear runs entirely on your local Linux server and PostgreSQL instance with zero mandatory accounts, zero telemetry, and zero shipped AI runtimes.
</details>

<details>
<summary><strong>Can I replace the ShopBear logo and colors with my own shop brand?</strong></summary>

Yes. Everything in the UI reads from `branding_config` via CSS custom properties (`--brand-*`). SuperAdmins can configure organization defaults and Managers can override branding per location under **Settings**.
</details>

<details>
<summary><strong>How do the built-in themes interact with custom shop colors?</strong></summary>

Choosing **Shop default** renders the exact colors saved in `branding_config`. Switching to **Bear Dark**, **Midnight Shop**, **Bear Light**, or **High Contrast** applies that preset's surfaces and text while preserving custom primary/accent colors whenever they remain WCAG-readable.
</details>

<details>
<summary><strong>How many tools are in the Bear Built ecosystem?</strong></summary>

There are 8 repositories listed in the [Bear Built Ecosystem](#bear-built-ecosystem) table above: ShopBear, SliceBear, BenchBear, ImageBear, InkBear, CutBear, Kodiak, and SyncBear.
</details>

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## Contributing

Keep changes atomic (migration → service → API → tests → UI), enforce strict TypeScript typing with zero `any`, scope operational tables by `location_id`, and run `npm run lint && npm run build` (plus `npm run check` with a test database for backend changes) before opening a pull request.

## Security and Privacy

The development servers bind to `127.0.0.1` over HTTP for local development only. Terminate **HTTPS** before allowing access from other computers on your network. Sign-in locks for 15 minutes after five failed attempts per client address and method; PIN sign-in also locks organization-wide for 15 minutes after five failed PIN attempts within a rolling 15-minute window. See [SECURITY.md](SECURITY.md) for reporting vulnerabilities and supported versions.

<div align="right"><a href="#readme-top">↑ Back to top</a></div>

## License & Acknowledgements

Copyright © 2026 Morgan Lowe & Aureus K'Tharr. Licensed under the [Apache License 2.0](LICENSE).

<details>
<summary><strong>Acknowledgements</strong></summary>

* **Primary Authors:** **Morgan Lowe** & **Aureus K'Tharr**
* **AI Model Collaborators:** Used during engineering, design, and documentation review. Shipped ShopBear software runs offline with zero AI/ML runtimes or cloud inference.
* **Core Stack:** TypeScript, Node.js, Fastify, Kysely, PostgreSQL, React 19, Vite, Zod, and Vitest.
* **Reference Dev Machine:** **"Frank"**

</details>

<div align="center">
  <br />
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/bear-built-logo-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="assets/bear-built-logo-light.png" />
    <img src="assets/bear-built-logo-dark.png" alt="Bear Built" width="180" />
  </picture>
  <p><strong>Created and Engineered by Aureus K'Tharr</strong></p>
  <p><a href="#readme-top">↑ Back to top</a></p>
</div>
