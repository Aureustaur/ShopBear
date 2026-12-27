import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { PlatformError, getBranding, uuid } from './platform.js';
import { csvCell, inventoryValuation, invoiceReceivablesReport, liabilityBalancesReport, taxActivityReport, valuationQuery, type ValuationQuery } from './reports.js';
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

// Manager-only: record a fixed asset at cost for a location.
export const fixedAssetInput = z.object({
  name: z.string().trim().min(1).max(200),
  asset_tag: z.string().trim().max(100).optional(),
  acquired_date: isoDate,
  cost: moneyInput(false).refine(value => Number(value) > 0, 'Cost must be more than zero'),
  note: z.string().trim().max(400).optional(),
}).strict();
export type FixedAssetInput = z.infer<typeof fixedAssetInput>;

// Manager-only: void a fixed asset with a reason.
export const fixedAssetVoidInput = z.object({
  reason: z.string().trim().min(1).max(400),
}).strict();
export type FixedAssetVoidInput = z.infer<typeof fixedAssetVoidInput>;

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
  'Fixed assets add to assets on the balance sheet at cost from the acquired date.',
  'Voided assets stay in the list and are skipped by the balance sheet.',
  'Depreciation and disposal are not tracked; a sold or retired asset is voided with a reason.',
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
  a.cost::text AS cost, a.note, a.entered_by, a.entered_at, v.id IS NOT NULL AS voided, v.reason AS void_reason`;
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
    const row = (await sql<Row>`INSERT INTO fixed_assets(organization_id, location_id, name, asset_tag, acquired_date, cost, note, entered_by, entered_at)
      VALUES (${actor.orgId}, ${location}, ${input.name}, ${assetTag}, ${input.acquired_date}::date, ${input.cost}::numeric, ${note}, ${actor.userId}, now())
      RETURNING id, location_id, name, asset_tag, acquired_date::text AS acquired_date, cost::text AS cost, note, entered_by, entered_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Fixed asset save failed');
    const saved: Row = { ...row, voided: false, void_reason: null };
    await auditAuth(trx, actor, 'fixed_asset.create', 'fixed_asset', row.id, location, saved);
    return saved;
  });
}

export async function voidFixedAsset(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const asset = (await sql<Row>`SELECT ${ASSET_COLUMNS}
      FROM fixed_assets a
      LEFT JOIN fixed_asset_voids v ON v.asset_id=a.id
      WHERE a.organization_id=${actor.orgId} AND a.id=${id} FOR UPDATE OF a`.execute(trx)).rows[0];
    if (!asset || typeof asset.location_id !== 'string') throw new PlatformError('Fixed asset not found', 404);
    const location = asset.location_id;
    await access(trx, actor, 'reports.manage', location);
    if (asset.voided) throw new PlatformError('Fixed asset is already voided', 409);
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
  const fixed = (await sql<{ cost: string }>`SELECT COALESCE(sum(a.cost), 0)::numeric(30,2)::text AS cost
    FROM fixed_assets a
    WHERE a.organization_id=${actor.orgId} AND a.location_id=${q.location_id}
      AND a.acquired_date <= ${asOf}::date
      AND NOT EXISTS (SELECT 1 FROM fixed_asset_voids v WHERE v.asset_id=a.id)`.execute(db)).rows[0];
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
  const bankBalances = cents(bank.balance);
  const totalAssets = cash + invoiceReceivables + inventory + fixedAssets + bankBalances;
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
    bank_balances: money(bankBalances), total_assets: money(totalAssets),
    store_credit: money(storeCredit), customer_deposits: money(customerDeposits),
    sales_tax_collected: money(salesTaxCollected), sales_tax_remitted: money(salesTaxRemitted), sales_tax_owed: money(salesTaxOwed),
    vendor_bills_total: money(vendorBillsTotal), vendor_bill_payments: money(vendorBillPayments), accounts_payable: money(accountsPayable),
    total_liabilities: money(totalLiabilities),
    opening_owner_equity: money(openingEquity), owner_equity: money(ownerEquity), check: money(check),
    notes: [
      'Assets are cash, invoice receivables, inventory at weighted average cost, fixed assets at cost, and bank balances. Liabilities are store credit, customer deposits, sales tax owed, and accounts payable.',
      'Sales tax owed is net tax activity through the as-of date (issued invoice tax less voided invoice tax, plus POS sale tax less POS refund tax) minus recorded sales tax remittances through that date. It can be negative when remittances are more than recorded tax activity. Remittances do not change the cash line and are not posted to bank accounts.',
      opening
        ? `Cash is the opening cash at ${opening.as_of} plus POS cash sales less POS cash refunds, owner contributions, and owner draws after that date through the as-of date. POS session opening floats are not added again.`
        : 'No opening amounts are saved, so opening cash and owner equity are zero and all recorded POS cash activity and owner movements through the as-of date are included.',
      'Accounts payable is non-voided vendor bills dated on or before the as-of date minus non-voided bill payments dated on or before that date. Bill payments do not change the cash line and are not posted to bank accounts.',
      'Fixed assets are non-voided assets acquired on or before the as-of date, at cost. Depreciation is not tracked; a sold or retired asset is voided with a reason.',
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
  for (const key of ['invoice_receivables', 'inventory', 'fixed_assets', 'bank_balances']) add('assets', key, report[key]);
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
