# Project Specification: BenchBear (All-in-One Shop Business System)

## 1. Vision & Deployment Model
BenchBear is a **local-first, self-hosted, all-in-one repair and retail shop management system**.
- **Master Server:** Runs on a local Linux server or mini-PC (e.g., i5, 8GB+ RAM) serving a fast, responsive web UI over LAN/Tailscale to all shop benches, POS counters, and mobile devices—zero client installs, zero mandatory cloud lock-in.
- **Hybrid Cloud Resilience:** Full offline LAN operation is mandatory. Cloud integrations (offsite backups, online store sync, remote access, email/SMS) must run asynchronously via background workers/queues so an internet outage never halts shop operations.

## 2. Multi-Location Architecture (Foundational)
Every core entity must be **location-aware** from day one (`location_id` foreign key):
- Independent stock levels, bin locations, work order queues, POS registers/cash drawers, and local tax jurisdictions per location.
- **Inter-Location Transfers:** Transfer requests, in-transit stock states, and receiving confirmation between locations.
- **Consolidated & Scoped Views:** Admins can view company-wide financials and inventory; staff default to their assigned location with role-based switching.

## 3. Core Functional Modules

### A. Work Orders & CRM
- **Lifecycle Pipeline:** Configurable stages (`Estimate → Intake → Diagnosis → Waiting on Parts → In Progress → Quality Check → Ready → Invoiced/Closed`) with timestamps and user audit logs.
- **Customer & Asset Tracking:** Customer profiles (contact info, tax-exempt status/resale cert, credit terms), linked equipment/assets (make, model, serial/VIN, service history), internal notes, and photo/file attachments.
- **Quotes & Sales Tasks:** Create estimates, attach follow-up/callback tasks with due dates, and convert approved quotes to Work Orders in one click.

### B. Inventory, Bins & Universal Barcode Scanning
- **SKU & Stock Tracking:** Support bulk parts, serialized items, and non-inventory labor/service SKUs. Track on-hand, reserved (for open WOs/online orders), and available quantities per location and bin.
- **Universal Scanner Support:** Keyboard-wedge USB/Bluetooth scanners plus a clean REST API for custom Wi-Fi hardware scanners (e.g., ESP32-S3). Scanning a barcode must support context-aware actions: lookup, check-in/receiving, assign to active work order (auto-deduct stock + add billable line item), or add to POS cart.

### C. Procurement & Receiving
- **Vendor Management:** Multiple suppliers per SKU with vendor part numbers, unit cost, lead times, and min/max stock thresholds.
- **Reorder Queue & POs:** Auto-flag low-stock items, group by vendor into Purchase Orders, export PDF/CSV carts, and provide clean adapter interfaces for supplier APIs (e.g., DigiKey, Mouser, LCSC) for live pricing and stock checks.
- **Receiving Workflow:** Receive shipments against open POs via barcode scan. Support **partial shipments**, backorders, damaged/quarantine flagging, automatic unit-cost updates (weighted average or last-cost), and bin put-away confirmation.

### D. Over-the-Counter (OTC) POS
- **Walk-In Retail:** Fast scan-to-cart checkout for parts, accessories, and counter sales without creating a work order.
- **Tenders & Registers:** Support cash, card, split payments, and store credit. Include register open/close counts, cash-drawer kick triggers, end-of-day Z-reports, thermal receipt printing, and returns/refunds (with restock vs. defective disposition).

### E. Online Sales & E-Commerce Integration
- **Order & Inventory Sync:** Provide a clean webhook/API integration layer (for WooCommerce, Shopify, or a lightweight built-in storefront + Stripe) that syncs product catalog and available stock.
- **Fulfillment Queue:** Incoming online orders automatically reserve stock at the designated fulfillment location, enter a Pick → Pack → Ship queue, and push tracking numbers back to the customer/storefront.

### F. Invoicing & Granular Tax Engine
- **Immutable Financial Snapshots:** Invoices must freeze line-item descriptions, prices, costs, and tax rates at creation—editing or deleting a part or tax rate later must never alter historical invoices.
- **Multi-Jurisdiction Tax:** Location-based tax rules split by state, county, and city, with per-item-type taxability (taxable physical parts vs. non-taxable labor/services) and customer-level tax-exempt overrides.
- **Payments & Output:** Track deposits, partial payments, and balances due. Generate clean PDF invoices with local system print support and email delivery.

### G. User Control, RBAC & Time Clock
- **Access Control:** Role-based permissions (`SuperAdmin`, `Manager`, `Tech`, `Counter/POS`) with fast **4-digit PIN or badge-barcode switching** at shared shop terminals.
- **Dual Time Tracking:**
  1. **Shift Clock:** Clock in/out, breaks, and payroll export per location.
  2. **Job Timer:** Start/stop billable labor timers directly on work orders (auto-calculating labor line items and tech efficiency metrics).

### H. Basic Expenses & Financial Reporting
- **Expense Ledger:** Log shop overhead, utilities, and parts POs with vendor, category, location, date, amount, and receipt photo/PDF uploads.
- **Reporting:** On-demand P&L summary (Revenue minus COGS and Expenses), sales tax liability reports broken down by jurisdiction, and inventory valuation reports—filterable by date range and location.

### I. Automatic Backups & Cloud Integration
- **Automated Backups:** Built-in scheduler running automated `pg_dump` database snapshots plus uploaded media/receipts. Enforce local retention policies (e.g., daily/weekly/monthly rotation).
- **Cloud Offsite Sync:** Encrypted upload of backups to configurable cloud targets (S3-compatible, Backblaze B2, Google Drive, or Nextcloud via `rclone`/native SDK) with status alerts on failure and a documented one-command restore process.
- **System Admin Console:** First-run setup wizard, live backup status, DB health/maintenance tools, and API key management.

## 4. Technical & Architectural Constraints
- **Database:** PostgreSQL with strict foreign keys, ACID transactions, `location_id` scoping, and audit trails.
- **Real-Time Sync:** Use WebSockets or Server-Sent Events (SSE) so work order updates, inventory deductions, and time clocks sync live across all open shop screens.
- **UI/UX:** Fast, keyboard- and scanner-friendly tabbed interface, instant global search, and light/dark themes.
- **API-First:** Document all endpoints (OpenAPI/Swagger) so external hardware (ESP32 scanners, label/receipt printers) and e-commerce webhooks integrate cleanly.

## 5. Immediate Agent Instructions (Plan Before Coding)
Do not write application code yet. Execute these steps first and wait for my approval:
1. **Audit:** Inspect the current repository, tech stack, and existing database schema.
2. **Schema Design:** Propose the complete relational PostgreSQL schema (tables, key columns, `location_id` scoping, immutable invoice tables, and audit logs).
3. **Phased Roadmap:** Break implementation into clear, testable milestones:
   - *Phase 1:* Multi-location core, Auth/RBAC/PINs, CRM, Inventory & Barcode API, Work Orders.
   - *Phase 2:* Procurement & Receiving, OTC POS, Granular Tax Engine, Invoicing & Payments, Time Clock.
   - *Phase 3:* Expense Ledger & P&L, Sales Tasks, Online Store Sync & Fulfillment, Automated Local/Cloud Backups & Admin Console.
4. **Clarifications:** Flag any architectural trade-offs (e.g., inventory costing method, e-commerce platform target, receipt printer protocol) before modifying any files.
