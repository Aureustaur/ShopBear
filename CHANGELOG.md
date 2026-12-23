# Changelog

All notable changes to ShopBear are documented in this file.

## Unreleased

### Added
* **OTC POS (Slice 7):** Registers and register sessions with opening and counted cash, expected cash and variance, walk-in sales with stock removal and cash or card tenders (split tenders allowed; cash overpayment gives change), returns and refunds with restock or defective disposition, and per-session Z-reports (`0009_otc_pos.ts`). Sale lines and refunds are immutable snapshots. New permissions: `pos.read`, `pos.write`, and `pos.registers.manage`. Not built: store credit, cash-drawer kick, thermal printing, and tax (`tax_amount` is 0).
* **Procurement & receiving (Slice 6):** Organization-wide vendors and vendor-product links (`0008_procurement.ts`), location-scoped reorder queue with preferred-vendor selection, draft purchase orders grouped by vendor, PO lifecycle (`draft` → `ordered` → `partial`/`received`, or cancelled), and immutable goods receipts. Receiving supports barcode lookup, bin placement, serialized units, and damaged/quarantine dispositions without moving stock. New permissions: `procurement.read`, `procurement.write`, and `procurement.receive`.

## v0.1.0 — 2026-12-23

Initial public release of ShopBear under the Apache License 2.0.

### Added
* **Multi-location platform & branding:** PostgreSQL core (`0001_extensions.ts`, `0002_platform_branding.ts`), organization defaults with per-location overrides, SSE live branding updates, 2 MiB media uploads, document sequences, and append-only audit logs.
* **Bear Built visual identity & themes:** Faceted amber-gold `ShopBear` logo (`assets/shopbear-logo.svg`) and icon (`assets/shopbear-icon.svg`) with barcode and scanner beam motif, raster derivatives, canonical dark/light footer badges, and four WCAG-checked themes (`Bear Dark`, `Midnight Shop`, `Bear Light`, `High Contrast`) in `web/src/themes.ts` with `Shop default` and `System` modes and `localStorage` persistence.
* **Branding Settings UX:** Theme preset cards, synchronized color pickers, live header/theme updates on save, and default **Bear Dark** seed branding (`server/src/seed.ts`).
* **Auth, RBAC & shared terminals:** Roles (`SuperAdmin`, `Manager`, `Tech`, `Counter`), password/PIN/badge sign-in, rolling organization-wide PIN lockout (`0003_auth_rbac.ts`, `0004_pin_failure_window.ts`), hashed sessions, and location-scoped API keys.
* **CRM & equipment assets:** Company-wide customer lookup with home-location write scoping, resale certificates, calendar date handling, linked assets, and photo attachments (`0005_crm.ts`).
* **Inventory, bins, barcodes & serials:** Shared product catalog, barcode resolution, location-scoped bins, receipts, adjustments, reservations, weighted-average costing, and serialized unit tracking (`0006_inventory.ts`).
* **Bear Built repository standards:** `LICENSE` (Apache-2.0), `README.md`, `SECURITY.md`, `ROADMAP.md`, `CHANGELOG.md`, `docs/BRANDING.md`, `scripts/check-release-metadata.sh`, and GitHub Actions CI/Release workflows (`.github/workflows/ci.yml`, `.github/workflows/release.yml`).
