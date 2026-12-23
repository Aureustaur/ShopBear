# AGENTS.md — BenchBear / ShopBear Engineering Rules

This file defines mandatory coding standards, architectural guardrails, and workflow rules for all AI agents and contributors working on this repository.

## 1. White-Labeling & Branding (Zero Hardcoding)
- **Default Identity:** Ship with clean default **ShopBear** branding (name, logo, favicon, color palette, receipt/invoice headers, and email footers).
- **100% Configurable:** Never hardcode shop names, logos, addresses, tax IDs, or brand colors in components, PDFs, or emails.
- **Implementation:** Store all branding and theme tokens in a centralized `organization_settings` / `branding_config` database table (with per-location overrides where applicable) and inject colors via CSS custom properties (`--brand-primary`, `--brand-accent`, etc.).

## 2. Architecture & Code Quality
- **Strict Modularity:** Keep domains strictly separated (`work_orders`, `inventory`, `pos`, `procurement`, `invoicing`, `timeclock`, `users`, `backups`). Modules communicate through clean service interfaces—never reach directly into another module's internal tables to mutate state.
- **Strict Typing:** Enforce full static typing across backend and frontend (TypeScript `strict: true`, Pydantic/Python type hints, or Rust strict compiler checks). No `any` types or untyped dicts for core domain models.
- **Thin UI, Fat Services:** Keep all business logic (tax math, inventory deductions, costing, permissions) in the backend service layer. The frontend only renders state and calls documented API endpoints.
- **API-First:** Every new feature must expose clean, versioned REST endpoints (`/api/v1/...`) with up-to-date OpenAPI/Swagger schemas so hardware scanners and external integrations never break.
- **UI Consistency:** Use a single shared component library, consistent keyboard shortcuts, instant search patterns, and full light/dark theme support across every page.

## 3. Database & Financial Integrity (PostgreSQL)
- **Location Scoping:** Every operational table (inventory, bins, work orders, POS registers, invoices, expenses, shifts) must include a non-null `location_id` foreign key.
- **Immutable Financials:** Invoices, receipts, tax calculations, and payment records are append-only snapshots. Freeze item names, unit prices, costs, and tax rates at transaction time. Never mutate historical financial rows; handle corrections via credit memos, refunds, or void entries.
- **ACID & Concurrency:** Wrap all stock deductions, receiving put-aways, transfers, and POS checkouts in explicit database transactions with row-level locking to prevent negative or desynced inventory.
- **Migrations Only:** Never modify the database schema manually. Every schema change requires a versioned, reversible migration file.

## 4. Environment & Tooling Conventions
- **Target Hardware:** Keep memory and CPU footprints lean for local Linux servers (8GB RAM mini-PC class). Avoid heavy background bloat.
- **Shell Commands:** Format all terminal commands, scripts, and setup instructions for **Fish shell** compatibility (avoid Bash-only syntax like `export VAR=val`, `&&` chaining where Fish prefers `; and`, or Bash heredocs).
- **Offline-First Resilience:** External cloud calls (backups, e-commerce sync, supplier APIs, email/SMS) must run through async background queues with retry logic so internet drops never block local shop operations.

## 5. Agent Workflow & Definition of Done
- **Plan Before Editing:** For any new module or schema change, output a concise plan listing files to touch and edge cases before writing code.
- **Small, Atomic Changes:** Build one vertical slice at a time (Migration → Service → API → Tests → UI). Do not refactor unrelated modules in the same pass.
- **Mandatory Testing:** Any code touching **tax math, inventory counts, POS totals, or RBAC permissions** must include automated unit/integration tests. Run the test suite and linter before declaring a task complete.
- **No Silent Stubs:** Never leave placeholder `TODO` functions in critical paths without explicitly flagging them.
