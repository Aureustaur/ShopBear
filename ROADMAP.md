# ShopBear Roadmap

Baseline: **`v0.1.0`** (aligned with [SPEC.md](SPEC.md)).

## Phase 1 — Core Operations

- [x] Multi-location PostgreSQL schema, Kysely migrations, and append-only audit logs
- [x] White-label branding config, SSE live updates, media uploads, and 4 Bear Built themes
- [x] Auth/RBAC (`SuperAdmin`, `Manager`, `Tech`, `Counter`), password/PIN/badge sign-in, and scoped API keys
- [x] CRM customers, equipment assets, and image attachments
- [x] Inventory catalog, barcodes, bins, stock receipts, weighted-average costing, reservations, and serialized units
- [x] Work orders lifecycle pipeline, estimates/quotes, and sales tasks

## Phase 2 — Commerce & Financials

- [x] Procurement, vendors, reorder queue, Purchase Orders, and receiving workflow
- [ ] Over-the-Counter (OTC) POS, cash registers, split tenders, returns, and Z-reports
  - Built: registers, open/close sessions with cash variance, walk-in sales with cash and card tenders, split tenders, restock and defective returns, Z-reports, and per-location sales tax on walk-in sales using the shared tax engine with frozen per-jurisdiction snapshots. Refunds include tax, and the sale and refund previews show tax before payment. Store credit can be issued on a refund (code `SC-XXXXXXXX`) and redeemed as a tender alone or with cash or card, with a balance ledger and append-only transactions. A no-sale cash-drawer kick is logged per session. Each sale has a printable 40-column receipt endpoint and an on-screen receipt view with a print stylesheet that prints only the receipt. Each refund also has a printable 40-column receipt with its lines, tax, tender or store credit code, a recent refunds list, and a print endpoint. Per-location receipt printer settings send ESC/POS drawer pulses and receipt text over raw TCP to a network printer or directly to a USB or serial device path, with a test print, receive printed/not configured/failed status on drawer kicks, and audit each job. Printers use a selected code page (`PC437`, `PC850`, `PC858`, or `CP1252`) sent with `ESC t`, and printer discovery lists local USB and serial devices. When the location printer is enabled, each sale prints its receipt automatically after it is saved; a printer failure does not fail the sale, and the sale response returns printed/not configured/failed status with the error.
  - Not built yet: none for the OTC POS slice.
- [ ] Multi-jurisdiction tax engine and immutable financial invoice snapshots
  - Built: per-location state/county/city tax rules with effective dates, per-item-type taxability, customer tax-exempt override, tax engine (state + county + city stacking), immutable invoices with frozen line, customer, jurisdiction, and tax snapshots, append-only payments, balance due, append-only voids, and POS sale tax with refund tax reversal and tax liability reporting net of refunds. Invoices export as white-label PDFs rendered from the frozen snapshot, open in a print-ready white-label HTML view with the browser print dialog, and email delivery queues SMTP messages with retries, attempt tracking, delivery history, and audit rows; receipt headers, footers, colors, and contact details come from branding. Customer or walk-in deposits are recorded append-only, applied to invoices against the balance due, shown on invoice views and documents, and counted as invoice receipts in the P&L when applied. Unapplied deposit balances can be refunded through an append-only, immutable refund ledger, and refunds of unapplied deposits are not revenue. New customer invoices automatically apply the customer's available deposits at that location oldest first, up to the invoice total, with an opt-out flag and a UI checkbox. Applied deposits can be unapplied in part or in full through append-only `invoice_deposit_unapplications` rows, which raise the invoice balance due and return the money to the deposit balance for reuse or refund; unapplying is allowed on voided invoices, documents show the net applied amount, and the P&L subtracts unapplications. Sales tax filing worksheets are generated per jurisdiction for a filing period from frozen invoice and POS tax snapshots as JSON and a print-ready white-label HTML packet.
  - Not built yet: e-filing and official government form layouts.
- [x] Shift clock and billable work-order job timers
  - Built: clock in/out with notes, breaks, manager clock-out of a forgotten shift with a reason, append-only minute adjustments, per-shift worked minutes, payroll CSV export per location and date range, job timers on work orders with 6-minute rounding that add labor lines, and a per-user tech efficiency summary.
  - Not built yet: live timer sync, schedules, overtime rules, billable rate tables, payroll processing, and timer controls inside the work-order screen.

## Phase 3 — Reporting, Online Sync & Operations

- [ ] Expense ledger, P&L summaries, tax liability reports, and inventory valuation
  - Built: append-only expense ledger with voids (manager only), receipt photo and PDF uploads per expense (up to 2 MiB, stored as media assets with download and a receipt count), recurring expense schedules per location (weekly, monthly, quarterly, or yearly) that post due expense rows up to an as-of date and advance each next due date with month-end clamping, pause and resume support, immutable posting rows that stop a period from posting twice, a server scheduler that posts due schedules automatically every minute for all active locations, editing of active expenses with a before-and-after audit row (voided rows and recurring postings stay locked by the API and a database trigger), P&L summary (revenue, COGS, expenses, net), tax liability by jurisdiction from invoice snapshots, tax filing worksheets per jurisdiction with a print-ready HTML packet, inventory valuation at weighted average cost, CSV export for the P&L and tax liability reports, and white-label PDF export for the P&L, tax liability, inventory valuation, and tax filing reports.
  - Not built yet: accrual accounting, multi-currency, balance sheet, cash flow, store credit, and e-commerce revenue.
- [ ] E-commerce webhook sync and pick/pack/ship fulfillment queue
  - Built: signed inbound order intake (HMAC-SHA256 webhook, idempotent on event id and external order id), a fulfillment queue with status history (new, picking, packed, shipped, cancelled), and stock deduction at ship in the same transaction (bulk stock from bins in bin code order, serialized units oldest first).
  - Not built yet: connectors to a specific store platform, outbound sync, reservation of stock at order intake, restock on cancel or return, retry queue for outbound calls, and shipping labels.
- [ ] Automated local `pg_dump` backups, encrypted offsite sync, and admin console
  - Built: scheduled and manual local `pg_dump` backups, daily/weekly/monthly local retention, AES-256-CBC encrypted offsite upload (`rclone copyto`) with a retry queue, and a SuperAdmin-only admin console with system status, backup history, settings, run now, and retry sync.
  - Not built yet: media and receipt file backups, a first-run setup wizard, multiple offsite targets, restore from the UI, restore verification, and failure alerts.
