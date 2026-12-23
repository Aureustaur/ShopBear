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
  - Built: registers, open/close sessions with cash variance, walk-in sales with cash and card tenders, split tenders, restock and defective returns, and Z-reports.
  - Not built yet: store credit tender, cash-drawer kick, thermal receipt printing, and tax (`tax_amount` is stored as 0).
- [ ] Multi-jurisdiction tax engine and immutable financial invoice snapshots
- [ ] Shift clock and billable work-order job timers

## Phase 3 — Reporting, Online Sync & Operations

- [ ] Expense ledger, P&L summaries, tax liability reports, and inventory valuation
- [ ] E-commerce webhook sync and pick/pack/ship fulfillment queue
- [ ] Automated local `pg_dump` backups, encrypted offsite sync, and admin console
