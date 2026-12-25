import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { PlatformError, getBranding, uuid } from './platform.js';
import { csvCell, inventoryValuation, invoiceReceivablesReport, liabilityBalancesReport, type ValuationQuery } from './reports.js';
import { reportPdf, type PdfSection } from './report-pdf.js';

type Row = Record<string, unknown>;

export const balanceSheetOpeningQuery = z.object({ location_id: uuid }).strict();
export type BalanceSheetOpeningQuery = z.infer<typeof balanceSheetOpeningQuery>;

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

const NOTES = [
  'Opening amounts are entered by hand. They are not calculated from the ledger.',
  'Owner money in and out after the opening date is not tracked yet.',
  'Not a complete balance sheet: no bank reconciliation, vendor bills, or fixed assets.',
];

const OPENING_COLUMNS = sql`location_id, as_of::text AS as_of,
  cash_amount::text AS cash_amount, owner_equity_amount::text AS owner_equity_amount,
  entered_by, entered_at`;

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

// Balance sheet as of one date, built from the opening amounts and the existing reports.
// Assets are cash, invoice receivables, and inventory at cost; liabilities are store credit and customer deposits.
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
  const posCash = (await sql<{ cash_sales: string; cash_refunds: string }>`SELECT
      COALESCE(sum(amount) FILTER (WHERE sale_id IS NOT NULL), 0)::numeric(30,2)::text AS cash_sales,
      COALESCE(sum(amount) FILTER (WHERE refund_id IS NOT NULL), 0)::numeric(30,2)::text AS cash_refunds
    FROM pos_payments
    WHERE organization_id=${actor.orgId} AND location_id=${q.location_id} AND tender_type='cash'
      AND created_at::date <= ${asOf}::date
      AND (${opening?.as_of ?? null}::date IS NULL OR created_at::date > ${opening?.as_of ?? null}::date)`.execute(db)).rows[0];
  if (!posCash) throw new Error('POS cash totals not returned');
  const dated = { location_id: q.location_id, as_of: asOf };
  const [receivables, valuation, liabilities] = await Promise.all([
    invoiceReceivablesReport(db, p, dated),
    inventoryValuation(db, p, dated),
    liabilityBalancesReport(db, p, dated),
  ]);
  const openingCash = cents(opening?.cash_amount ?? 0);
  const openingEquity = cents(opening?.owner_equity_amount ?? 0);
  const cashSales = cents(posCash.cash_sales);
  const cashRefunds = cents(posCash.cash_refunds);
  const cash = openingCash + cashSales - cashRefunds;
  const invoiceReceivables = cents(receivables.outstanding_balance);
  const inventory = cents(valuation.total_value);
  const totalAssets = cash + invoiceReceivables + inventory;
  const storeCredit = cents(liabilities.store_credit_balance);
  const customerDeposits = cents(liabilities.deposit_balance);
  const totalLiabilities = storeCredit + customerDeposits;
  const check = totalAssets - totalLiabilities - openingEquity;
  return {
    location_id: q.location_id, as_of: asOf,
    opening_as_of: opening?.as_of ?? null,
    opening_cash: money(openingCash), pos_cash_sales: money(cashSales), pos_cash_refunds: money(cashRefunds), cash: money(cash),
    invoice_receivables: money(invoiceReceivables), inventory: money(inventory), total_assets: money(totalAssets),
    store_credit: money(storeCredit), customer_deposits: money(customerDeposits), total_liabilities: money(totalLiabilities),
    owner_equity: money(openingEquity), check: money(check),
    notes: [
      'Assets are cash, invoice receivables, and inventory at weighted average cost. Liabilities are store credit and customer deposits. Sales tax owed is excluded because remittances are not tracked.',
      opening
        ? `Cash is the opening cash at ${opening.as_of} plus POS cash sales less POS cash refunds after that date through the as-of date. POS session opening floats are not added again.`
        : 'No opening amounts are saved, so opening cash and owner equity are zero and all recorded POS cash sales and refunds through the as-of date are included.',
      'Owner equity is the entered opening amount. Later owner contributions, draws, and earnings are not included, so the check line (assets minus liabilities minus equity) is not expected to be zero.',
      'This is not a complete balance sheet. Full accrual accounting remains open; there are no bank accounts or reconciliation, no vendor bills, and no fixed assets. Dates use the database session time zone and timestamps use transaction-start time, not commit time.',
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
  for (const key of ['opening_cash', 'pos_cash_sales', 'pos_cash_refunds', 'cash']) add('assets', key, report[key]);
  for (const key of ['invoice_receivables', 'inventory']) add('assets', key, report[key]);
  add('assets', 'total_assets', report.total_assets);
  for (const key of ['store_credit', 'customer_deposits']) add('liabilities', key, report[key]);
  add('liabilities', 'total_liabilities', report.total_liabilities);
  add('equity', 'owner_equity', report.owner_equity);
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
      { label: 'Cash', value: text(report.cash) },
      { label: 'Invoice receivables', value: text(report.invoice_receivables) },
      { label: 'Inventory at cost', value: text(report.inventory) },
      { label: 'Total assets', value: text(report.total_assets), strong: true },
    ] },
    { kind: 'heading', text: 'Liabilities' },
    { kind: 'summary', rows: [
      { label: 'Store credit', value: text(report.store_credit) },
      { label: 'Customer deposits', value: text(report.customer_deposits) },
      { label: 'Total liabilities', value: text(report.total_liabilities), strong: true },
    ] },
    { kind: 'heading', text: 'Owner equity and check' },
    { kind: 'summary', rows: [
      { label: 'Owner equity (opening amount)', value: text(report.owner_equity) },
      { label: 'Check line: assets minus liabilities minus equity', value: text(report.check), strong: true },
    ] },
    ...notes,
  ];
  return {
    pdf: reportPdf({ title: 'Balance Sheet', subtitle: `As of ${asOf}`, sections }, branding, location),
    filename: `balance-sheet-${asOf}.pdf`,
  };
}
