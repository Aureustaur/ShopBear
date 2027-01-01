import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { PlatformError, getBranding, uuid } from './platform.js';
import { csvCell, inventoryValuation, invoiceReceivablesReport, liabilityBalancesReport, taxActivityReport, taxFilingForms, valuationQuery, type ValuationQuery } from './reports.js';
import { reportPdf, type PdfSection } from './report-pdf.js';

type Row = Record<string, unknown>;

export const balanceSheetOpeningQuery = z.object({ location_id: uuid }).strict();
export type BalanceSheetOpeningQuery = z.infer<typeof balanceSheetOpeningQuery>;
export const historicalVendorBillsQuery = valuationQuery.extend({
  as_of: valuationQuery.shape.as_of.unwrap().refine(value => !value.startsWith('0000-'), 'Use a valid date').optional(),
});

const isoDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date as YYYY-MM-DD')
  .refine(value => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, 'Use a valid date');
const moneyInput = (signed: boolean) => z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => (signed ? /^-?\d{1,10}(?:\.\d{1,2})?$/ : /^\d{1,10}(?:\.\d{1,2})?$/).test(value), 'Use a money amount with at most 2 places');

// Manager-only: save or change the opening cash and owner equity for one location.
export const balanceSheetOpeningWriteInput = z.object({
  as_of: isoDate,
  cash_amount: moneyInput(false),
  owner_equity_amount: moneyInput(true),
}).strict();
export type BalanceSheetOpeningWriteInput = z.infer<typeof balanceSheetOpeningWriteInput>;

// Manager-only: record an owner contribution or draw after the opening date.
export const balanceSheetOwnerMovementInput = z.object({
  movement_date: isoDate,
  kind: z.enum(['contribution', 'draw']),
  amount: moneyInput(false).refine(value => Number(value) > 0, 'Amount must be more than zero'),
  note: z.string().trim().max(400).optional(),
}).strict();
export type BalanceSheetOwnerMovementInput = z.infer<typeof balanceSheetOwnerMovementInput>;

// Manager-only: void an owner movement with a reason.
export const balanceSheetOwnerMovementVoidInput = z.object({
  reason: z.string().trim().min(1).max(400),
}).strict();
export type BalanceSheetOwnerMovementVoidInput = z.infer<typeof balanceSheetOwnerMovementVoidInput>;

// Manager-only: record a sales tax payment to a tax authority.
export const salesTaxRemittanceInput = z.object({
  remittance_date: isoDate,
  jurisdiction_level: z.enum(['state', 'county', 'city']),
  jurisdiction_name: z.string().trim().min(1).max(200),
  amount: moneyInput(false).refine(value => Number(value) > 0, 'Amount must be more than zero'),
  note: z.string().trim().max(400).optional(),
}).strict();
export type SalesTaxRemittanceInput = z.infer<typeof salesTaxRemittanceInput>;

// Manager-only: void a sales tax remittance with a reason.
export const salesTaxRemittanceVoidInput = z.object({
  reason: z.string().trim().min(1).max(400),
}).strict();
export type SalesTaxRemittanceVoidInput = z.infer<typeof salesTaxRemittanceVoidInput>;

// Manager-only: record a vendor bill owed for a location.
export const vendorBillInput = z.object({
  bill_date: isoDate,
  due_date: isoDate.optional(),
  vendor_id: uuid,
  bill_number: z.string().trim().max(100).optional(),
  amount: moneyInput(false).refine(value => Number(value) > 0, 'Amount must be more than zero'),
  note: z.string().trim().max(400).optional(),
}).strict().refine(input => !input.due_date || input.due_date >= input.bill_date, {
  message: 'due_date must not be before bill_date', path: ['due_date'],
});
export type VendorBillInput = z.infer<typeof vendorBillInput>;

// Manager-only: void a vendor bill with a reason.
export const vendorBillVoidInput = z.object({
  reason: z.string().trim().min(1).max(400),
}).strict();
export type VendorBillVoidInput = z.infer<typeof vendorBillVoidInput>;

// Manager-only: record a payment against one vendor bill.
export const vendorBillPaymentInput = z.object({
  bill_id: uuid,
  payment_date: isoDate,
  amount: moneyInput(false).refine(value => Number(value) > 0, 'Amount must be more than zero'),
  note: z.string().trim().max(400).optional(),
}).strict();
export type VendorBillPaymentInput = z.infer<typeof vendorBillPaymentInput>;

// Manager-only: void a vendor bill payment with a reason.
export const vendorBillPaymentVoidInput = z.object({
  reason: z.string().trim().min(1).max(400),
}).strict();
export type VendorBillPaymentVoidInput = z.infer<typeof vendorBillPaymentVoidInput>;

// Manager-only: record a fixed asset at cost for a location, with optional straight-line depreciation terms.
export const fixedAssetInput = z.object({
  name: z.string().trim().min(1).max(200),
  asset_tag: z.string().trim().max(100).optional(),
  acquired_date: isoDate,
  cost: moneyInput(false).refine(value => Number(value) > 0, 'Cost must be more than zero'),
  salvage_value: moneyInput(false).optional(),
  useful_life_months: z.number().int().min(1).max(600).optional(),
  note: z.string().trim().max(400).optional(),
}).strict().refine(input => !input.salvage_value || Number(input.salvage_value) < Number(input.cost), {
  message: 'salvage_value must be less than cost', path: ['salvage_value'],
});
export type FixedAssetInput = z.infer<typeof fixedAssetInput>;

// Manager-only: record the disposal of a fixed asset.
export const fixedAssetDisposalInput = z.object({
  disposal_date: isoDate,
  proceeds: moneyInput(false).optional(),
  reason: z.string().trim().min(1).max(400),
}).strict();
export type FixedAssetDisposalInput = z.infer<typeof fixedAssetDisposalInput>;

// Manager-only: void a fixed asset with a reason.
export const fixedAssetVoidInput = z.object({
  reason: z.string().trim().min(1).max(400),
}).strict();
export type FixedAssetVoidInput = z.infer<typeof fixedAssetVoidInput>;

// Manager-only: record one bank statement line for a bank account.
export const bankStatementLineInput = z.object({
  account_id: uuid,
  line_date: isoDate,
  description: z.string().trim().min(1).max(400),
  amount: moneyInput(true).refine(value => Number(value) !== 0, 'Amount must not be zero'),
  reference: z.string().trim().max(100).optional(),
  note: z.string().trim().max(400).optional(),
}).strict();
export type BankStatementLineInput = z.infer<typeof bankStatementLineInput>;

// Manager-only: match part or all of a bank statement line to one journal entry that touches the bank account.
export const bankStatementLineMatchInput = z.object({
  journal_entry_id: uuid,
  amount: moneyInput(true).refine(value => Number(value) !== 0, 'Match amount must not be zero').optional(),
}).strict();

export type BankStatementLineMatchInput = z.infer<typeof bankStatementLineMatchInput>;
export const bankStatementAutoMatchInput = z.object({
  location_id: uuid,
  date_window_days: z.number().int().min(0).max(30).optional(),
}).strict();
export const bankStatementImportInput = z.object({
  account_id: uuid,
  content: z.string().trim().min(1).max(1_000_000),
}).strict();
export type BankStatementImportInput = z.infer<typeof bankStatementImportInput>;

// Manager-only: set the base currency for one location.
export const currencySettingInput = z.object({
  base_currency: z.string().trim().regex(/^[A-Z]{3}$/, 'Use a 3-letter uppercase currency code'),
}).strict();
export type CurrencySettingInput = z.infer<typeof currencySettingInput>;

// Manager-only: record a manual exchange rate to the base currency.
export const exchangeRateInput = z.object({
  currency_code: z.string().trim().regex(/^[A-Z]{3}$/, 'Use a 3-letter uppercase currency code'),
  rate_to_base: z.union([z.string(), z.number().finite()]).transform(String)
    .refine(value => /^\d{1,10}(?:\.\d{1,10})?$/.test(value) && Number(value) > 0, 'Use a rate more than zero with at most 10 places'),
  effective_date: isoDate,
}).strict();
export type ExchangeRateInput = z.infer<typeof exchangeRateInput>;

export const filingFieldSources = [
  'jurisdiction_name', 'jurisdiction_level', 'rate', 'filing_period',
  'invoice_taxable_base', 'invoice_tax_collected', 'invoice_count',
  'pos_taxable_base', 'pos_tax_collected', 'pos_sale_count',
  'taxable_base', 'tax_collected',
] as const;
export type FilingFieldSource = (typeof filingFieldSources)[number];

// Manager-only: save a filing form layout for one jurisdiction at a location.
export const taxFormLayoutInput = z.object({
  jurisdiction_level: z.enum(['state', 'county', 'city']),
  jurisdiction_name: z.string().trim().min(1).max(200),
  form_title: z.string().trim().min(1).max(200),
  form_number: z.string().trim().max(100).optional(),
  account_reference: z.string().trim().max(100).optional(),
  fields: z.array(z.object({
    label: z.string().trim().min(1).max(100),
    source: z.enum(filingFieldSources),
  }).strict()).min(1).max(20).refine(fields => new Set(fields.map(field => field.source)).size === fields.length, 'Use each field source only once'),
  footer_text: z.string().trim().max(400).optional(),
}).strict();
export type TaxFormLayoutInput = z.infer<typeof taxFormLayoutInput>;

// Manager-only: create an e-filing submission record for one filing form and period.
export const taxFilingSubmissionInput = z.object({
  from: isoDate,
  to: isoDate,
  jurisdiction_level: z.enum(['state', 'county', 'city']),
  jurisdiction_name: z.string().trim().min(1).max(200),
  rate: z.union([z.string(), z.number().finite()]).transform(String)
    .refine(value => /^\d(?:\.\d{1,6})?$/.test(value) && Number(value) <= 1, 'Use a tax rate from 0 to 1 with at most 6 places'),
}).strict().refine(input => input.from <= input.to, { message: 'from must not be after to', path: ['from'] });
export type TaxFilingSubmissionInput = z.infer<typeof taxFilingSubmissionInput>;

// Manager-only: add a status event to an e-filing submission.
export const taxFilingSubmissionEventInput = z.object({
  status: z.enum(['submitted', 'accepted', 'rejected']),
  reference: z.string().trim().max(200).optional(),
  note: z.string().trim().max(400).optional(),
}).strict();
export type TaxFilingSubmissionEventInput = z.infer<typeof taxFilingSubmissionEventInput>;

// Manager-only: record a bank account for a location.
export const bankAccountInput = z.object({
  name: z.string().trim().min(1).max(200),
  account_reference: z.string().trim().max(40).optional(),
  note: z.string().trim().max(400).optional(),
}).strict();
export type BankAccountInput = z.infer<typeof bankAccountInput>;

// Manager-only: void a bank account with a reason.
export const bankAccountVoidInput = z.object({
  reason: z.string().trim().min(1).max(400),
}).strict();
export type BankAccountVoidInput = z.infer<typeof bankAccountVoidInput>;

// Manager-only: record a hand-entered bank statement balance for one account.
export const bankReconciliationInput = z.object({
  account_id: uuid,
  reconciliation_date: isoDate,
  statement_balance: moneyInput(true),
  note: z.string().trim().max(400).optional(),
}).strict();
export type BankReconciliationInput = z.infer<typeof bankReconciliationInput>;

// Manager-only: void a bank reconciliation with a reason.
export const bankReconciliationVoidInput = z.object({
  reason: z.string().trim().min(1).max(400),
}).strict();
export type BankReconciliationVoidInput = z.infer<typeof bankReconciliationVoidInput>;

const NOTES = [
  'Opening amounts are entered by hand. They are not calculated from the ledger.',
  'Owner contributions and draws after the opening date are tracked separately.',
  'Not a complete balance sheet: bank reconciliations record statement balances by hand and do not match individual transactions.',
];

const MOVEMENT_NOTES = [
  'Owner contributions add to cash and owner equity; draws subtract from cash and owner equity.',
  'Movements on or before the opening date are excluded from the balance sheet because they are part of the opening amounts.',
  'Voided movements stay in the list and are skipped by the balance sheet.',
];

const REMITTANCE_NOTES = [
  'Sales tax remittances reduce sales tax owed on the balance sheet. Record the amount paid to each tax authority and the date it was paid.',
  'Remittances on or before the as-of date reduce sales tax owed. Voided remittances stay in the list and are skipped by the balance sheet.',
  'Remittances do not change the cash line and are not posted to bank accounts.',
];

const BILL_NOTES = [
  'Vendor bills add to accounts payable on the balance sheet from the bill date.',
  'Voided bills stay in the list and are skipped by the balance sheet. Void the bill payments first to void a bill.',
  'Bill payments do not change the cash line and are not posted to bank accounts.',
];

const BILL_PAYMENT_NOTES = [
  'Vendor bill payments reduce accounts payable on the balance sheet. Record the amount paid on each bill and the date it was paid.',
  'Payments on or before the as-of date reduce accounts payable. Voided payments stay in the list and are skipped by the balance sheet.',
  'Bill payments do not change the cash line and are not posted to bank accounts.',
];

const FIXED_ASSET_NOTES = [
  'Fixed assets add to assets on the balance sheet at cost from the acquired date. Assets with no useful life are not depreciated.',
  'Voided assets stay in the list and are skipped by the balance sheet. A disposed asset cannot be voided.',
  'Straight-line depreciation counts full calendar months from the acquired month through the as-of date, capped at cost minus salvage value.',
  'An asset disposed on or before the as-of date is skipped by the balance sheet from the disposal date. Disposal proceeds do not change the cash line.',
];

const BANK_NOTES = [
  'Bank balances come from the latest non-voided reconciliation on or before the as-of date for each non-voided bank account. An account with no reconciliation on or before that date counts as zero.',
  'Reconciliations are statement balances typed in by hand from bank statements. They do not match individual transactions and do not change the cash line.',
  'Void the bank reconciliations first to void a bank account. Voided accounts and reconciliations stay in the list and are skipped by the balance sheet.',
];

const BANK_RECONCILIATION_NOTES = [
  'A reconciliation records the bank statement balance for one account on one date. Record the date of the statement and the closing balance on it.',
  'Balances can be negative when the account is overdrawn. Reconciliations on or before the as-of date are used by the balance sheet; the latest one for each account counts.',
  'These are statement balances typed in by hand. They do not match individual transactions and do not change the cash line.',
];

const OPENING_COLUMNS = sql`location_id, as_of::text AS as_of,
  cash_amount::text AS cash_amount, owner_equity_amount::text AS owner_equity_amount,
  entered_by, entered_at`;

const MOVEMENT_COLUMNS = sql`m.id, m.location_id, m.movement_date::text AS movement_date, m.kind, m.amount::text AS amount,
  m.note, m.entered_by, m.entered_at, v.id IS NOT NULL AS voided, v.reason AS void_reason`;

const REMITTANCE_COLUMNS = sql`r.id, r.location_id, r.remittance_date::text AS remittance_date, r.jurisdiction_level,
  r.jurisdiction_name, r.amount::text AS amount, r.note, r.entered_by, r.entered_at, v.id IS NOT NULL AS voided, v.reason AS void_reason`;

const BILL_COLUMNS = sql`b.id, b.location_id, b.vendor_id, v.name AS vendor_name, b.bill_date::text AS bill_date,
  b.due_date::text AS due_date, b.bill_number, b.amount::text AS amount, b.note, b.entered_by, b.entered_at,
  vd.id IS NOT NULL AS voided, vd.reason AS void_reason`;
const BILL_PAID = sql`COALESCE((SELECT sum(p.amount) FROM vendor_bill_payments p
  WHERE p.bill_id=b.id AND NOT EXISTS (SELECT 1 FROM vendor_bill_payment_voids pv WHERE pv.payment_id=p.id)), 0)::numeric(30,2)::text`;
const PAYMENT_COLUMNS = sql`p.id, p.location_id, p.bill_id, b.bill_date::text AS bill_date, v.name AS vendor_name,
  p.payment_date::text AS payment_date, p.amount::text AS amount, p.note, p.entered_by, p.entered_at,
  pv.id IS NOT NULL AS voided, pv.reason AS void_reason`;
const ASSET_COLUMNS = sql`a.id, a.location_id, a.name, a.asset_tag, a.acquired_date::text AS acquired_date,
  a.cost::text AS cost, a.useful_life_months, a.salvage_value::text AS salvage_value,
  d.disposal_date::text AS disposal_date, d.proceeds::text AS disposal_proceeds, d.reason AS disposal_reason,
  a.note, a.entered_by, a.entered_at, v.id IS NOT NULL AS voided, v.reason AS void_reason`;
const ASSET_DISPOSAL_JOIN = sql`LEFT JOIN fixed_asset_disposals d ON d.asset_id=a.id`;
const BANK_ACCOUNT_COLUMNS = sql`a.id, a.location_id, a.name, a.account_reference, a.note, a.entered_by, a.entered_at,
  av.id IS NOT NULL AS voided, av.reason AS void_reason,
  (SELECT r.statement_balance::text FROM bank_reconciliations r
    WHERE r.account_id=a.id AND NOT EXISTS (SELECT 1 FROM bank_reconciliation_voids rv WHERE rv.reconciliation_id=r.id)
    ORDER BY r.reconciliation_date DESC, r.entered_at DESC, r.id DESC LIMIT 1) AS latest_balance,
  (SELECT r.reconciliation_date::text FROM bank_reconciliations r
    WHERE r.account_id=a.id AND NOT EXISTS (SELECT 1 FROM bank_reconciliation_voids rv WHERE rv.reconciliation_id=r.id)
    ORDER BY r.reconciliation_date DESC, r.entered_at DESC, r.id DESC LIMIT 1) AS latest_date`;
const BANK_RECONCILIATION_COLUMNS = sql`r.id, r.location_id, r.account_id, a.name AS account_name,
  r.reconciliation_date::text AS reconciliation_date, r.statement_balance::text AS statement_balance, r.note,
  r.entered_by, r.entered_at, rv.id IS NOT NULL AS voided, rv.reason AS void_reason`;

const cents = (value: unknown): number => Math.round(Number(value ?? 0) * 100);
const money = (value: number): string => (value / 100).toFixed(2);
const text = (value: unknown): string => value === null || value === undefined ? '' : String(value).replace(/\s+/g, ' ').trim();

async function access(db: Kysely<unknown>, p: Principal | null, permission: string, location: string): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, permission, location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return p;
}

export async function balanceSheetOpeningReport(db: Kysely<unknown>, p: Principal | null, q: BalanceSheetOpeningQuery): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const row = (await sql<Row>`SELECT ${OPENING_COLUMNS}
    FROM balance_sheet_openings
    WHERE organization_id=${actor.orgId} AND location_id=${q.location_id}`.execute(db)).rows[0];
  return {
    location_id: q.location_id,
    opening: row ?? null,
    notes: NOTES,
  };
}

export async function saveBalanceSheetOpening(db: Kysely<unknown>, p: Principal | null, location: string, input: BalanceSheetOpeningWriteInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const before = (await sql<Row>`SELECT id, ${OPENING_COLUMNS}
      FROM balance_sheet_openings
      WHERE organization_id=${actor.orgId} AND location_id=${location} FOR UPDATE`.execute(trx)).rows[0] ?? null;
    const saved = (await sql<Row>`INSERT INTO balance_sheet_openings(organization_id, location_id, as_of, cash_amount, owner_equity_amount, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${input.as_of}::date, ${input.cash_amount}::numeric, ${input.owner_equity_amount}::numeric, ${actor.userId}, now())
      ON CONFLICT (location_id) DO UPDATE SET as_of=EXCLUDED.as_of, cash_amount=EXCLUDED.cash_amount,
        owner_equity_amount=EXCLUDED.owner_equity_amount, entered_by=EXCLUDED.entered_by, entered_at=now()
      RETURNING id, ${OPENING_COLUMNS}`.execute(trx)).rows[0];
    if (!saved || typeof saved.id !== 'string') throw new Error('Opening amount save failed');
    const opening = {
      location_id: saved.location_id, as_of: saved.as_of, cash_amount: saved.cash_amount,
      owner_equity_amount: saved.owner_equity_amount, entered_by: saved.entered_by, entered_at: saved.entered_at,
    };
    await auditAuth(trx, actor, before ? 'balance_sheet_opening.update' : 'balance_sheet_opening.create',
      'balance_sheet_opening', saved.id, location, { before, after: opening });
    return { location_id: location, opening, notes: NOTES };
  });
}

export async function balanceSheetOwnerMovementsReport(db: Kysely<unknown>, p: Principal | null, q: BalanceSheetOpeningQuery): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const movements = (await sql<Row>`SELECT ${MOVEMENT_COLUMNS}
    FROM balance_sheet_owner_movements m
    LEFT JOIN balance_sheet_owner_movement_voids v ON v.movement_id=m.id
    WHERE m.organization_id=${actor.orgId} AND m.location_id=${q.location_id}
    ORDER BY m.movement_date, m.entered_at, m.id`.execute(db)).rows;
  return { location_id: q.location_id, movements, notes: MOVEMENT_NOTES };
}

export async function createBalanceSheetOwnerMovement(db: Kysely<unknown>, p: Principal | null, location: string, input: BalanceSheetOwnerMovementInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const opening = (await sql<{ as_of: string }>`SELECT as_of::text AS as_of FROM balance_sheet_openings
      WHERE organization_id=${actor.orgId} AND location_id=${location} FOR SHARE`.execute(trx)).rows[0];
    if (opening && input.movement_date <= opening.as_of) throw new PlatformError('movement_date must be after the opening date', 400);
    const note = input.note ? input.note : null;
    const row = (await sql<Row>`INSERT INTO balance_sheet_owner_movements(organization_id, location_id, movement_date, kind, amount, note, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${input.movement_date}::date, ${input.kind}, ${input.amount}::numeric, ${note}, ${actor.userId}, now())
      RETURNING id, location_id, movement_date::text AS movement_date, kind, amount::text AS amount, note, entered_by, entered_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Owner movement save failed');
    const saved = { ...row, voided: false, void_reason: null };
    await auditAuth(trx, actor, 'balance_sheet_owner_movement.create', 'balance_sheet_owner_movement', row.id, location, saved);
    return saved;
  });
}

export async function voidBalanceSheetOwnerMovement(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const movement = (await sql<Row>`SELECT id, location_id, movement_date::text AS movement_date, kind, amount::text AS amount,
      note, entered_by, entered_at FROM balance_sheet_owner_movements
      WHERE organization_id=${actor.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!movement || typeof movement.location_id !== 'string') throw new PlatformError('Owner movement not found', 404);
    const location = movement.location_id;
    await access(trx, actor, 'reports.manage', location);
    const existing = (await sql<{ id: string }>`SELECT id FROM balance_sheet_owner_movement_voids WHERE movement_id=${id}`.execute(trx)).rows[0];
    if (existing) throw new PlatformError('Owner movement is already voided', 409);
    const row = (await sql<Row>`INSERT INTO balance_sheet_owner_movement_voids(organization_id, location_id, movement_id, reason, voided_by)
      VALUES (${actor.orgId}, ${location}, ${id}, ${reason}, ${actor.userId}) RETURNING id, reason, voided_by, created_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Owner movement void failed');
    await auditAuth(trx, actor, 'balance_sheet_owner_movement.void', 'balance_sheet_owner_movement', id, location, row);
    return { ...movement, voided: true, void_reason: row.reason };
  });
}

export async function salesTaxRemittancesReport(db: Kysely<unknown>, p: Principal | null, q: BalanceSheetOpeningQuery): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const remittances = (await sql<Row>`SELECT ${REMITTANCE_COLUMNS}
    FROM sales_tax_remittances r
    LEFT JOIN sales_tax_remittance_voids v ON v.remittance_id=r.id
    WHERE r.organization_id=${actor.orgId} AND r.location_id=${q.location_id}
    ORDER BY r.remittance_date, r.entered_at, r.id`.execute(db)).rows;
  return { location_id: q.location_id, remittances, notes: REMITTANCE_NOTES };
}

export async function createSalesTaxRemittance(db: Kysely<unknown>, p: Principal | null, location: string, input: SalesTaxRemittanceInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const note = input.note ? input.note : null;
    const row = (await sql<Row>`INSERT INTO sales_tax_remittances(organization_id, location_id, remittance_date, jurisdiction_level, jurisdiction_name, amount, note, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${input.remittance_date}::date, ${input.jurisdiction_level}, ${input.jurisdiction_name}, ${input.amount}::numeric, ${note}, ${actor.userId}, now())
      RETURNING id, location_id, remittance_date::text AS remittance_date, jurisdiction_level, jurisdiction_name, amount::text AS amount, note, entered_by, entered_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Sales tax remittance save failed');
    const saved = { ...row, voided: false, void_reason: null };
    await auditAuth(trx, actor, 'sales_tax_remittance.create', 'sales_tax_remittance', row.id, location, saved);
    return saved;
  });
}

export async function voidSalesTaxRemittance(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const remittance = (await sql<Row>`SELECT id, location_id, remittance_date::text AS remittance_date, jurisdiction_level,
      jurisdiction_name, amount::text AS amount, note, entered_by, entered_at FROM sales_tax_remittances
      WHERE organization_id=${actor.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!remittance || typeof remittance.location_id !== 'string') throw new PlatformError('Sales tax remittance not found', 404);
    const location = remittance.location_id;
    await access(trx, actor, 'reports.manage', location);
    const existing = (await sql<{ id: string }>`SELECT id FROM sales_tax_remittance_voids WHERE remittance_id=${id}`.execute(trx)).rows[0];
    if (existing) throw new PlatformError('Sales tax remittance is already voided', 409);
    const row = (await sql<Row>`INSERT INTO sales_tax_remittance_voids(organization_id, location_id, remittance_id, reason, voided_by)
      VALUES (${actor.orgId}, ${location}, ${id}, ${reason}, ${actor.userId}) RETURNING id, reason, voided_by, created_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Sales tax remittance void failed');
    await auditAuth(trx, actor, 'sales_tax_remittance.void', 'sales_tax_remittance', id, location, row);
    return { ...remittance, voided: true, void_reason: row.reason };
  });
}

const withBillBalances = (row: Row): Row => {
  const paid = cents(row.paid_amount);
  return { ...row, paid_amount: money(paid), balance: money(cents(row.amount) - paid) };
};

export async function vendorBillsReport(db: Kysely<unknown>, p: Principal | null, q: BalanceSheetOpeningQuery): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const rows = (await sql<Row>`SELECT ${BILL_COLUMNS}, ${BILL_PAID} AS paid_amount
    FROM vendor_bills b
    JOIN vendors v ON v.organization_id=b.organization_id AND v.id=b.vendor_id
    LEFT JOIN vendor_bill_voids vd ON vd.bill_id=b.id
    WHERE b.organization_id=${actor.orgId} AND b.location_id=${q.location_id}
    ORDER BY b.bill_date, b.entered_at, b.id`.execute(db)).rows;
  return { location_id: q.location_id, bills: rows.map(withBillBalances), notes: BILL_NOTES };
}

export async function historicalVendorBillsReport(db: Kysely<unknown>, p: Principal | null, q: z.infer<typeof historicalVendorBillsQuery>): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const date = (await sql<{ as_of: string }>`SELECT COALESCE(${q.as_of ?? null}::date, CURRENT_DATE)::text AS as_of`.execute(db)).rows[0]?.as_of;
  if (!date) throw new Error('As-of date not returned');
  const rows = (await sql<Row & { total_owed: string }>`WITH balances AS (
    SELECT b.id, b.vendor_id, v.name AS vendor_name, b.bill_date, b.due_date, b.bill_number, b.amount,
      COALESCE((SELECT sum(p.amount) FROM vendor_bill_payments p
        WHERE p.organization_id=b.organization_id AND p.location_id=b.location_id AND p.bill_id=b.id
          AND p.payment_date <= ${date}::date AND p.entered_at::date <= ${date}::date
          AND NOT EXISTS (SELECT 1 FROM vendor_bill_payment_voids pv
            WHERE pv.organization_id=p.organization_id AND pv.location_id=p.location_id AND pv.payment_id=p.id
              AND pv.created_at::date <= ${date}::date)), 0) AS paid
    FROM vendor_bills b
    JOIN vendors v ON v.organization_id=b.organization_id AND v.id=b.vendor_id
    WHERE b.organization_id=${actor.orgId} AND b.location_id=${q.location_id}
      AND b.bill_date <= ${date}::date AND b.entered_at::date <= ${date}::date
      AND NOT EXISTS (SELECT 1 FROM vendor_bill_voids bv
        WHERE bv.organization_id=b.organization_id AND bv.location_id=b.location_id AND bv.bill_id=b.id
          AND bv.created_at::date <= ${date}::date)
  ) SELECT id, vendor_id, vendor_name, bill_date::text AS bill_date, due_date::text AS due_date, bill_number,
      amount::numeric(30,2)::text AS amount, paid::numeric(30,2)::text AS paid,
      (amount - paid)::numeric(30,2)::text AS balance,
      sum(amount - paid) OVER ()::numeric(30,2)::text AS total_owed
    FROM balances ORDER BY bill_date, id`.execute(db)).rows;
  return { location_id: q.location_id, as_of: date,
    bills: rows.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'total_owed'))), total_owed: rows[0]?.total_owed ?? '0.00',
    notes: [
      'Bills and payments are included only when both their dated and saved dates are on or before the selected date. Voids apply from their saved date.',
      'This shows recorded bills, not everything owed. Vendor names are current, not historical.',
      'Dates use the database session time zone. Saved timestamps use the start of the database operation, not its commit time; late commits can change past results.',
      'The existing balance sheet excludes all currently voided bills and payments, so its accounts payable can differ from this historical report.',
      'Manual accounting entries are separate and are not included. This is not a complete balance sheet.',
    ] };
}

export async function createVendorBill(db: Kysely<unknown>, p: Principal | null, location: string, input: VendorBillInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const vendor = (await sql<{ name: string }>`SELECT name FROM vendors
      WHERE organization_id=${actor.orgId} AND id=${input.vendor_id}`.execute(trx)).rows[0];
    if (!vendor) throw new PlatformError('Vendor not found', 404);
    const billNumber = input.bill_number ? input.bill_number : null;
    const note = input.note ? input.note : null;
    const row = (await sql<Row>`INSERT INTO vendor_bills(organization_id, location_id, vendor_id, bill_date, due_date, bill_number, amount, note, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${input.vendor_id}, ${input.bill_date}::date, ${input.due_date ?? null}::date, ${billNumber}, ${input.amount}::numeric, ${note}, ${actor.userId}, now())
      RETURNING id, location_id, vendor_id, bill_date::text AS bill_date, due_date::text AS due_date, bill_number, amount::text AS amount, note, entered_by, entered_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Vendor bill save failed');
    const saved: Row = { ...row, vendor_name: vendor.name, paid_amount: '0.00', balance: row.amount, voided: false, void_reason: null };
    await auditAuth(trx, actor, 'vendor_bill.create', 'vendor_bill', row.id, location, saved);
    return saved;
  });
}

export async function voidVendorBill(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const bill = (await sql<Row>`SELECT ${BILL_COLUMNS}, ${BILL_PAID} AS paid_amount
      FROM vendor_bills b
      JOIN vendors v ON v.organization_id=b.organization_id AND v.id=b.vendor_id
      LEFT JOIN vendor_bill_voids vd ON vd.bill_id=b.id
      WHERE b.organization_id=${actor.orgId} AND b.id=${id} FOR UPDATE OF b`.execute(trx)).rows[0];
    if (!bill || typeof bill.location_id !== 'string') throw new PlatformError('Vendor bill not found', 404);
    const location = bill.location_id;
    await access(trx, actor, 'reports.manage', location);
    if (bill.voided) throw new PlatformError('Vendor bill is already voided', 409);
    const activePayments = (await sql<{ n: string }>`SELECT count(*)::text AS n FROM vendor_bill_payments p
      WHERE p.bill_id=${id} AND NOT EXISTS (SELECT 1 FROM vendor_bill_payment_voids pv WHERE pv.payment_id=p.id)`.execute(trx)).rows[0];
    if (activePayments && activePayments.n !== '0') throw new PlatformError('Void the vendor bill payments first', 409);
    const voidRow = (await sql<Row>`INSERT INTO vendor_bill_voids(organization_id, location_id, bill_id, reason, voided_by)
      VALUES (${actor.orgId}, ${location}, ${id}, ${reason}, ${actor.userId}) RETURNING id, reason, voided_by, created_at`.execute(trx)).rows[0];
    if (!voidRow) throw new Error('Vendor bill void failed');
    await auditAuth(trx, actor, 'vendor_bill.void', 'vendor_bill', id, location, voidRow);
    return withBillBalances({ ...bill, voided: true, void_reason: voidRow.reason });
  });
}

export async function vendorBillPaymentsReport(db: Kysely<unknown>, p: Principal | null, q: BalanceSheetOpeningQuery): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const payments = (await sql<Row>`SELECT ${PAYMENT_COLUMNS}
    FROM vendor_bill_payments p
    JOIN vendor_bills b ON b.location_id=p.location_id AND b.id=p.bill_id
    JOIN vendors v ON v.organization_id=b.organization_id AND v.id=b.vendor_id
    LEFT JOIN vendor_bill_payment_voids pv ON pv.payment_id=p.id
    WHERE p.organization_id=${actor.orgId} AND p.location_id=${q.location_id}
    ORDER BY p.payment_date, p.entered_at, p.id`.execute(db)).rows;
  return { location_id: q.location_id, payments, notes: BILL_PAYMENT_NOTES };
}

export async function createVendorBillPayment(db: Kysely<unknown>, p: Principal | null, location: string, input: VendorBillPaymentInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const bill = (await sql<{ id: string; bill_date: string; amount: string; vendor_name: string; void_id: string | null }>`SELECT b.id,
        b.bill_date::text AS bill_date, b.amount::text AS amount, v.name AS vendor_name,
        (SELECT bv.id FROM vendor_bill_voids bv WHERE bv.bill_id=b.id) AS void_id
      FROM vendor_bills b JOIN vendors v ON v.organization_id=b.organization_id AND v.id=b.vendor_id
      WHERE b.organization_id=${actor.orgId} AND b.location_id=${location} AND b.id=${input.bill_id}
      FOR UPDATE OF b`.execute(trx)).rows[0];
    if (!bill) throw new PlatformError('Vendor bill not found', 404);
    if (bill.void_id) throw new PlatformError('Vendor bill is voided', 409);
    if (input.payment_date < bill.bill_date) throw new PlatformError('payment_date must not be before the bill date', 400);
    const paid = (await sql<{ paid: string }>`SELECT COALESCE(sum(p.amount), 0)::numeric(30,2)::text AS paid
      FROM vendor_bill_payments p
      WHERE p.bill_id=${bill.id} AND NOT EXISTS (SELECT 1 FROM vendor_bill_payment_voids pv WHERE pv.payment_id=p.id)`.execute(trx)).rows[0];
    if (!paid) throw new Error('Vendor bill payment totals not returned');
    if (cents(paid.paid) + cents(input.amount) > cents(bill.amount)) throw new PlatformError('Payment is more than the vendor bill balance', 400);
    const note = input.note ? input.note : null;
    const row = (await sql<Row>`INSERT INTO vendor_bill_payments(organization_id, location_id, bill_id, payment_date, amount, note, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${bill.id}, ${input.payment_date}::date, ${input.amount}::numeric, ${note}, ${actor.userId}, now())
      RETURNING id, location_id, bill_id, payment_date::text AS payment_date, amount::text AS amount, note, entered_by, entered_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Vendor bill payment save failed');
    const saved: Row = { ...row, bill_date: bill.bill_date, vendor_name: bill.vendor_name, voided: false, void_reason: null };
    await auditAuth(trx, actor, 'vendor_bill_payment.create', 'vendor_bill_payment', row.id, location, saved);
    return saved;
  });
}

export async function voidVendorBillPayment(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const payment = (await sql<Row>`SELECT ${PAYMENT_COLUMNS}
      FROM vendor_bill_payments p
      JOIN vendor_bills b ON b.location_id=p.location_id AND b.id=p.bill_id
      JOIN vendors v ON v.organization_id=b.organization_id AND v.id=b.vendor_id
      LEFT JOIN vendor_bill_payment_voids pv ON pv.payment_id=p.id
      WHERE p.organization_id=${actor.orgId} AND p.id=${id} FOR UPDATE OF p`.execute(trx)).rows[0];
    if (!payment || typeof payment.location_id !== 'string') throw new PlatformError('Vendor bill payment not found', 404);
    const location = payment.location_id;
    await access(trx, actor, 'reports.manage', location);
    if (payment.voided) throw new PlatformError('Vendor bill payment is already voided', 409);
    const row = (await sql<Row>`INSERT INTO vendor_bill_payment_voids(organization_id, location_id, payment_id, reason, voided_by)
      VALUES (${actor.orgId}, ${location}, ${id}, ${reason}, ${actor.userId}) RETURNING id, reason, voided_by, created_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Vendor bill payment void failed');
    await auditAuth(trx, actor, 'vendor_bill_payment.void', 'vendor_bill_payment', id, location, row);
    return { ...payment, voided: true, void_reason: row.reason };
  });
}

export async function fixedAssetsReport(db: Kysely<unknown>, p: Principal | null, q: BalanceSheetOpeningQuery): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const assets = (await sql<Row>`SELECT ${ASSET_COLUMNS}
    FROM fixed_assets a
    ${ASSET_DISPOSAL_JOIN}
    LEFT JOIN fixed_asset_voids v ON v.asset_id=a.id
    WHERE a.organization_id=${actor.orgId} AND a.location_id=${q.location_id}
    ORDER BY a.acquired_date, a.entered_at, a.id`.execute(db)).rows;
  return { location_id: q.location_id, assets, notes: FIXED_ASSET_NOTES };
}

export async function createFixedAsset(db: Kysely<unknown>, p: Principal | null, location: string, input: FixedAssetInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const assetTag = input.asset_tag ? input.asset_tag : null;
    const note = input.note ? input.note : null;
    const salvage = input.salvage_value ?? '0';
    const life = input.useful_life_months ?? null;
    const row = (await sql<Row>`INSERT INTO fixed_assets(organization_id, location_id, name, asset_tag, acquired_date, cost, salvage_value, useful_life_months, note, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${input.name}, ${assetTag}, ${input.acquired_date}::date, ${input.cost}::numeric, ${salvage}::numeric, ${life}, ${note}, ${actor.userId}, now())
      RETURNING id, location_id, name, asset_tag, acquired_date::text AS acquired_date, cost::text AS cost,
        useful_life_months, salvage_value::text AS salvage_value, note, entered_by, entered_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Fixed asset save failed');
    const saved: Row = { ...row, disposal_date: null, disposal_proceeds: null, disposal_reason: null, voided: false, void_reason: null };
    await auditAuth(trx, actor, 'fixed_asset.create', 'fixed_asset', row.id, location, saved);
    return saved;
  });
}

export async function disposeFixedAsset(db: Kysely<unknown>, p: Principal | null, id: string, input: FixedAssetDisposalInput): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const asset = (await sql<Row>`SELECT ${ASSET_COLUMNS}
      FROM fixed_assets a
      ${ASSET_DISPOSAL_JOIN}
      LEFT JOIN fixed_asset_voids v ON v.asset_id=a.id
      WHERE a.organization_id=${actor.orgId} AND a.id=${id} FOR UPDATE OF a`.execute(trx)).rows[0];
    if (!asset || typeof asset.location_id !== 'string') throw new PlatformError('Fixed asset not found', 404);
    const location = asset.location_id;
    await access(trx, actor, 'reports.manage', location);
    if (asset.voided) throw new PlatformError('Fixed asset is voided', 409);
    if (asset.disposal_date) throw new PlatformError('Fixed asset is already disposed', 409);
    if (input.disposal_date < String(asset.acquired_date)) throw new PlatformError('disposal_date must not be before the acquired date', 400);
    const proceeds = input.proceeds ?? '0';
    const row = (await sql<Row>`INSERT INTO fixed_asset_disposals(organization_id, location_id, asset_id, disposal_date, proceeds, reason, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${id}, ${input.disposal_date}::date, ${proceeds}::numeric, ${input.reason}, ${actor.userId}, now())
      RETURNING id, disposal_date::text AS disposal_date, proceeds::text AS proceeds, reason, entered_by, entered_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Fixed asset disposal save failed');
    const saved: Row = { ...asset, disposal_date: row.disposal_date, disposal_proceeds: row.proceeds, disposal_reason: row.reason };
    await auditAuth(trx, actor, 'fixed_asset.dispose', 'fixed_asset', id, location, saved);
    return saved;
  });
}

export async function voidFixedAsset(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const asset = (await sql<Row>`SELECT ${ASSET_COLUMNS}
      FROM fixed_assets a
      ${ASSET_DISPOSAL_JOIN}
      LEFT JOIN fixed_asset_voids v ON v.asset_id=a.id
      WHERE a.organization_id=${actor.orgId} AND a.id=${id} FOR UPDATE OF a`.execute(trx)).rows[0];
    if (!asset || typeof asset.location_id !== 'string') throw new PlatformError('Fixed asset not found', 404);
    const location = asset.location_id;
    await access(trx, actor, 'reports.manage', location);
    if (asset.voided) throw new PlatformError('Fixed asset is already voided', 409);
    if (asset.disposal_date) throw new PlatformError('A disposed fixed asset cannot be voided', 409);
    const row = (await sql<Row>`INSERT INTO fixed_asset_voids(organization_id, location_id, asset_id, reason, voided_by)
      VALUES (${actor.orgId}, ${location}, ${id}, ${reason}, ${actor.userId}) RETURNING id, reason, voided_by, created_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Fixed asset void failed');
    await auditAuth(trx, actor, 'fixed_asset.void', 'fixed_asset', id, location, row);
    return { ...asset, voided: true, void_reason: row.reason };
  });
}

export async function bankAccountsReport(db: Kysely<unknown>, p: Principal | null, q: BalanceSheetOpeningQuery): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const accounts = (await sql<Row>`SELECT ${BANK_ACCOUNT_COLUMNS}
    FROM bank_accounts a
    LEFT JOIN bank_account_voids av ON av.account_id=a.id
    WHERE a.organization_id=${actor.orgId} AND a.location_id=${q.location_id}
    ORDER BY a.name, a.id`.execute(db)).rows;
  return { location_id: q.location_id, accounts, notes: BANK_NOTES };
}

export async function createBankAccount(db: Kysely<unknown>, p: Principal | null, location: string, input: BankAccountInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const reference = input.account_reference ? input.account_reference : null;
    const note = input.note ? input.note : null;
    const row = (await sql<Row>`INSERT INTO bank_accounts(organization_id, location_id, name, account_reference, note, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${input.name}, ${reference}, ${note}, ${actor.userId}, now())
      RETURNING id, location_id, name, account_reference, note, entered_by, entered_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Bank account save failed');
    const saved: Row = { ...row, voided: false, void_reason: null, latest_balance: null, latest_date: null };
    await auditAuth(trx, actor, 'bank_account.create', 'bank_account', row.id, location, saved);
    return saved;
  });
}

export async function voidBankAccount(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const account = (await sql<Row>`SELECT ${BANK_ACCOUNT_COLUMNS}
      FROM bank_accounts a
      LEFT JOIN bank_account_voids av ON av.account_id=a.id
      WHERE a.organization_id=${actor.orgId} AND a.id=${id} FOR UPDATE OF a`.execute(trx)).rows[0];
    if (!account || typeof account.location_id !== 'string') throw new PlatformError('Bank account not found', 404);
    const location = account.location_id;
    await access(trx, actor, 'reports.manage', location);
    if (account.voided) throw new PlatformError('Bank account is already voided', 409);
    const active = (await sql<{ n: string }>`SELECT count(*)::text AS n FROM bank_reconciliations r
      WHERE r.account_id=${id} AND NOT EXISTS (SELECT 1 FROM bank_reconciliation_voids rv WHERE rv.reconciliation_id=r.id)`.execute(trx)).rows[0];
    if (active && active.n !== '0') throw new PlatformError('Void the bank reconciliations first', 409);
    const row = (await sql<Row>`INSERT INTO bank_account_voids(organization_id, location_id, account_id, reason, voided_by)
      VALUES (${actor.orgId}, ${location}, ${id}, ${reason}, ${actor.userId}) RETURNING id, reason, voided_by, created_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Bank account void failed');
    await auditAuth(trx, actor, 'bank_account.void', 'bank_account', id, location, row);
    return { ...account, voided: true, void_reason: row.reason };
  });
}

export async function bankReconciliationsReport(db: Kysely<unknown>, p: Principal | null, q: BalanceSheetOpeningQuery): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const reconciliations = (await sql<Row>`SELECT ${BANK_RECONCILIATION_COLUMNS}
    FROM bank_reconciliations r
    JOIN bank_accounts a ON a.location_id=r.location_id AND a.id=r.account_id
    LEFT JOIN bank_reconciliation_voids rv ON rv.reconciliation_id=r.id
    WHERE r.organization_id=${actor.orgId} AND r.location_id=${q.location_id}
    ORDER BY r.reconciliation_date, r.entered_at, r.id`.execute(db)).rows;
  return { location_id: q.location_id, reconciliations, notes: BANK_RECONCILIATION_NOTES };
}

export async function createBankReconciliation(db: Kysely<unknown>, p: Principal | null, location: string, input: BankReconciliationInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const account = (await sql<{ id: string; name: string; void_id: string | null }>`SELECT a.id, a.name,
        (SELECT av.id FROM bank_account_voids av WHERE av.account_id=a.id) AS void_id
      FROM bank_accounts a
      WHERE a.organization_id=${actor.orgId} AND a.location_id=${location} AND a.id=${input.account_id}
      FOR UPDATE`.execute(trx)).rows[0];
    if (!account) throw new PlatformError('Bank account not found', 404);
    if (account.void_id) throw new PlatformError('Bank account is voided', 409);
    const duplicate = (await sql<{ id: string }>`SELECT r.id FROM bank_reconciliations r
      WHERE r.account_id=${account.id} AND r.reconciliation_date=${input.reconciliation_date}::date
        AND NOT EXISTS (SELECT 1 FROM bank_reconciliation_voids rv WHERE rv.reconciliation_id=r.id)`.execute(trx)).rows[0];
    if (duplicate) throw new PlatformError('A reconciliation for this bank account and date already exists', 409);
    const note = input.note ? input.note : null;
    const row = (await sql<Row>`INSERT INTO bank_reconciliations(organization_id, location_id, account_id, reconciliation_date, statement_balance, note, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${account.id}, ${input.reconciliation_date}::date, ${input.statement_balance}::numeric, ${note}, ${actor.userId}, now())
      RETURNING id, location_id, account_id, reconciliation_date::text AS reconciliation_date, statement_balance::text AS statement_balance,
        note, entered_by, entered_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Bank reconciliation save failed');
    const saved: Row = { ...row, account_name: account.name, voided: false, void_reason: null };
    await auditAuth(trx, actor, 'bank_reconciliation.create', 'bank_reconciliation', row.id, location, saved);
    return saved;
  });
}

export async function voidBankReconciliation(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const reconciliation = (await sql<Row>`SELECT ${BANK_RECONCILIATION_COLUMNS}
      FROM bank_reconciliations r
      JOIN bank_accounts a ON a.location_id=r.location_id AND a.id=r.account_id
      LEFT JOIN bank_reconciliation_voids rv ON rv.reconciliation_id=r.id
      WHERE r.organization_id=${actor.orgId} AND r.id=${id} FOR UPDATE OF r`.execute(trx)).rows[0];
    if (!reconciliation || typeof reconciliation.location_id !== 'string') throw new PlatformError('Bank reconciliation not found', 404);
    const location = reconciliation.location_id;
    await access(trx, actor, 'reports.manage', location);
    if (reconciliation.voided) throw new PlatformError('Bank reconciliation is already voided', 409);
    const row = (await sql<Row>`INSERT INTO bank_reconciliation_voids(organization_id, location_id, reconciliation_id, reason, voided_by)
      VALUES (${actor.orgId}, ${location}, ${id}, ${reason}, ${actor.userId}) RETURNING id, reason, voided_by, created_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Bank reconciliation void failed');
    await auditAuth(trx, actor, 'bank_reconciliation.void', 'bank_reconciliation', id, location, row);
    return { ...reconciliation, voided: true, void_reason: row.reason };
  });
}

// Balance sheet as of one date, built from the opening amounts and the existing reports.
// Assets are cash, invoice receivables, inventory at cost, fixed assets at cost, and bank balances; liabilities are store credit, customer deposits, sales tax owed, and accounts payable.
// Owner equity is the entered opening amount. The check line is assets minus liabilities minus equity.
export async function balanceSheetReport(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const asOfRow = (await sql<{ as_of: string }>`SELECT to_char(COALESCE(${q.as_of ?? null}::date, CURRENT_DATE), 'YYYY-MM-DD') AS as_of`.execute(db)).rows[0];
  if (!asOfRow) throw new Error('As-of date not returned');
  const asOf = asOfRow.as_of;
  const opening = (await sql<{ as_of: string; cash_amount: string; owner_equity_amount: string }>`SELECT as_of::text AS as_of,
      cash_amount::text AS cash_amount, owner_equity_amount::text AS owner_equity_amount
    FROM balance_sheet_openings
    WHERE organization_id=${actor.orgId} AND location_id=${q.location_id}`.execute(db)).rows[0] ?? null;
  if (opening && opening.as_of > asOf) throw new PlatformError('as_of must not be before the opening date', 400);
  const owner = (await sql<{ contributions: string; draws: string }>`SELECT
      COALESCE(sum(m.amount) FILTER (WHERE m.kind='contribution'), 0)::numeric(30,2)::text AS contributions,
      COALESCE(sum(m.amount) FILTER (WHERE m.kind='draw'), 0)::numeric(30,2)::text AS draws
    FROM balance_sheet_owner_movements m
    WHERE m.organization_id=${actor.orgId} AND m.location_id=${q.location_id}
      AND m.movement_date <= ${asOf}::date
      AND (${opening?.as_of ?? null}::date IS NULL OR m.movement_date > ${opening?.as_of ?? null}::date)
      AND NOT EXISTS (SELECT 1 FROM balance_sheet_owner_movement_voids v WHERE v.movement_id=m.id)`.execute(db)).rows[0];
  if (!owner) throw new Error('Owner movement totals not returned');
  const posCash = (await sql<{ cash_sales: string; cash_refunds: string }>`SELECT
      COALESCE(sum(amount) FILTER (WHERE sale_id IS NOT NULL), 0)::numeric(30,2)::text AS cash_sales,
      COALESCE(sum(amount) FILTER (WHERE refund_id IS NOT NULL), 0)::numeric(30,2)::text AS cash_refunds
    FROM pos_payments
    WHERE organization_id=${actor.orgId} AND location_id=${q.location_id} AND tender_type='cash'
      AND created_at::date <= ${asOf}::date
      AND (${opening?.as_of ?? null}::date IS NULL OR created_at::date > ${opening?.as_of ?? null}::date)`.execute(db)).rows[0];
  if (!posCash) throw new Error('POS cash totals not returned');
  const remitted = (await sql<{ remitted: string }>`SELECT COALESCE(sum(r.amount), 0)::numeric(30,2)::text AS remitted
    FROM sales_tax_remittances r
    WHERE r.organization_id=${actor.orgId} AND r.location_id=${q.location_id}
      AND r.remittance_date <= ${asOf}::date
      AND NOT EXISTS (SELECT 1 FROM sales_tax_remittance_voids v WHERE v.remittance_id=r.id)`.execute(db)).rows[0];
  if (!remitted) throw new Error('Sales tax remittance totals not returned');
  const payable = (await sql<{ bills: string; payments: string }>`SELECT
      COALESCE((SELECT sum(b.amount) FROM vendor_bills b
        WHERE b.organization_id=${actor.orgId} AND b.location_id=${q.location_id}
          AND b.bill_date <= ${asOf}::date
          AND NOT EXISTS (SELECT 1 FROM vendor_bill_voids v WHERE v.bill_id=b.id)), 0)::numeric(30,2)::text AS bills,
      COALESCE((SELECT sum(p.amount) FROM vendor_bill_payments p
        JOIN vendor_bills b ON b.location_id=p.location_id AND b.id=p.bill_id
        WHERE p.organization_id=${actor.orgId} AND p.location_id=${q.location_id}
          AND p.payment_date <= ${asOf}::date
          AND NOT EXISTS (SELECT 1 FROM vendor_bill_payment_voids pv WHERE pv.payment_id=p.id)
          AND NOT EXISTS (SELECT 1 FROM vendor_bill_voids bv WHERE bv.bill_id=b.id)), 0)::numeric(30,2)::text AS payments`.execute(db)).rows[0];
  if (!payable) throw new Error('Vendor bill totals not returned');
  const fixed = (await sql<{ cost: string; accumulated_depreciation: string }>`SELECT COALESCE(sum(a.cost), 0)::numeric(30,2)::text AS cost,
      COALESCE(sum(CASE WHEN a.useful_life_months IS NULL THEN 0 ELSE
        LEAST(a.cost - a.salvage_value,
          ROUND((a.cost - a.salvage_value) * LEAST(a.useful_life_months,
            GREATEST(0, (EXTRACT(YEAR FROM ${asOf}::date) - EXTRACT(YEAR FROM a.acquired_date)) * 12
              + (EXTRACT(MONTH FROM ${asOf}::date) - EXTRACT(MONTH FROM a.acquired_date)))) / a.useful_life_months, 2))
      END), 0)::numeric(30,2)::text AS accumulated_depreciation
    FROM fixed_assets a
    LEFT JOIN fixed_asset_disposals d ON d.asset_id=a.id
    LEFT JOIN fixed_asset_voids v ON v.asset_id=a.id
    WHERE a.organization_id=${actor.orgId} AND a.location_id=${q.location_id}
      AND a.acquired_date <= ${asOf}::date AND v.id IS NULL
      AND (d.disposal_date IS NULL OR d.disposal_date > ${asOf}::date)`.execute(db)).rows[0];
  if (!fixed) throw new Error('Fixed asset totals not returned');
  const bank = (await sql<{ balance: string }>`SELECT COALESCE(sum(latest.statement_balance), 0)::numeric(30,2)::text AS balance
    FROM (SELECT DISTINCT ON (r.account_id) r.statement_balance
      FROM bank_reconciliations r
      JOIN bank_accounts a ON a.location_id=r.location_id AND a.id=r.account_id
      WHERE r.organization_id=${actor.orgId} AND r.location_id=${q.location_id}
        AND r.reconciliation_date <= ${asOf}::date
        AND NOT EXISTS (SELECT 1 FROM bank_reconciliation_voids rv WHERE rv.reconciliation_id=r.id)
        AND NOT EXISTS (SELECT 1 FROM bank_account_voids av WHERE av.account_id=a.id)
      ORDER BY r.account_id, r.reconciliation_date DESC, r.entered_at DESC, r.id DESC) latest`.execute(db)).rows[0];
  if (!bank) throw new Error('Bank balance totals not returned');
  const dated = { location_id: q.location_id, as_of: asOf };
  const [receivables, valuation, liabilities, taxActivity] = await Promise.all([
    invoiceReceivablesReport(db, p, dated),
    inventoryValuation(db, p, dated),
    liabilityBalancesReport(db, p, dated),
    taxActivityReport(db, p, { location_id: q.location_id, to: asOf }),
  ]);
  const openingCash = cents(opening?.cash_amount ?? 0);
  const openingEquity = cents(opening?.owner_equity_amount ?? 0);
  const cashSales = cents(posCash.cash_sales);
  const cashRefunds = cents(posCash.cash_refunds);
  const contributions = cents(owner.contributions);
  const draws = cents(owner.draws);
  const cash = openingCash + cashSales - cashRefunds + contributions - draws;
  const invoiceReceivables = cents(receivables.outstanding_balance);
  const inventory = cents(valuation.total_value);
  const fixedAssets = cents(fixed.cost);
  const accumulatedDepreciation = cents(fixed.accumulated_depreciation);
  const netFixedAssets = fixedAssets - accumulatedDepreciation;
  const bankBalances = cents(bank.balance);
  const totalAssets = cash + invoiceReceivables + inventory + netFixedAssets + bankBalances;
  const storeCredit = cents(liabilities.store_credit_balance);
  const customerDeposits = cents(liabilities.deposit_balance);
  const salesTaxCollected = cents(taxActivity.total_net_tax);
  const salesTaxRemitted = cents(remitted.remitted);
  const salesTaxOwed = salesTaxCollected - salesTaxRemitted;
  const vendorBillsTotal = cents(payable.bills);
  const vendorBillPayments = cents(payable.payments);
  const accountsPayable = vendorBillsTotal - vendorBillPayments;
  const totalLiabilities = storeCredit + customerDeposits + salesTaxOwed + accountsPayable;
  const ownerEquity = openingEquity + contributions - draws;
  const check = totalAssets - totalLiabilities - ownerEquity;
  return {
    location_id: q.location_id, as_of: asOf,
    opening_as_of: opening?.as_of ?? null,
    opening_cash: money(openingCash), pos_cash_sales: money(cashSales), pos_cash_refunds: money(cashRefunds),
    owner_contributions: money(contributions), owner_draws: money(draws), cash: money(cash),
    invoice_receivables: money(invoiceReceivables), inventory: money(inventory), fixed_assets: money(fixedAssets),
    accumulated_depreciation: money(accumulatedDepreciation), fixed_assets_net: money(netFixedAssets),
    bank_balances: money(bankBalances), total_assets: money(totalAssets),
    store_credit: money(storeCredit), customer_deposits: money(customerDeposits),
    sales_tax_collected: money(salesTaxCollected), sales_tax_remitted: money(salesTaxRemitted), sales_tax_owed: money(salesTaxOwed),
    vendor_bills_total: money(vendorBillsTotal), vendor_bill_payments: money(vendorBillPayments), accounts_payable: money(accountsPayable),
    total_liabilities: money(totalLiabilities),
    opening_owner_equity: money(openingEquity), owner_equity: money(ownerEquity), check: money(check),
    notes: [
      'Assets are cash, invoice receivables, inventory at weighted average cost, fixed assets at cost less accumulated depreciation, and bank balances. Liabilities are store credit, customer deposits, sales tax owed, and accounts payable.',
      'Sales tax owed is net tax activity through the as-of date (issued invoice tax less voided invoice tax, plus POS sale tax less POS refund tax) minus recorded sales tax remittances through that date. It can be negative when remittances are more than recorded tax activity. Remittances do not change the cash line and are not posted to bank accounts.',
      opening
        ? `Cash is the opening cash at ${opening.as_of} plus POS cash sales less POS cash refunds, owner contributions, and owner draws after that date through the as-of date. POS session opening floats are not added again.`
        : 'No opening amounts are saved, so opening cash and owner equity are zero and all recorded POS cash activity and owner movements through the as-of date are included.',
      'Accounts payable is non-voided vendor bills dated on or before the as-of date minus non-voided bill payments dated on or before that date. Bill payments do not change the cash line and are not posted to bank accounts.',
      'Fixed assets are non-voided assets acquired on or before the as-of date and not disposed on or before that date, at cost. Straight-line depreciation counts full calendar months from the acquired month through the as-of date and stops at cost minus salvage value; assets with no useful life are not depreciated. Disposal proceeds do not change the cash line.',
      'Bank balances are the latest non-voided reconciliation on or before the as-of date for each non-voided bank account. An account with no reconciliation on or before that date counts as zero. Reconciliations are statement balances typed in by hand; they do not match individual transactions and do not change the cash line.',
      'Owner equity is the opening amount plus owner contributions minus owner draws after the opening date. Earnings are not included, so the check line (assets minus liabilities minus equity) is not expected to be zero.',
      'This is not a complete balance sheet. Full accrual accounting remains open. Bank reconciliations record statement balances by hand and do not match individual transactions. Dates use the database session time zone and timestamps use transaction-start time, not commit time.',
    ],
  };
}

export async function balanceSheetCsv(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<string> {
  const report = await balanceSheetReport(db, p, q);
  const lines = ['section,key,value'];
  const add = (...values: unknown[]) => lines.push(values.map(csvCell).join(','));
  add('report', 'location_id', report.location_id);
  add('report', 'as_of', report.as_of);
  add('report', 'opening_as_of', report.opening_as_of ?? '');
  for (const key of ['opening_cash', 'pos_cash_sales', 'pos_cash_refunds', 'owner_contributions', 'owner_draws', 'cash']) add('assets', key, report[key]);
  for (const key of ['invoice_receivables', 'inventory', 'fixed_assets', 'accumulated_depreciation', 'fixed_assets_net', 'bank_balances']) add('assets', key, report[key]);
  add('assets', 'total_assets', report.total_assets);
  for (const key of ['sales_tax_collected', 'sales_tax_remitted', 'sales_tax_owed']) add('tax', key, report[key]);
  for (const key of ['store_credit', 'customer_deposits', 'sales_tax_owed', 'vendor_bills_total', 'vendor_bill_payments', 'accounts_payable']) add('liabilities', key, report[key]);
  add('liabilities', 'total_liabilities', report.total_liabilities);
  for (const key of ['opening_owner_equity', 'owner_contributions', 'owner_draws', 'owner_equity']) add('equity', key, report[key]);
  add('check', 'assets_minus_liabilities_minus_equity', report.check);
  for (const note of Array.isArray(report.notes) ? report.notes : []) add('note', '', note);
  return `${lines.join('\n')}\n`;
}

async function pdfIdentity(db: Kysely<unknown>, orgId: string, location: string): Promise<{ branding: Row; location: Row }> {
  const branding = await getBranding(db, location);
  const loc = (await sql<Row>`SELECT name, address_line1, address_line2, city, region, county, postal_code, country, phone, email
    FROM locations WHERE organization_id=${orgId} AND id=${location}`.execute(db)).rows[0] ?? {};
  return { branding, location: loc };
}

export async function balanceSheetPdf(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await balanceSheetReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const asOf = text(report.as_of);
  const afterOpening = report.opening_as_of !== null && report.opening_as_of !== undefined;
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Assets' },
    { kind: 'summary', rows: [
      { label: afterOpening ? `Opening cash (at ${text(report.opening_as_of)})` : 'Opening cash', value: text(report.opening_cash) },
      { label: afterOpening ? 'POS cash sales after opening date' : 'POS cash sales through as-of date', value: text(report.pos_cash_sales) },
      { label: afterOpening ? 'POS cash refunds after opening date' : 'POS cash refunds through as-of date', value: text(report.pos_cash_refunds) },
      { label: afterOpening ? 'Owner contributions after opening date' : 'Owner contributions through as-of date', value: text(report.owner_contributions) },
      { label: afterOpening ? 'Owner draws after opening date' : 'Owner draws through as-of date', value: text(report.owner_draws) },
      { label: 'Cash', value: text(report.cash) },
      { label: 'Invoice receivables', value: text(report.invoice_receivables) },
      { label: 'Inventory at cost', value: text(report.inventory) },
      { label: 'Fixed assets at cost', value: text(report.fixed_assets) },
      { label: 'Accumulated depreciation', value: text(report.accumulated_depreciation) },
      { label: 'Fixed assets, net', value: text(report.fixed_assets_net) },
      { label: 'Bank balances', value: text(report.bank_balances) },
      { label: 'Total assets', value: text(report.total_assets), strong: true },
    ] },
    { kind: 'heading', text: 'Liabilities' },
    { kind: 'summary', rows: [
      { label: 'Store credit', value: text(report.store_credit) },
      { label: 'Customer deposits', value: text(report.customer_deposits) },
      { label: 'Sales tax collected', value: text(report.sales_tax_collected) },
      { label: 'Sales tax remitted', value: text(report.sales_tax_remitted) },
      { label: 'Sales tax owed', value: text(report.sales_tax_owed) },
      { label: 'Vendor bills', value: text(report.vendor_bills_total) },
      { label: 'Vendor bill payments', value: text(report.vendor_bill_payments) },
      { label: 'Accounts payable', value: text(report.accounts_payable) },
      { label: 'Total liabilities', value: text(report.total_liabilities), strong: true },
    ] },
    { kind: 'heading', text: 'Owner equity and check' },
    { kind: 'summary', rows: [
      { label: 'Opening owner equity', value: text(report.opening_owner_equity) },
      { label: 'Owner contributions', value: text(report.owner_contributions) },
      { label: 'Owner draws', value: text(report.owner_draws) },
      { label: 'Owner equity', value: text(report.owner_equity) },
      { label: 'Check line: assets minus liabilities minus equity', value: text(report.check), strong: true },
    ] },
    ...notes,
  ];
  return {
    pdf: reportPdf({ title: 'Balance Sheet', subtitle: `As of ${asOf}`, sections }, branding, location),
    filename: `balance-sheet-${asOf}.pdf`,
  };
}

const BANK_LINE_NOTES = [
  'Bank statement lines are entered by hand and stay unchanged. Void a line with a reason; a line with any active match must be unmatched first.',
  'A match links part or all of a statement line to one journal entry in the same location whose bank line has the same direction. Positive amounts are deposits (debit bank) and negative amounts are withdrawals (credit bank). The active matches on a line or entry can add up to its full amount, but not more.',
  'Matching and unmatching do not change any report, cash balance, or journal entry. Automatic matching matches exact remaining amounts only, preferring the closest entry date and then the oldest entry; partial matches are manual.',
  'CSV import accepts date, description, and signed amount columns, with optional reference and note columns. Rows with the same account, date, description, amount, and reference as an existing line are skipped.',
  'Automatic bank reconciliation balance adjustments are not open statement lines.',
];

const toCents = (value: unknown): number => {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(value).trim());
  if (!match) throw new PlatformError('Use a money amount with at most 2 places', 400);
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0')));
};
const fromCents = (cents: number): string => {
  const sign = cents < 0 ? '-' : ''; const abs = Math.abs(cents);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
};

const CURRENCY_NOTES = [
  'The base currency is the currency used for converted totals. It does not change stored amounts or add conversion to invoices or other reports.',
  'Exchange rates are entered by hand or imported from an optional feed, and stay unchanged. The latest rate on or before a date is used.',
  'Converted e-commerce totals are shown in the base currency and leave the original per-currency rows unchanged.',
];

const RATE_NOTES = [
  'An exchange rate says how many base currency units equal one unit of the currency on the effective date. Manual rates and optional feed imports are stored together and are not fetched automatically.',
  'Rates are append-only. Add a newer rate with the same currency and a later effective date to change future conversions.',
  'No rate on or before an order date leaves that order out of converted totals.',
];

const EXCHANGE_RATE_FEED_NOTES = [
  'The exchange-rate feed is optional. Set EXCHANGE_RATE_FEED_URL to an http or https URL that returns the JSON feed contract.',
  'A manager starts each import by hand. There is no schedule, no automatic retry, and no built-in provider, API key, or rate history download.',
  'The feed must return the location base currency and one rate per currency for one as-of date. Imported rates are stored beside manual rates with their source name and never change or delete old rows.',
];

const EXCHANGE_RATE_IMPORT_NOTES = [
  'Imported rates use the source name from the feed and the feed as-of date. Only that one date is imported; earlier dates are not filled.',
  'Rates for the base currency and identical rows with the same currency, date, and value are skipped. A newer imported row changes later conversions by save order.',
];

const TAX_LAYOUT_NOTES = [
  'A layout changes the title, reference fields, ordered rows, and footer of the printable filing form for one jurisdiction at this location.',
  'Rows use the filing worksheet values at print time. A jurisdiction with no layout keeps the standard form.',
  'Layouts are a presentation choice only. They do not change tax amounts or create an official government form.',
];

const TAX_SUBMISSION_NOTES = [
  'Submissions are recorded for your records only. ShopBear does not send anything to a tax authority, and the export is a plain JSON file, not an official government e-filing format.',
  'Submission amounts come from the filing worksheet at creation time and stay unchanged. Status events are append-only and cannot be changed or deleted.',
  'Status moves from draft to submitted, then to accepted or rejected. A rejected submission can be followed by a new submission.',
];

export type BankStatementLineQuery = BalanceSheetOpeningQuery;

export async function bankStatementLinesReport(db: Kysely<unknown>, p: Principal | null, q: BankStatementLineQuery): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const raw = (await sql<Row>`SELECT l.id, l.location_id, l.account_id, a.name AS account_name, l.line_date::text AS line_date,
      l.description, l.amount::text AS amount, l.reference, l.note, l.entered_by, l.entered_at,
      v.id IS NOT NULL AS voided, v.reason AS void_reason,
      COALESCE(t.matched_amount, 0)::numeric(30,2)::text AS matched_amount, COALESCE(t.active_match_count, 0) AS active_match_count,
      m.id AS match_id, m.journal_entry_id, m.matched_by, m.matched_at, e.entry_date::text AS entry_date, e.note AS entry_note
    FROM bank_statement_lines l
    JOIN bank_accounts a ON a.location_id=l.location_id AND a.id=l.account_id
    LEFT JOIN bank_statement_line_voids v ON v.line_id=l.id
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS active_match_count, COALESCE(sum(mm.amount), 0)::numeric(30,2) AS matched_amount
      FROM bank_statement_line_matches mm
      WHERE mm.line_id=l.id AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=mm.id)
    ) t ON true
    LEFT JOIN LATERAL (
      SELECT mm.id, mm.journal_entry_id, mm.matched_by, mm.matched_at FROM bank_statement_line_matches mm
      WHERE mm.line_id=l.id AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=mm.id)
      ORDER BY mm.matched_at DESC, mm.id DESC LIMIT 1
    ) m ON true
    LEFT JOIN journal_entries e ON e.id=m.journal_entry_id AND e.location_id=l.location_id
    WHERE l.organization_id=${actor.orgId} AND l.location_id=${q.location_id}
    ORDER BY l.line_date, l.entered_at, l.id`.execute(db)).rows;
  const activeMatches = (await sql<Row>`SELECT m.id, m.location_id, m.line_id, m.journal_entry_id,
      m.amount::numeric(30,2)::text AS amount, m.matched_by, m.matched_at, false AS voided, NULL::text AS void_reason,
      e.entry_date::text AS entry_date, e.note AS entry_note
    FROM bank_statement_line_matches m
    JOIN bank_statement_lines l ON l.location_id=m.location_id AND l.id=m.line_id
    JOIN journal_entries e ON e.location_id=m.location_id AND e.id=m.journal_entry_id
    WHERE m.organization_id=${actor.orgId} AND m.location_id=${q.location_id}
      AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id)
    ORDER BY m.matched_at, m.id`.execute(db)).rows;
  const matchesByLine = new Map<string, Row[]>();
  for (const match of activeMatches) {
    const lineId = String(match.line_id);
    matchesByLine.set(lineId, [...(matchesByLine.get(lineId) ?? []), match]);
  }
  const lines = raw.map(row => {
    const remaining = fromCents(toCents(row.amount) - toCents(row.matched_amount));
    const activeCount = Number(row.active_match_count);
    return {
      ...row,
      active_match_count: undefined,
      matched: activeCount > 0 && remaining === '0.00',
      partially_matched: activeCount > 0 && remaining !== '0.00',
      remaining_amount: remaining,
      match_id: row.match_id ?? null,
      journal_entry_id: row.journal_entry_id ?? null,
      matched_by: row.matched_by ?? null,
      matched_at: row.matched_at ?? null,
      entry_date: row.entry_date ?? null,
      entry_note: row.entry_note ?? null,
      matches: matchesByLine.get(String(row.id)) ?? [],
    };
  });
  const openEntries = (await sql<Row>`SELECT e.id AS journal_entry_id, e.entry_date::text AS entry_date, e.note,
      sum(l.debit - l.credit)::numeric(30,2)::text AS bank_amount,
      mm.matched::numeric(30,2)::text AS matched_amount,
      (sum(l.debit - l.credit) - mm.matched)::numeric(30,2)::text AS remaining_amount
    FROM journal_entries e
    JOIN journal_lines l ON l.location_id=e.location_id AND l.entry_id=e.id AND l.account_code='bank'
    JOIN LATERAL (
      SELECT COALESCE(sum(m.amount), 0)::numeric(30,2) AS matched FROM bank_statement_line_matches m
      WHERE m.journal_entry_id=e.id
        AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id)
    ) mm ON true
    WHERE e.organization_id=${actor.orgId} AND e.location_id=${q.location_id}
      AND e.source_type NOT IN ('bank_reconciliation','bank_reconciliation_void','bank_reconciliation_adjustment')
    GROUP BY e.id, e.entry_date, e.note, e.entered_at, mm.matched
    HAVING sum(l.debit - l.credit) <> 0 AND sum(l.debit - l.credit) - mm.matched <> 0
    ORDER BY e.entry_date, e.entered_at, e.id`.execute(db)).rows;
  return { location_id: q.location_id, lines, open_entries: openEntries, notes: BANK_LINE_NOTES };
}

function parseCsvRows(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < content.length; index++) {
    const char = content[index];
    if (quoted) {
      if (char === '"' && content[index + 1] === '"') { cell += '"'; index++; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(cell.trim()); cell = ''; }
    else if (char === '\n') { row.push(cell.trim()); rows.push(row); row = []; cell = ''; }
    else if (char !== '\r') cell += char;
  }
  if (quoted) throw new PlatformError('CSV has an unclosed quote', 400);
  if (cell.length > 0 || row.length > 0) { row.push(cell.trim()); rows.push(row); }
  return rows.filter(item => item.some(value => value.length > 0));
}

export async function importBankStatementLines(db: Kysely<unknown>, p: Principal | null, location: string, input: BankStatementImportInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  const parsedRows = parseCsvRows(input.content);
  if (parsedRows.length < 2) throw new PlatformError('CSV must have a header row and at least one data row', 400);
  const header = parsedRows[0]!.map(value => value.toLowerCase());
  const column = (...names: string[]) => names.map(name => header.indexOf(name)).find(index => index >= 0) ?? -1;
  const dateIndex = column('date', 'line_date');
  const descriptionIndex = column('description', 'memo', 'details');
  const amountIndex = column('amount');
  const referenceIndex = column('reference', 'ref');
  const noteIndex = column('note');
  if (dateIndex < 0 || descriptionIndex < 0 || amountIndex < 0) throw new PlatformError('CSV must have date, description, and amount columns', 400);
  return db.transaction().execute(async trx => {
    const account = (await sql<{ id: string; name: string; void_id: string | null }>`SELECT a.id, a.name,
        (SELECT av.id FROM bank_account_voids av WHERE av.account_id=a.id) AS void_id
      FROM bank_accounts a WHERE a.organization_id=${actor.orgId} AND a.location_id=${location} AND a.id=${input.account_id} FOR UPDATE`.execute(trx)).rows[0];
    if (!account) throw new PlatformError('Bank account not found', 404);
    if (account.void_id) throw new PlatformError('Bank account is voided', 409);
    const existing = (await sql<{ line_date: string; description: string; amount: string; reference: string | null }>`SELECT l.line_date::text AS line_date, l.description, l.amount::numeric(30,2)::text AS amount, l.reference
      FROM bank_statement_lines l WHERE l.organization_id=${actor.orgId} AND l.location_id=${location} AND l.account_id=${account.id}`.execute(trx)).rows;
    const seen = new Set(existing.map(row => `${row.line_date}|${row.description}|${row.amount}|${row.reference ?? ''}`));
    const imported: Row[] = [];
    const skipped: Row[] = [];
    for (let index = 1; index < parsedRows.length; index++) {
      const row = parsedRows[index]!;
      const rowNumber = index + 1;
      const candidate = {
        account_id: account.id, line_date: row[dateIndex] ?? '', description: row[descriptionIndex] ?? '', amount: row[amountIndex] ?? '',
        ...(referenceIndex >= 0 && row[referenceIndex] ? { reference: row[referenceIndex] } : {}),
        ...(noteIndex >= 0 && row[noteIndex] ? { note: row[noteIndex] } : {}),
      };
      const parsed = bankStatementLineInput.safeParse(candidate);
      if (!parsed.success) throw new PlatformError(`Row ${rowNumber}: ${parsed.error.issues[0]?.message ?? 'Invalid row'}`, 400);
      const value = parsed.data;
      const key = `${value.line_date}|${value.description}|${fromCents(toCents(value.amount))}|${value.reference ?? ''}`;
      if (seen.has(key)) { skipped.push({ row_number: rowNumber, reason: 'Duplicate line' }); continue; }
      seen.add(key);
      const line = (await sql<Row>`INSERT INTO bank_statement_lines(organization_id, location_id, account_id, line_date, description, amount, reference, note, entered_by, entered_at)
        VALUES (${actor.orgId}, ${location}, ${account.id}, ${value.line_date}::date, ${value.description}, ${value.amount}::numeric, ${value.reference ?? null}, ${value.note ?? null}, ${actor.userId}, now())
        RETURNING id, location_id, account_id, line_date::text AS line_date, description, amount::numeric(30,2)::text AS amount, reference, note, entered_by, entered_at`.execute(trx)).rows[0];
      if (!line || typeof line.id !== 'string') throw new Error('Bank statement line import failed');
      const saved: Row = { ...line, account_name: account.name, voided: false, void_reason: null, matched: false, partially_matched: false,
        matched_amount: '0.00', remaining_amount: line.amount, match_id: null, journal_entry_id: null, entry_date: null, entry_note: null,
        matched_by: null, matched_at: null, matches: [] };
      await auditAuth(trx, actor, 'bank_statement_line.import', 'bank_statement_line', line.id, location, { row_number: rowNumber, ...saved });
      imported.push(saved);
    }
    return { location_id: location, account_id: account.id, imported_count: imported.length, skipped_count: skipped.length, imported, skipped, notes: BANK_LINE_NOTES };
  });
}

export async function createBankStatementLine(db: Kysely<unknown>, p: Principal | null, location: string, input: BankStatementLineInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const account = (await sql<{ id: string; name: string; void_id: string | null }>`SELECT a.id, a.name,
        (SELECT av.id FROM bank_account_voids av WHERE av.account_id=a.id) AS void_id
      FROM bank_accounts a WHERE a.organization_id=${actor.orgId} AND a.location_id=${location} AND a.id=${input.account_id} FOR UPDATE`.execute(trx)).rows[0];
    if (!account) throw new PlatformError('Bank account not found', 404);
    if (account.void_id) throw new PlatformError('Bank account is voided', 409);
    const reference = input.reference ? input.reference : null;
    const note = input.note ? input.note : null;
    const row = (await sql<Row>`INSERT INTO bank_statement_lines(organization_id, location_id, account_id, line_date, description, amount, reference, note, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${account.id}, ${input.line_date}::date, ${input.description}, ${input.amount}::numeric, ${reference}, ${note}, ${actor.userId}, now())
      RETURNING id, location_id, account_id, line_date::text AS line_date, description, amount::text AS amount, reference, note, entered_by, entered_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Bank statement line save failed');
    const saved: Row = { ...row, account_name: account.name, voided: false, void_reason: null, matched: false,
      partially_matched: false, matched_amount: '0.00', remaining_amount: row.amount, match_id: null,
      journal_entry_id: null, entry_date: null, entry_note: null, matched_by: null, matched_at: null, matches: [] };
    await auditAuth(trx, actor, 'bank_statement_line.create', 'bank_statement_line', row.id, location, saved);
    return saved;
  });
}

export async function voidBankStatementLine(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const line = (await sql<Row>`SELECT l.id, l.location_id, l.account_id, a.name AS account_name, l.line_date::text AS line_date,
        l.description, l.amount::text AS amount, l.reference, l.note, l.entered_by, l.entered_at,
        v.id IS NOT NULL AS voided, v.reason AS void_reason
      FROM bank_statement_lines l
      JOIN bank_accounts a ON a.location_id=l.location_id AND a.id=l.account_id
      LEFT JOIN bank_statement_line_voids v ON v.line_id=l.id
      WHERE l.organization_id=${actor.orgId} AND l.id=${id} FOR UPDATE OF l`.execute(trx)).rows[0];
    if (!line || typeof line.location_id !== 'string') throw new PlatformError('Bank statement line not found', 404);
    const location = line.location_id;
    await access(trx, actor, 'reports.manage', location);
    if (line.voided) throw new PlatformError('Bank statement line is already voided', 409);
    const activeMatch = (await sql<{ id: string }>`SELECT m.id FROM bank_statement_line_matches m
      WHERE m.line_id=${id} AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id)`.execute(trx)).rows[0];
    if (activeMatch) throw new PlatformError('Unmatch the statement line first', 409);
    const row = (await sql<Row>`INSERT INTO bank_statement_line_voids(organization_id, location_id, line_id, reason, voided_by)
      VALUES (${actor.orgId}, ${location}, ${id}, ${reason}, ${actor.userId}) RETURNING id, reason, voided_by, created_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Bank statement line void failed');
    await auditAuth(trx, actor, 'bank_statement_line.void', 'bank_statement_line', id, location, row);
    return { ...line, voided: true, void_reason: row.reason, matched: false, partially_matched: false,
      matched_amount: '0.00', remaining_amount: line.amount, match_id: null, journal_entry_id: null,
      entry_date: null, entry_note: null, matched_by: null, matched_at: null, matches: [] };
  });
}

const MATCH_COLUMNS = sql`m.id, m.location_id, m.line_id, m.journal_entry_id, m.amount::numeric(30,2)::text AS amount,
  m.matched_by, m.matched_at, mv.id IS NOT NULL AS voided, mv.reason AS void_reason`;

export async function matchBankStatementLine(db: Kysely<unknown>, p: Principal | null, lineId: string, input: BankStatementLineMatchInput): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const line = (await sql<{ id: string; location_id: string; amount: string; matched_amount: string; void_id: string | null }>`SELECT l.id, l.location_id,
        l.amount::text AS amount,
        COALESCE((SELECT sum(m.amount) FROM bank_statement_line_matches m WHERE m.line_id=l.id
          AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id)), 0)::numeric(30,2)::text AS matched_amount,
        (SELECT v.id FROM bank_statement_line_voids v WHERE v.line_id=l.id) AS void_id
      FROM bank_statement_lines l WHERE l.organization_id=${actor.orgId} AND l.id=${lineId} FOR UPDATE OF l`.execute(trx)).rows[0];
    if (!line || typeof line.location_id !== 'string') throw new PlatformError('Bank statement line not found', 404);
    const location = line.location_id;
    await access(trx, actor, 'reports.manage', location);
    if (line.void_id) throw new PlatformError('Bank statement line is voided', 409);
    const lineRemaining = toCents(line.amount) - toCents(line.matched_amount);
    if (lineRemaining === 0) throw new PlatformError('Bank statement line is already matched', 409);
    const entry = (await sql<{ id: string; entry_date: string; note: string | null }>`SELECT e.id, e.entry_date::text AS entry_date, e.note
      FROM journal_entries e WHERE e.organization_id=${actor.orgId} AND e.location_id=${location} AND e.id=${input.journal_entry_id}
      FOR UPDATE`.execute(trx)).rows[0];
    if (!entry) throw new PlatformError('Journal entry not found', 404);
    const entryMatched = (await sql<{ matched_amount: string }>`SELECT COALESCE(sum(m.amount), 0)::numeric(30,2)::text AS matched_amount
      FROM bank_statement_line_matches m WHERE m.journal_entry_id=${entry.id}
        AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id)`.execute(trx)).rows[0];
    const bank = (await sql<{ bank_amount: string }>`SELECT COALESCE(sum(debit - credit), 0)::numeric(30,2)::text AS bank_amount
      FROM journal_lines WHERE entry_id=${entry.id} AND location_id=${location} AND account_code='bank'`.execute(trx)).rows[0];
    const bankCents = toCents(bank?.bank_amount ?? '0.00');
    const entryRemaining = bankCents - toCents(entryMatched?.matched_amount ?? '0.00');
    if (entryRemaining === 0) throw new PlatformError('Journal entry is already matched', 409);
    const matchCents = input.amount !== undefined ? toCents(input.amount) : lineRemaining;
    if (matchCents === 0) throw new PlatformError('Match amount must not be zero', 400);
    if (Math.sign(matchCents) !== Math.sign(lineRemaining)) throw new PlatformError('Match amount must have the same direction as the statement line', 400);
    if (bankCents === 0 || Math.sign(matchCents) !== Math.sign(bankCents)) {
      throw new PlatformError('The statement amount must have the same direction as the bank line on the journal entry', 400);
    }
    if (Math.abs(matchCents) > Math.abs(lineRemaining)) throw new PlatformError('Match amount is more than the remaining statement amount', 400);
    if (Math.abs(matchCents) > Math.abs(entryRemaining)) throw new PlatformError('Match amount is more than the remaining bank entry amount', 400);
    const row = (await sql<Row>`INSERT INTO bank_statement_line_matches(organization_id, location_id, line_id, journal_entry_id, amount, matched_by, matched_at)
      VALUES (${actor.orgId}, ${location}, ${lineId}, ${entry.id}, ${fromCents(matchCents)}::numeric, ${actor.userId}, now())
      RETURNING id, location_id, line_id, journal_entry_id, amount::numeric(30,2)::text AS amount, matched_by, matched_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Bank statement line match save failed');
    const saved: Row = { ...row, voided: false, void_reason: null, entry_date: entry.entry_date, entry_note: entry.note };
    await auditAuth(trx, actor, 'bank_statement_line.match', 'bank_statement_line_match', row.id, location, saved);
    return saved;
  });
}

const daysBetween = (left: string, right: string): number =>
  Math.abs(Date.parse(`${left}T00:00:00Z`) - Date.parse(`${right}T00:00:00Z`)) / 86400000;

export async function autoMatchBankStatementLines(db: Kysely<unknown>, p: Principal | null, location: string, dateWindowDays: number | null = null): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    await access(trx, actor, 'reports.manage', location);
    const run = (await sql<{ id: string }>`INSERT INTO bank_statement_line_match_runs(organization_id, location_id, date_window_days, created_by)
      VALUES (${actor.orgId}, ${location}, ${dateWindowDays}, ${actor.userId}) RETURNING id`.execute(trx)).rows[0];
    if (!run) throw new Error('Bank statement match run save failed');
    const lines = (await sql<{ id: string; line_date: string; amount: string; matched_amount: string }>`SELECT l.id, l.line_date::text AS line_date,
        l.amount::text AS amount,
        COALESCE((SELECT sum(m.amount) FROM bank_statement_line_matches m WHERE m.line_id=l.id
          AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id)), 0)::numeric(30,2)::text AS matched_amount
      FROM bank_statement_lines l
      WHERE l.organization_id=${actor.orgId} AND l.location_id=${location}
        AND NOT EXISTS (SELECT 1 FROM bank_statement_line_voids v WHERE v.line_id=l.id)
      ORDER BY l.line_date, l.entered_at, l.id`.execute(trx)).rows;
    const entries = (await sql<{ journal_entry_id: string; entry_date: string; note: string | null; bank_amount: string; matched_amount: string }>`SELECT e.id AS journal_entry_id, e.entry_date::text AS entry_date, e.note,
        sum(l.debit - l.credit)::numeric(30,2)::text AS bank_amount,
        mm.matched::numeric(30,2)::text AS matched_amount
      FROM journal_entries e
      JOIN journal_lines l ON l.location_id=e.location_id AND l.entry_id=e.id AND l.account_code='bank'
      JOIN LATERAL (
        SELECT COALESCE(sum(m.amount), 0)::numeric(30,2) AS matched FROM bank_statement_line_matches m
        WHERE m.journal_entry_id=e.id
          AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id)
      ) mm ON true
      WHERE e.organization_id=${actor.orgId} AND e.location_id=${location}
        AND e.source_type NOT IN ('bank_reconciliation','bank_reconciliation_void','bank_reconciliation_adjustment')
      GROUP BY e.id, e.entry_date, e.note, e.entered_at, mm.matched
      HAVING sum(l.debit - l.credit) <> 0
      ORDER BY e.entry_date, e.entered_at, e.id`.execute(trx)).rows;
    const openEntries = entries.map((entry, index) => ({
      ...entry, index, remaining: toCents(entry.bank_amount) - toCents(entry.matched_amount),
    })).filter(entry => entry.remaining !== 0);
    const matches: Row[] = [];
    for (const line of lines) {
      const lineRemaining = toCents(line.amount) - toCents(line.matched_amount);
      if (lineRemaining === 0) continue;
      let best: (typeof openEntries)[number] | null = null;
      let bestDays = Number.POSITIVE_INFINITY;
      for (const entry of openEntries) {
        if (entry.remaining !== lineRemaining) continue;
        const days = daysBetween(line.line_date, entry.entry_date);
        if (dateWindowDays !== null && days > dateWindowDays) continue;
        if (days < bestDays || (days === bestDays && entry.index < (best?.index ?? Number.POSITIVE_INFINITY))) {
          best = entry; bestDays = days;
        }
      }
      if (!best) continue;
      const row = (await sql<Row>`INSERT INTO bank_statement_line_matches(organization_id, location_id, line_id, journal_entry_id, amount, auto_run_id, matched_by, matched_at)
        VALUES (${actor.orgId}, ${location}, ${line.id}, ${best.journal_entry_id}, ${fromCents(lineRemaining)}::numeric, ${run.id}, ${actor.userId}, now())
        RETURNING id, location_id, line_id, journal_entry_id, amount::numeric(30,2)::text AS amount, matched_by, matched_at`.execute(trx)).rows[0];
      if (!row || typeof row.id !== 'string') throw new Error('Bank statement line match save failed');
      const saved: Row = { ...row, voided: false, void_reason: null, entry_date: best.entry_date, entry_note: best.note };
      await auditAuth(trx, actor, 'bank_statement_line.auto_match', 'bank_statement_line_match', row.id, location, saved);
      matches.push(saved);
      best.remaining = 0;
    }
    return { location_id: location, run_id: run.id, date_window_days: dateWindowDays, matched_count: matches.length, matches, notes: BANK_LINE_NOTES };
  });
}

export async function undoBankStatementAutoMatchRun(db: Kysely<unknown>, p: Principal | null, runId: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const run = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM bank_statement_line_match_runs
      WHERE organization_id=${actor.orgId} AND id=${runId} FOR UPDATE`.execute(trx)).rows[0];
    if (!run) throw new PlatformError('Bank statement automatic match run not found', 404);
    const location = run.location_id;
    await access(trx, actor, 'reports.manage', location);
    const active = (await sql<Row>`SELECT ${MATCH_COLUMNS}, e.entry_date::text AS entry_date, e.note AS entry_note
      FROM bank_statement_line_matches m
      LEFT JOIN bank_statement_line_match_voids mv ON mv.match_id=m.id
      JOIN journal_entries e ON e.id=m.journal_entry_id AND e.location_id=m.location_id
      WHERE m.organization_id=${actor.orgId} AND m.location_id=${location} AND m.auto_run_id=${runId} AND mv.id IS NULL
      ORDER BY m.matched_at, m.id FOR UPDATE OF m`.execute(trx)).rows;
    if (active.length === 0) throw new PlatformError('This automatic match run has no active matches', 409);
    const voided: Row[] = [];
    for (const match of active) {
      const row = (await sql<Row>`INSERT INTO bank_statement_line_match_voids(organization_id, location_id, match_id, reason, voided_by)
        VALUES (${actor.orgId}, ${location}, ${String(match.id)}, ${reason}, ${actor.userId}) RETURNING id, reason, voided_by, created_at`.execute(trx)).rows[0];
      if (!row) throw new Error('Bank statement unmatch failed');
      const updated = { ...match, voided: true, void_reason: row.reason };
      await auditAuth(trx, actor, 'bank_statement_line.unmatch', 'bank_statement_line_match', String(match.id), location, { ...row, run_id: runId });
      voided.push(updated);
    }
    await auditAuth(trx, actor, 'bank_statement_line.undo_auto_match', 'bank_statement_line_match_run', runId, location, { reason, unmatched_count: voided.length });
    return { location_id: location, run_id: runId, unmatched_count: voided.length, matches: voided, notes: BANK_LINE_NOTES };
  });
}

export async function voidBankStatementLineMatch(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const match = (await sql<Row>`SELECT ${MATCH_COLUMNS}, e.entry_date::text AS entry_date, e.note AS entry_note
      FROM bank_statement_line_matches m
      LEFT JOIN bank_statement_line_match_voids mv ON mv.match_id=m.id
      JOIN journal_entries e ON e.id=m.journal_entry_id AND e.location_id=m.location_id
      WHERE m.organization_id=${actor.orgId} AND m.id=${id} FOR UPDATE OF m`.execute(trx)).rows[0];
    if (!match || typeof match.location_id !== 'string') throw new PlatformError('Bank statement line match not found', 404);
    const location = match.location_id;
    await access(trx, actor, 'reports.manage', location);
    if (match.voided) throw new PlatformError('Bank statement line match is already voided', 409);
    const row = (await sql<Row>`INSERT INTO bank_statement_line_match_voids(organization_id, location_id, match_id, reason, voided_by)
      VALUES (${actor.orgId}, ${location}, ${id}, ${reason}, ${actor.userId}) RETURNING id, reason, voided_by, created_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Bank statement line unmatch failed');
    await auditAuth(trx, actor, 'bank_statement_line.unmatch', 'bank_statement_line_match', id, location, row);
    return { ...match, voided: true, void_reason: row.reason };
  });
}

export async function locationBaseCurrency(db: Kysely<unknown>, orgId: string, location: string): Promise<string> {
  const row = (await sql<{ base_currency: string }>`SELECT base_currency FROM location_currency_settings
    WHERE organization_id=${orgId} AND location_id=${location}`.execute(db)).rows[0];
  return row?.base_currency ?? 'USD';
}

export async function currencySettingsReport(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Row> {
  const actor = await access(db, p, 'reports.read', location);
  const row = (await sql<Row>`SELECT location_id, base_currency, updated_by, updated_at FROM location_currency_settings
    WHERE organization_id=${actor.orgId} AND location_id=${location}`.execute(db)).rows[0];
  return {
    location_id: location,
    base_currency: row?.base_currency ?? 'USD',
    updated_by: row?.updated_by ?? null,
    updated_at: row?.updated_at ?? null,
    notes: CURRENCY_NOTES,
  };
}

export async function saveCurrencySetting(db: Kysely<unknown>, p: Principal | null, location: string, input: CurrencySettingInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const before = (await sql<{ base_currency: string }>`SELECT base_currency FROM location_currency_settings
      WHERE organization_id=${actor.orgId} AND location_id=${location} FOR UPDATE`.execute(trx)).rows[0] ?? null;
    if (before && before.base_currency === input.base_currency) {
      const current = (await sql<Row>`SELECT location_id, base_currency, updated_by, updated_at FROM location_currency_settings
        WHERE organization_id=${actor.orgId} AND location_id=${location}`.execute(trx)).rows[0];
      return { location_id: location, base_currency: input.base_currency, updated_by: current?.updated_by ?? null,
        updated_at: current?.updated_at ?? null, notes: CURRENCY_NOTES };
    }
    const row = (await sql<Row>`INSERT INTO location_currency_settings(organization_id, location_id, base_currency, updated_by, updated_at)
      VALUES (${actor.orgId}, ${location}, ${input.base_currency}, ${actor.userId}, now())
      ON CONFLICT (location_id) DO UPDATE SET base_currency=EXCLUDED.base_currency, updated_by=EXCLUDED.updated_by, updated_at=now()
      RETURNING location_id, base_currency, updated_by, updated_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Currency setting save failed');
    await auditAuth(trx, actor, 'currency_setting.update', 'location_currency_setting', location, location, { before, after: row });
    return { ...row, notes: CURRENCY_NOTES };
  });
}

export async function exchangeRatesReport(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Row> {
  const actor = await access(db, p, 'reports.read', location);
  const baseCurrency = await locationBaseCurrency(db, actor.orgId, location);
  const rates = (await sql<Row>`SELECT id, location_id, currency_code, rate_to_base::text AS rate_to_base,
      effective_date::text AS effective_date, entered_by, entered_at, source, source_name
    FROM currency_exchange_rates
    WHERE organization_id=${actor.orgId} AND location_id=${location}
    ORDER BY currency_code, effective_date, sequence`.execute(db)).rows;
  return { location_id: location, base_currency: baseCurrency, rates, notes: RATE_NOTES };
}

export async function createExchangeRate(db: Kysely<unknown>, p: Principal | null, location: string, input: ExchangeRateInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const baseCurrency = await locationBaseCurrency(trx, actor.orgId, location);
    if (input.currency_code === baseCurrency) throw new PlatformError('The base currency does not need an exchange rate', 400);
    const row = (await sql<Row>`INSERT INTO currency_exchange_rates(organization_id, location_id, currency_code, rate_to_base, effective_date, entered_by, entered_at, source, source_name)
      VALUES (${actor.orgId}, ${location}, ${input.currency_code}, ${input.rate_to_base}::numeric, ${input.effective_date}::date, ${actor.userId}, now(), 'manual', NULL)
      RETURNING id, location_id, currency_code, rate_to_base::text AS rate_to_base, effective_date::text AS effective_date, entered_by, entered_at, source, source_name`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Exchange rate save failed');
    await auditAuth(trx, actor, 'currency_exchange_rate.create', 'currency_exchange_rate', row.id, location, row);
    return row;
  });
}

const feedRateValue = z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,10})?$/.test(value) && Number(value) > 0, 'Use a rate more than zero with at most 10 places');
const exchangeRateFeedSchema = z.object({
  base: z.string().regex(/^[A-Z]{3}$/, 'Use a 3-letter uppercase currency code'),
  as_of: isoDate,
  source: z.string().trim().min(1).max(200),
  rates: z.record(z.string(), feedRateValue).refine(record => {
    const codes = Object.keys(record);
    return codes.length >= 1 && codes.length <= 200 && codes.every(code => /^[A-Z]{3}$/.test(code));
  }, 'Use 1 to 200 uppercase 3-letter currency codes'),
}).strict();

function exchangeRateFeedConfigured(): boolean {
  const raw = process.env.EXCHANGE_RATE_FEED_URL?.trim();
  if (!raw) return false;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch { return false; }
}

function exchangeRateFeedTimeoutMs(): number {
  const raw = process.env.EXCHANGE_RATE_FEED_TIMEOUT_MS;
  const value = raw ? Number(raw) : NaN;
  return Number.isInteger(value) && value >= 100 && value <= 30000 ? value : 5000;
}

export async function exchangeRateFeedReport(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Row> {
  const actor = await access(db, p, 'reports.read', location);
  const baseCurrency = await locationBaseCurrency(db, actor.orgId, location);
  return { location_id: location, base_currency: baseCurrency, configured: exchangeRateFeedConfigured(), notes: EXCHANGE_RATE_FEED_NOTES };
}

export async function importExchangeRateFeed(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  const rawUrl = process.env.EXCHANGE_RATE_FEED_URL?.trim();
  if (!rawUrl) throw new PlatformError('Exchange-rate feed is not configured', 409);
  let feedUrl: URL;
  try { feedUrl = new URL(rawUrl); }
  catch { throw new PlatformError('Exchange-rate feed URL must use http or https', 409); }
  if (feedUrl.protocol !== 'http:' && feedUrl.protocol !== 'https:') {
    throw new PlatformError('Exchange-rate feed URL must use http or https', 409);
  }

  let response: Response;
  try {
    response = await fetch(feedUrl, {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(exchangeRateFeedTimeoutMs()),
      headers: { Accept: 'application/json' },
    });
  } catch (error) {
    const timeoutHit = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new PlatformError(timeoutHit ? 'Exchange-rate feed request timed out' : 'Exchange-rate feed request failed', 502);
  }
  if (!response.ok) throw new PlatformError(`Exchange-rate feed returned status ${response.status}`, 502);
  let text: string;
  try { text = await response.text(); } catch { throw new PlatformError('Exchange-rate feed response could not be read', 502); }
  if (text.length > 100000) throw new PlatformError('Exchange-rate feed response is too large', 502);
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new PlatformError('Exchange-rate feed response is not valid JSON', 502); }
  const parsed = exchangeRateFeedSchema.safeParse(data);
  if (!parsed.success) throw new PlatformError('Exchange-rate feed response does not match the JSON contract', 502);
  const feed = parsed.data;

  return db.transaction().execute(async trx => {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`exchange_rate_feed:${location}`})::bigint)`.execute(trx);
    const baseCurrency = await locationBaseCurrency(trx, actor.orgId, location);
    if (feed.base !== baseCurrency) throw new PlatformError('Exchange-rate feed base currency does not match the location base currency', 409);
    const entries = Object.entries(feed.rates).filter(([currency]) => currency !== baseCurrency).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) throw new PlatformError('Exchange-rate feed does not include any rates for other currencies', 502);
    const imported: Row[] = [];
    const skipped: { currency_code: string; reason: string }[] = [];
    if (Object.prototype.hasOwnProperty.call(feed.rates, baseCurrency)) {
      skipped.push({ currency_code: baseCurrency, reason: 'Base currency does not need a rate' });
    }
    for (const [currency, rate] of entries) {
      const duplicate = (await sql<{ id: string }>`SELECT id FROM currency_exchange_rates
        WHERE organization_id=${actor.orgId} AND location_id=${location} AND currency_code=${currency}
          AND effective_date=${feed.as_of}::date AND rate_to_base=${rate}::numeric LIMIT 1`.execute(trx)).rows[0];
      if (duplicate) {
        skipped.push({ currency_code: currency, reason: 'Same rate and date already saved' });
        continue;
      }
      const row = (await sql<Row>`INSERT INTO currency_exchange_rates(organization_id, location_id, currency_code, rate_to_base, effective_date, entered_by, entered_at, source, source_name)
        VALUES (${actor.orgId}, ${location}, ${currency}, ${rate}::numeric, ${feed.as_of}::date, ${actor.userId}, now(), 'feed', ${feed.source})
        RETURNING id, location_id, currency_code, rate_to_base::text AS rate_to_base, effective_date::text AS effective_date, entered_by, entered_at, source, source_name`.execute(trx)).rows[0];
      if (!row || typeof row.id !== 'string') throw new Error('Exchange rate import save failed');
      await auditAuth(trx, actor, 'currency_exchange_rate.import', 'currency_exchange_rate', row.id, location, row);
      imported.push(row);
    }
    return {
      location_id: location, base_currency: baseCurrency, source_name: feed.source, effective_date: feed.as_of,
      imported_count: imported.length, skipped_count: skipped.length, imported, skipped, notes: EXCHANGE_RATE_IMPORT_NOTES,
    };
  });
}

export async function taxFormLayoutsReport(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Row> {
  const actor = await access(db, p, 'reports.read', location);
  const layouts = (await sql<Row>`SELECT id, location_id, jurisdiction_level, jurisdiction_name, form_title, form_number,
      account_reference, fields, footer_text, updated_by, updated_at
    FROM tax_form_layouts
    WHERE organization_id=${actor.orgId} AND location_id=${location}
    ORDER BY jurisdiction_level, jurisdiction_name`.execute(db)).rows;
  return { location_id: location, layouts, field_sources: [...filingFieldSources], notes: TAX_LAYOUT_NOTES };
}

export async function saveTaxFormLayout(db: Kysely<unknown>, p: Principal | null, location: string, input: TaxFormLayoutInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  return db.transaction().execute(async trx => {
    const before = (await sql<Row>`SELECT id, location_id, jurisdiction_level, jurisdiction_name, form_title, form_number,
        account_reference, fields, footer_text, updated_by, updated_at
      FROM tax_form_layouts WHERE organization_id=${actor.orgId} AND location_id=${location}
        AND jurisdiction_level=${input.jurisdiction_level} AND jurisdiction_name=${input.jurisdiction_name} FOR UPDATE`.execute(trx)).rows[0] ?? null;
    const formNumber = input.form_number ? input.form_number : null;
    const accountReference = input.account_reference ? input.account_reference : null;
    const footerText = input.footer_text ? input.footer_text : null;
    const fieldsJson = JSON.stringify(input.fields);
    const row = (await sql<Row>`INSERT INTO tax_form_layouts(organization_id, location_id, jurisdiction_level, jurisdiction_name,
        form_title, form_number, account_reference, fields, footer_text, updated_by, updated_at)
      VALUES (${actor.orgId}, ${location}, ${input.jurisdiction_level}, ${input.jurisdiction_name}, ${input.form_title},
        ${formNumber}, ${accountReference}, ${fieldsJson}::jsonb, ${footerText}, ${actor.userId}, now())
      ON CONFLICT (location_id, jurisdiction_level, jurisdiction_name) DO UPDATE SET
        form_title=EXCLUDED.form_title, form_number=EXCLUDED.form_number, account_reference=EXCLUDED.account_reference,
        fields=EXCLUDED.fields, footer_text=EXCLUDED.footer_text, updated_by=EXCLUDED.updated_by, updated_at=now()
      RETURNING id, location_id, jurisdiction_level, jurisdiction_name, form_title, form_number, account_reference,
        fields, footer_text, updated_by, updated_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Tax form layout save failed');
    await auditAuth(trx, actor, 'tax_form_layout.update', 'tax_form_layout', String(row.id), location, { before, after: row });
    return row;
  });
}

async function submissionWithEvents(db: Kysely<unknown>, orgId: string, id: string): Promise<Row> {
  const submission = (await sql<Row>`SELECT id, location_id, jurisdiction_level, jurisdiction_name, rate::text AS rate,
      filing_from::text AS filing_from, filing_to::text AS filing_to, entered_by, entered_at
    FROM tax_filing_submissions WHERE organization_id=${orgId} AND id=${id}`.execute(db)).rows[0];
  if (!submission) throw new PlatformError('Tax filing submission not found', 404);
  const events = (await sql<Row>`SELECT id, submission_id, status, reference, note, entered_by, entered_at
    FROM tax_filing_submission_events WHERE organization_id=${orgId} AND submission_id=${id} ORDER BY sequence`.execute(db)).rows;
  const latest = events.at(-1);
  return { ...submission, status: latest?.status ?? 'draft', reference: latest?.reference ?? null, events };
}

export async function taxFilingSubmissionsReport(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Row> {
  const actor = await access(db, p, 'reports.read', location);
  const submissions = (await sql<{ id: string }>`SELECT id FROM tax_filing_submissions
    WHERE organization_id=${actor.orgId} AND location_id=${location}
    ORDER BY entered_at, sequence`.execute(db)).rows;
  const rows: Row[] = [];
  for (const item of submissions) rows.push(await submissionWithEvents(db, actor.orgId, item.id));
  return { location_id: location, submissions: rows, notes: TAX_SUBMISSION_NOTES };
}

export async function createTaxFilingSubmission(db: Kysely<unknown>, p: Principal | null, location: string, input: TaxFilingSubmissionInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', location);
  const worksheet = await taxFilingForms(db, actor, { location_id: location, from: input.from, to: input.to });
  const forms = Array.isArray(worksheet.forms) ? worksheet.forms as Row[] : [];
  const rateKey = Math.round(Number(input.rate) * 1e6);
  const form = forms.find(item => item.jurisdiction_level === input.jurisdiction_level
    && item.jurisdiction_name === input.jurisdiction_name && Math.round(Number(item.rate) * 1e6) === rateKey);
  if (!form) throw new PlatformError('No tax form matches this jurisdiction, rate, and period', 404);
  const formRate = String(form.rate);
  const payload = {
    kind: 'shopbear_tax_filing_submission',
    disclaimer: 'Generated by ShopBear from frozen invoice and POS tax snapshots. This is not an official government e-filing format. Confirm the amounts and format with the tax authority before filing.',
    generated_at: new Date().toISOString(),
    location_id: location,
    location_name: worksheet.location_name ?? '',
    filing_from: input.from,
    filing_to: input.to,
    jurisdiction_level: form.jurisdiction_level,
    jurisdiction_name: form.jurisdiction_name,
    rate: formRate,
    form,
    layout: form.layout ?? null,
  };
  return db.transaction().execute(async trx => {
    const saved = (await sql<{ id: string }>`INSERT INTO tax_filing_submissions(organization_id, location_id, jurisdiction_level,
        jurisdiction_name, rate, filing_from, filing_to, payload, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${input.jurisdiction_level}, ${input.jurisdiction_name}, ${formRate}::numeric,
        ${input.from}::date, ${input.to}::date, ${JSON.stringify(payload)}::jsonb, ${actor.userId}, now())
      RETURNING id`.execute(trx)).rows[0];
    if (!saved) throw new Error('Tax filing submission save failed');
    await sql`INSERT INTO tax_filing_submission_events(organization_id, location_id, submission_id, status, note, entered_by)
      VALUES (${actor.orgId}, ${location}, ${saved.id}, 'draft', 'Draft created', ${actor.userId})`.execute(trx);
    const result = await submissionWithEvents(trx, actor.orgId, saved.id);
    await auditAuth(trx, actor, 'tax_filing_submission.create', 'tax_filing_submission', saved.id, location, result);
    return result;
  });
}

export async function exportTaxFilingSubmission(db: Kysely<unknown>, p: Principal | null, id: string): Promise<{ filename: string; body: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const submission = (await sql<{ location_id: string; payload: unknown }>`SELECT location_id, payload
    FROM tax_filing_submissions WHERE organization_id=${p.orgId} AND id=${id}`.execute(db)).rows[0];
  if (!submission) throw new PlatformError('Tax filing submission not found', 404);
  await access(db, p, 'reports.read', submission.location_id);
  const summary = await submissionWithEvents(db, p.orgId, id);
  const body = JSON.stringify({ ...summary, export: submission.payload }, null, 2);
  return { filename: `tax-filing-submission-${id}.json`, body };
}

export async function addTaxFilingSubmissionEvent(db: Kysely<unknown>, p: Principal | null, id: string, input: TaxFilingSubmissionEventInput): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const submission = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM tax_filing_submissions
      WHERE organization_id=${actor.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!submission) throw new PlatformError('Tax filing submission not found', 404);
    const location = submission.location_id;
    await access(trx, actor, 'reports.manage', location);
    const current = await submissionWithEvents(trx, actor.orgId, id);
    const currentStatus = String(current.status);
    const allowed = currentStatus === 'draft' ? ['submitted']
      : currentStatus === 'submitted' ? ['accepted', 'rejected'] : [];
    if (!allowed.includes(input.status)) {
      throw new PlatformError(`Cannot change a ${currentStatus} tax filing submission to ${input.status}`, 409);
    }
    const reference = input.reference ? input.reference : null;
    const note = input.note ? input.note : null;
    await sql`INSERT INTO tax_filing_submission_events(organization_id, location_id, submission_id, status, reference, note, entered_by)
      VALUES (${actor.orgId}, ${location}, ${id}, ${input.status}, ${reference}, ${note}, ${actor.userId})`.execute(trx);
    const result = await submissionWithEvents(trx, actor.orgId, id);
    await auditAuth(trx, actor, 'tax_filing_submission.event', 'tax_filing_submission', id, location, { status: input.status, reference, note });
    return result;
  });
}
