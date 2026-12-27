import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { PlatformError, getBranding, uuid } from './platform.js';
import { reportPdf, type PdfSection } from './report-pdf.js';
import { csvCell, valuationQuery } from './reports.js';
import { currentClosedThrough, manualAccountDefinitions } from './manual-accounting.js';

type Row = Record<string, unknown>;

const isoDate = valuationQuery.shape.as_of.unwrap().refine(value => !value.startsWith('0000-'), 'Use a valid date');
export const ledgerTrialBalanceQuery = valuationQuery.extend({ as_of: isoDate.optional() });
export const ledgerPostingsInput = z.object({ location_id: uuid, through_date: isoDate.optional() }).strict();
export const ledgerOpeningInput = z.object({ location_id: uuid }).strict();
export type LedgerPostingsInput = z.infer<typeof ledgerPostingsInput>;
export type LedgerOpeningInput = z.infer<typeof ledgerOpeningInput>;

const POSTING_NOTES = [
  'Automatic postings come from recorded POS sales and refunds, invoices and voids, invoice payments, customer deposits and refunds, expenses and voids, vendor bills and payments and voids, owner movements and voids, and sales tax remittances and voids through the selected date.',
  'Fixed assets, bank reconciliations, store credit balances, online orders, and expense edits made after posting are not posted automatically. Record a manual correcting entry for those changes.',
  'POS sales and refunds post cash, card and store credit tenders, income, sales tax owed, and cost of goods sold (stored line cost) against inventory. Expenses and cost of goods sold both use the expenses account. Expense tax amounts are not posted separately.',
  'Invoice cards, checks, bank transfers, and other non-cash payments post to bank. Automatic postings dated on or before a closed period date are skipped and counted. Source records are not frozen.',
  'Transaction dates use the database session time zone. Saved timestamps use transaction-start time, not commit time. Ledger cash can differ from the balance sheet cash line, which is built from manual amounts.',
];

const OPENING_NOTES = [
  'Imports the saved balance sheet opening into one automatic journal entry with cash and owner equity.',
  'The entry is posted once per opening. A changed opening is not imported again automatically.',
  'Opening cash must be greater than zero. The posted owner equity equals the opening cash so the entry balances; any difference from the saved owner equity amount is reported.',
];

const TRIAL_BALANCE_NOTES = [
  'The trial balance includes manual entries and automatic ledger postings dated on or before the selected date.',
  'Manual entries and automatic postings use the same accounting categories. Assets and expenses show debit balances; other accounts show credit balances.',
  'Automatic postings skip closed period dates. Fixed assets, bank reconciliations, online orders, and some other records are not posted automatically; see the posting notes.',
  'Dates use the database session time zone. This trial balance is not a complete set of financial statements.',
];

type Line = { account_code: string; debit: string; credit: string };
type PostedEntry = { id: string; entry_date: string; source_type: string; source_id: string };

const toCents = (value: unknown): bigint => {
  const text = value === null || value === undefined || value === '' ? '0' : String(value).trim();
  const match = /^(-)?(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) throw new Error(`Ledger amount is not valid: ${text}`);
  const sign = match[1] ? -1n : 1n;
  const whole = BigInt(match[2] ?? '0');
  const fraction = BigInt((match[3] ?? '').padEnd(2, '0') || '0');
  return sign * (whole * 100n + fraction);
};

const formatCents = (value: bigint): string => {
  const negative = value < 0n;
  const absolute = negative ? -value : value;
  return `${negative ? '-' : ''}${absolute / 100n}.${(absolute % 100n).toString().padStart(2, '0')}`;
};

class EntryBuilder {
  private readonly amounts = new Map<string, bigint>();

  private change(account: string, amount: bigint): this {
    this.amounts.set(account, (this.amounts.get(account) ?? 0n) + amount);
    return this;
  }

  private amount(value: unknown): bigint {
    return typeof value === 'bigint' ? value : toCents(value);
  }

  debit(account: string, value: unknown): this {
    return this.change(account, this.amount(value));
  }

  credit(account: string, value: unknown): this {
    return this.change(account, -this.amount(value));
  }

  total(): bigint {
    let sum = 0n;
    for (const amount of this.amounts.values()) sum += amount;
    return sum;
  }

  lines(): Line[] {
    const lines: Line[] = [];
    for (const [account_code, amount] of this.amounts) {
      if (amount > 0n) lines.push({ account_code, debit: formatCents(amount), credit: '0.00' });
      else if (amount < 0n) lines.push({ account_code, debit: '0.00', credit: formatCents(-amount) });
    }
    return lines;
  }
}

type Candidate = { source_type: string; source_id: string; entry_date: string; original_date?: string; note: string; builder: EntryBuilder };

function candidate(sourceType: string, sourceId: unknown, entryDate: unknown, note: string, builder: EntryBuilder, originalDate?: unknown): Candidate {
  return {
    source_type: sourceType, source_id: String(sourceId), entry_date: String(entryDate),
    ...(originalDate === undefined || originalDate === null ? {} : { original_date: String(originalDate) }),
    note, builder,
  };
}

async function access(db: Kysely<unknown>, p: Principal | null, permission: string, location: string): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, permission, location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId}
    AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return p;
}

async function currentDate(db: Kysely<unknown>): Promise<string> {
  const value = (await sql<{ d: string }>`SELECT CURRENT_DATE::text AS d`.execute(db)).rows[0]?.d;
  if (!value) throw new Error('Current date not returned');
  return value;
}

async function buildCandidates(trx: Transaction<unknown>, orgId: string, location: string, through: string): Promise<Candidate[]> {
  const candidates: Candidate[] = [];

  // POS sales: cash, card and store credit tenders; income, sales tax owed, and cost of goods sold.
  const sales = (await sql<Row>`SELECT s.id, s.created_at::date::text AS entry_date, s.subtotal::numeric(14,2)::text AS subtotal,
      s.tax_amount::numeric(14,2)::text AS tax_amount,
      COALESCE((SELECT sum(p.amount) FROM pos_payments p WHERE p.organization_id=s.organization_id AND p.location_id=s.location_id
        AND p.sale_id=s.id AND p.tender_type='cash'),0)::numeric(14,2)::text AS cash_amount,
      COALESCE((SELECT sum(p.amount) FROM pos_payments p WHERE p.organization_id=s.organization_id AND p.location_id=s.location_id
        AND p.sale_id=s.id AND p.tender_type='card'),0)::numeric(14,2)::text AS card_amount,
      COALESCE((SELECT sum(p.amount) FROM pos_payments p WHERE p.organization_id=s.organization_id AND p.location_id=s.location_id
        AND p.sale_id=s.id AND p.tender_type='store_credit'),0)::numeric(14,2)::text AS store_credit_amount,
      COALESCE((SELECT round(sum(l.quantity * l.unit_cost),2) FROM pos_sale_lines l
        WHERE l.organization_id=s.organization_id AND l.location_id=s.location_id AND l.sale_id=s.id),0)::numeric(14,2)::text AS cost_amount
    FROM pos_sales s WHERE s.organization_id=${orgId} AND s.location_id=${location} AND s.created_at::date <= ${through}::date
    ORDER BY s.created_at, s.id`.execute(trx)).rows;
  for (const row of sales) {
    const builder = new EntryBuilder()
      .debit('cash', row.cash_amount).debit('bank', row.card_amount).debit('store_credit', row.store_credit_amount)
      .credit('income', row.subtotal).credit('sales_tax_owed', row.tax_amount);
    const cost = toCents(row.cost_amount);
    if (cost > 0n) builder.debit('expenses', cost).credit('inventory', cost);
    candidates.push(candidate('pos_sale', row.id, row.entry_date, 'POS sale', builder));
  }

  // POS refunds: reverse income and tax, refund cash/card/store credit, and restore cost for restocked items.
  const refunds = (await sql<Row>`SELECT r.id, r.created_at::date::text AS entry_date, r.total::numeric(14,2)::text AS total,
      r.tax_amount::numeric(14,2)::text AS tax_amount,
      COALESCE((SELECT sum(p.amount) FROM pos_payments p WHERE p.organization_id=r.organization_id AND p.location_id=r.location_id
        AND p.refund_id=r.id AND p.tender_type='cash'),0)::numeric(14,2)::text AS cash_amount,
      COALESCE((SELECT sum(p.amount) FROM pos_payments p WHERE p.organization_id=r.organization_id AND p.location_id=r.location_id
        AND p.refund_id=r.id AND p.tender_type='card'),0)::numeric(14,2)::text AS card_amount,
      COALESCE((SELECT sum(p.amount) FROM pos_payments p WHERE p.organization_id=r.organization_id AND p.location_id=r.location_id
        AND p.refund_id=r.id AND p.tender_type='store_credit'),0)::numeric(14,2)::text AS store_credit_amount,
      COALESCE((SELECT round(sum(rl.quantity * sl.unit_cost),2) FROM pos_refund_lines rl
        JOIN pos_sale_lines sl ON sl.organization_id=rl.organization_id AND sl.location_id=rl.location_id AND sl.id=rl.sale_line_id
        WHERE rl.organization_id=r.organization_id AND rl.location_id=r.location_id AND rl.refund_id=r.id
          AND rl.disposition='restock'),0)::numeric(14,2)::text AS restock_cost
    FROM pos_refunds r WHERE r.organization_id=${orgId} AND r.location_id=${location} AND r.created_at::date <= ${through}::date
    ORDER BY r.created_at, r.id`.execute(trx)).rows;
  for (const row of refunds) {
    const total = toCents(row.total);
    const tax = toCents(row.tax_amount);
    const builder = new EntryBuilder()
      .debit('income', formatCents(total - tax)).debit('sales_tax_owed', row.tax_amount)
      .credit('cash', row.cash_amount).credit('bank', row.card_amount).credit('store_credit', row.store_credit_amount);
    const restock = toCents(row.restock_cost);
    if (restock > 0n) builder.debit('inventory', restock).credit('expenses', restock);
    candidates.push(candidate('pos_refund', row.id, row.entry_date, 'POS refund', builder));
  }

  // Invoices and voids: receivable against income, tax, and cost of goods sold.
  const invoiceColumns = sql`i.id, i.created_at::date::text AS original_date, i.subtotal::numeric(14,2)::text AS subtotal,
    i.tax_total::numeric(14,2)::text AS tax_total, i.total::numeric(14,2)::text AS total,
    COALESCE((SELECT round(sum(l.quantity * COALESCE(l.unit_cost,0)),2) FROM invoice_lines l
      WHERE l.organization_id=i.organization_id AND l.location_id=i.location_id AND l.invoice_id=i.id),0)::numeric(14,2)::text AS cost_amount`;
  const invoices = (await sql<Row>`SELECT ${invoiceColumns} FROM invoices i
    WHERE i.organization_id=${orgId} AND i.location_id=${location} AND i.created_at::date <= ${through}::date
    ORDER BY i.created_at, i.id`.execute(trx)).rows;
  for (const row of invoices) {
    const builder = new EntryBuilder().debit('invoice_receivables', row.total)
      .credit('income', row.subtotal).credit('sales_tax_owed', row.tax_total);
    const cost = toCents(row.cost_amount);
    if (cost > 0n) builder.debit('expenses', cost).credit('inventory', cost);
    candidates.push(candidate('invoice', row.id, row.original_date, 'Invoice issued', builder));
  }
  const invoiceVoids = (await sql<Row>`SELECT v.id, v.created_at::date::text AS entry_date, i.created_at::date::text AS original_date,
      i.subtotal::numeric(14,2)::text AS subtotal, i.tax_total::numeric(14,2)::text AS tax_total, i.total::numeric(14,2)::text AS total,
      COALESCE((SELECT round(sum(l.quantity * COALESCE(l.unit_cost,0)),2) FROM invoice_lines l
        WHERE l.organization_id=i.organization_id AND l.location_id=i.location_id AND l.invoice_id=i.id),0)::numeric(14,2)::text AS cost_amount
    FROM invoice_voids v JOIN invoices i ON i.organization_id=v.organization_id AND i.location_id=v.location_id AND i.id=v.invoice_id
    WHERE v.organization_id=${orgId} AND v.location_id=${location} AND v.created_at::date <= ${through}::date
    ORDER BY v.created_at, v.id`.execute(trx)).rows;
  for (const row of invoiceVoids) {
    const builder = new EntryBuilder().debit('income', row.subtotal).debit('sales_tax_owed', row.tax_total)
      .credit('invoice_receivables', row.total);
    const cost = toCents(row.cost_amount);
    if (cost > 0n) builder.credit('expenses', cost).debit('inventory', cost);
    candidates.push(candidate('invoice_void', row.id, row.entry_date, 'Invoice void', builder, row.original_date));
  }

  const invoicePayments = (await sql<Row>`SELECT p.id, p.created_at::date::text AS entry_date, p.amount::numeric(14,2)::text AS amount, p.method
    FROM invoice_payments p WHERE p.organization_id=${orgId} AND p.location_id=${location} AND p.created_at::date <= ${through}::date
    ORDER BY p.created_at, p.id`.execute(trx)).rows;
  for (const row of invoicePayments) {
    const builder = new EntryBuilder().debit(row.method === 'cash' ? 'cash' : 'bank', row.amount).credit('invoice_receivables', row.amount);
    candidates.push(candidate('invoice_payment', row.id, row.entry_date, 'Invoice payment', builder));
  }

  const deposits = (await sql<Row>`SELECT d.id, d.created_at::date::text AS entry_date, d.amount::numeric(14,2)::text AS amount, d.method
    FROM invoice_deposits d WHERE d.organization_id=${orgId} AND d.location_id=${location} AND d.created_at::date <= ${through}::date
    ORDER BY d.created_at, d.id`.execute(trx)).rows;
  for (const row of deposits) {
    const builder = new EntryBuilder().debit(row.method === 'cash' ? 'cash' : 'bank', row.amount).credit('customer_deposits', row.amount);
    candidates.push(candidate('deposit_received', row.id, row.entry_date, 'Customer deposit received', builder));
  }
  const applications = (await sql<Row>`SELECT a.id, a.created_at::date::text AS entry_date, a.amount::numeric(14,2)::text AS amount
    FROM invoice_deposit_applications a WHERE a.organization_id=${orgId} AND a.location_id=${location} AND a.created_at::date <= ${through}::date
    ORDER BY a.created_at, a.id`.execute(trx)).rows;
  for (const row of applications) {
    const builder = new EntryBuilder().debit('customer_deposits', row.amount).credit('invoice_receivables', row.amount);
    candidates.push(candidate('deposit_applied', row.id, row.entry_date, 'Customer deposit applied', builder));
  }
  const unapplications = (await sql<Row>`SELECT u.id, u.created_at::date::text AS entry_date, u.amount::numeric(14,2)::text AS amount
    FROM invoice_deposit_unapplications u WHERE u.organization_id=${orgId} AND u.location_id=${location} AND u.created_at::date <= ${through}::date
    ORDER BY u.created_at, u.id`.execute(trx)).rows;
  for (const row of unapplications) {
    const builder = new EntryBuilder().debit('invoice_receivables', row.amount).credit('customer_deposits', row.amount);
    candidates.push(candidate('deposit_unapplied', row.id, row.entry_date, 'Customer deposit unapplied', builder));
  }
  const depositRefunds = (await sql<Row>`SELECT r.id, r.created_at::date::text AS entry_date, r.amount::numeric(14,2)::text AS amount, r.method
    FROM invoice_deposit_refunds r WHERE r.organization_id=${orgId} AND r.location_id=${location} AND r.created_at::date <= ${through}::date
    ORDER BY r.created_at, r.id`.execute(trx)).rows;
  for (const row of depositRefunds) {
    const builder = new EntryBuilder().debit('customer_deposits', row.amount).credit(row.method === 'cash' ? 'cash' : 'bank', row.amount);
    candidates.push(candidate('deposit_refund', row.id, row.entry_date, 'Customer deposit refunded', builder));
  }

  // Expenses: recorded rows by expense date, and void reversals by void date.
  const expenses = (await sql<Row>`SELECT e.id, e.expense_date::text AS entry_date, e.amount::numeric(14,2)::text AS amount
    FROM expenses e WHERE e.organization_id=${orgId} AND e.location_id=${location} AND e.expense_date <= ${through}::date
    ORDER BY e.expense_date, e.created_at, e.id`.execute(trx)).rows;
  for (const row of expenses) {
    const builder = new EntryBuilder().debit('expenses', row.amount).credit('cash', row.amount);
    candidates.push(candidate('expense', row.id, row.entry_date, 'Expense', builder));
  }
  const expenseVoids = (await sql<Row>`SELECT v.id, v.created_at::date::text AS entry_date, e.expense_date::text AS original_date,
      e.amount::numeric(14,2)::text AS amount
    FROM expense_voids v JOIN expenses e ON e.organization_id=v.organization_id AND e.location_id=v.location_id AND e.id=v.expense_id
    WHERE v.organization_id=${orgId} AND v.location_id=${location} AND v.created_at::date <= ${through}::date
      AND e.expense_date <= ${through}::date
    ORDER BY v.created_at, v.id`.execute(trx)).rows;
  for (const row of expenseVoids) {
    const builder = new EntryBuilder().debit('cash', row.amount).credit('expenses', row.amount);
    candidates.push(candidate('expense_void', row.id, row.entry_date, 'Expense void', builder, row.original_date));
  }

  // Vendor bills, bill payments, and voids.
  const bills = (await sql<Row>`SELECT b.id, b.bill_date::text AS entry_date, b.amount::numeric(14,2)::text AS amount
    FROM vendor_bills b WHERE b.organization_id=${orgId} AND b.location_id=${location} AND b.bill_date <= ${through}::date
    ORDER BY b.bill_date, b.entered_at, b.id`.execute(trx)).rows;
  for (const row of bills) {
    const builder = new EntryBuilder().debit('expenses', row.amount).credit('accounts_payable', row.amount);
    candidates.push(candidate('vendor_bill', row.id, row.entry_date, 'Vendor bill', builder));
  }
  const billVoids = (await sql<Row>`SELECT v.id, v.created_at::date::text AS entry_date, b.bill_date::text AS original_date,
      b.amount::numeric(14,2)::text AS amount
    FROM vendor_bill_voids v JOIN vendor_bills b ON b.organization_id=v.organization_id AND b.location_id=v.location_id AND b.id=v.bill_id
    WHERE v.organization_id=${orgId} AND v.location_id=${location} AND v.created_at::date <= ${through}::date
      AND b.bill_date <= ${through}::date
    ORDER BY v.created_at, v.id`.execute(trx)).rows;
  for (const row of billVoids) {
    const builder = new EntryBuilder().debit('accounts_payable', row.amount).credit('expenses', row.amount);
    candidates.push(candidate('vendor_bill_void', row.id, row.entry_date, 'Vendor bill void', builder, row.original_date));
  }
  const billPayments = (await sql<Row>`SELECT p.id, p.payment_date::text AS entry_date, p.amount::numeric(14,2)::text AS amount
    FROM vendor_bill_payments p WHERE p.organization_id=${orgId} AND p.location_id=${location} AND p.payment_date <= ${through}::date
    ORDER BY p.payment_date, p.entered_at, p.id`.execute(trx)).rows;
  for (const row of billPayments) {
    const builder = new EntryBuilder().debit('accounts_payable', row.amount).credit('bank', row.amount);
    candidates.push(candidate('bill_payment', row.id, row.entry_date, 'Vendor bill payment', builder));
  }
  const billPaymentVoids = (await sql<Row>`SELECT v.id, v.created_at::date::text AS entry_date, p.payment_date::text AS original_date,
      p.amount::numeric(14,2)::text AS amount
    FROM vendor_bill_payment_voids v JOIN vendor_bill_payments p
      ON p.organization_id=v.organization_id AND p.location_id=v.location_id AND p.id=v.payment_id
    WHERE v.organization_id=${orgId} AND v.location_id=${location} AND v.created_at::date <= ${through}::date
      AND p.payment_date <= ${through}::date
    ORDER BY v.created_at, v.id`.execute(trx)).rows;
  for (const row of billPaymentVoids) {
    const builder = new EntryBuilder().debit('bank', row.amount).credit('accounts_payable', row.amount);
    candidates.push(candidate('bill_payment_void', row.id, row.entry_date, 'Vendor bill payment void', builder, row.original_date));
  }

  // Owner contributions, draws, and voids.
  const movements = (await sql<Row>`SELECT m.id, m.movement_date::text AS entry_date, m.kind, m.amount::numeric(14,2)::text AS amount
    FROM balance_sheet_owner_movements m WHERE m.organization_id=${orgId} AND m.location_id=${location}
      AND m.movement_date <= ${through}::date
    ORDER BY m.movement_date, m.entered_at, m.id`.execute(trx)).rows;
  for (const row of movements) {
    const builder = row.kind === 'contribution'
      ? new EntryBuilder().debit('cash', row.amount).credit('owner_equity', row.amount)
      : new EntryBuilder().debit('owner_equity', row.amount).credit('cash', row.amount);
    candidates.push(candidate('owner_movement', row.id, row.entry_date, row.kind === 'contribution' ? 'Owner contribution' : 'Owner draw', builder));
  }
  const movementVoids = (await sql<Row>`SELECT v.id, v.created_at::date::text AS entry_date, m.movement_date::text AS original_date,
      m.kind, m.amount::numeric(14,2)::text AS amount
    FROM balance_sheet_owner_movement_voids v JOIN balance_sheet_owner_movements m
      ON m.organization_id=v.organization_id AND m.location_id=v.location_id AND m.id=v.movement_id
    WHERE v.organization_id=${orgId} AND v.location_id=${location} AND v.created_at::date <= ${through}::date
      AND m.movement_date <= ${through}::date
    ORDER BY v.created_at, v.id`.execute(trx)).rows;
  for (const row of movementVoids) {
    const builder = row.kind === 'contribution'
      ? new EntryBuilder().debit('owner_equity', row.amount).credit('cash', row.amount)
      : new EntryBuilder().debit('cash', row.amount).credit('owner_equity', row.amount);
    candidates.push(candidate('owner_movement_void', row.id, row.entry_date, 'Owner movement void', builder, row.original_date));
  }

  // Sales tax remittances and voids.
  const remittances = (await sql<Row>`SELECT r.id, r.remittance_date::text AS entry_date, r.amount::numeric(14,2)::text AS amount
    FROM sales_tax_remittances r WHERE r.organization_id=${orgId} AND r.location_id=${location} AND r.remittance_date <= ${through}::date
    ORDER BY r.remittance_date, r.entered_at, r.id`.execute(trx)).rows;
  for (const row of remittances) {
    const builder = new EntryBuilder().debit('sales_tax_owed', row.amount).credit('bank', row.amount);
    candidates.push(candidate('tax_remittance', row.id, row.entry_date, 'Sales tax remittance', builder));
  }
  const remittanceVoids = (await sql<Row>`SELECT v.id, v.created_at::date::text AS entry_date, r.remittance_date::text AS original_date,
      r.amount::numeric(14,2)::text AS amount
    FROM sales_tax_remittance_voids v JOIN sales_tax_remittances r
      ON r.organization_id=v.organization_id AND r.location_id=v.location_id AND r.id=v.remittance_id
    WHERE v.organization_id=${orgId} AND v.location_id=${location} AND v.created_at::date <= ${through}::date
      AND r.remittance_date <= ${through}::date
    ORDER BY v.created_at, v.id`.execute(trx)).rows;
  for (const row of remittanceVoids) {
    const builder = new EntryBuilder().debit('bank', row.amount).credit('sales_tax_owed', row.amount);
    candidates.push(candidate('tax_remittance_void', row.id, row.entry_date, 'Sales tax remittance void', builder, row.original_date));
  }

  return candidates;
}

async function postCandidates(
  trx: Transaction<unknown>, orgId: string, location: string, candidates: Candidate[], closedThrough: string | null, actor: Principal | null,
): Promise<{ entries: PostedEntry[]; skipped_locked: number; skipped_existing: number }> {
  const entries: PostedEntry[] = [];
  let skippedLocked = 0;
  let skippedExisting = 0;
  for (const item of candidates) {
    if (closedThrough && (item.entry_date <= closedThrough || (item.original_date !== undefined && item.original_date <= closedThrough))) {
      skippedLocked += 1;
      continue;
    }
    const existing = (await sql<{ id: string }>`SELECT id FROM journal_entries
      WHERE organization_id=${orgId} AND location_id=${location} AND source_type=${item.source_type}
        AND source_id=${item.source_id} AND automatic=true`.execute(trx)).rows[0];
    if (existing) {
      skippedExisting += 1;
      continue;
    }
    const lines = item.builder.lines();
    if (lines.length < 2 || item.builder.total() !== 0n) {
      throw new Error(`Ledger source ${item.source_type}:${item.source_id} does not balance`);
    }
    const saved = (await sql<{ id: string }>`INSERT INTO journal_entries(organization_id, location_id, entry_date, note, entered_by,
        source_type, source_id, automatic)
      VALUES (${orgId}, ${location}, ${item.entry_date}::date, ${item.note}, ${actor?.userId ?? null},
        ${item.source_type}, ${item.source_id}, true) RETURNING id`.execute(trx)).rows[0];
    if (!saved) throw new Error('Ledger entry save failed');
    for (const line of lines) {
      await sql`INSERT INTO journal_lines(organization_id, location_id, entry_id, account_code, debit, credit)
        VALUES (${orgId}, ${location}, ${saved.id}, ${line.account_code}, ${line.debit}::numeric, ${line.credit}::numeric)`.execute(trx);
    }
    entries.push({ id: saved.id, entry_date: item.entry_date, source_type: item.source_type, source_id: item.source_id });
  }
  return { entries, skipped_locked: skippedLocked, skipped_existing: skippedExisting };
}

export async function runLedgerPostings(db: Kysely<unknown>, p: Principal | null, input: LedgerPostingsInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', input.location_id);
  const through = input.through_date ?? await currentDate(db);
  return db.transaction().execute(async trx => {
    await sql`SELECT 1 FROM locations WHERE id=${input.location_id} FOR UPDATE`.execute(trx);
    const closedThrough = await currentClosedThrough(trx, actor.orgId, input.location_id);
    const candidates = await buildCandidates(trx, actor.orgId, input.location_id, through);
    const result = await postCandidates(trx, actor.orgId, input.location_id, candidates, closedThrough, actor);
    await auditAuth(trx, actor, 'ledger.postings.run', 'location', input.location_id, input.location_id, {
      through_date: through, posted_count: result.entries.length,
      skipped_locked: result.skipped_locked, skipped_existing: result.skipped_existing,
    });
    return {
      location_id: input.location_id, through_date: through, posted_count: result.entries.length,
      skipped_locked: result.skipped_locked, skipped_existing: result.skipped_existing,
      entries: result.entries, notes: POSTING_NOTES,
    };
  });
}

export async function postAllLedgerPostings(db: Kysely<unknown>, throughDate?: string): Promise<{
  through_date: string; location_count: number; posted_count: number; skipped_locked: number;
}> {
  const through = throughDate ?? await currentDate(db);
  const locations = (await sql<{ organization_id: string; id: string }>`SELECT organization_id, id FROM locations
    WHERE is_active AND archived_at IS NULL ORDER BY organization_id, id`.execute(db)).rows;
  let posted = 0;
  let locked = 0;
  let locationCount = 0;
  for (const item of locations) {
    try {
      const result = await db.transaction().execute(async trx => {
        await sql`SELECT 1 FROM locations WHERE id=${item.id} FOR UPDATE`.execute(trx);
        const closedThrough = await currentClosedThrough(trx, item.organization_id, item.id);
        const candidates = await buildCandidates(trx, item.organization_id, item.id, through);
        const outcome = await postCandidates(trx, item.organization_id, item.id, candidates, closedThrough, null);
        if (outcome.entries.length > 0) {
          await auditAuth(trx, null, 'ledger.postings.run', 'location', item.id, item.id, {
            through_date: through, posted_count: outcome.entries.length,
            skipped_locked: outcome.skipped_locked, skipped_existing: outcome.skipped_existing, automatic: true,
          });
        }
        return outcome;
      });
      posted += result.entries.length;
      locked += result.skipped_locked;
      locationCount += 1;
    } catch (error) {
      console.error('Ledger posting failed', item.id, error instanceof Error ? error.message : error);
    }
  }
  return { through_date: through, location_count: locationCount, posted_count: posted, skipped_locked: locked };
}

// Runs automatic postings for all active locations every minute while the server runs.
export function startLedgerPostingScheduler(db: Kysely<unknown>): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void postAllLedgerPostings(db)
      .catch((error: unknown) => { console.error('Ledger posting scheduler tick failed', error instanceof Error ? error.message : error); })
      .finally(() => { busy = false; });
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

export async function importLedgerOpening(db: Kysely<unknown>, p: Principal | null, input: LedgerOpeningInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', input.location_id);
  return db.transaction().execute(async trx => {
    await sql`SELECT 1 FROM locations WHERE id=${input.location_id} FOR UPDATE`.execute(trx);
    const opening = (await sql<{ id: string; as_of: string; cash_amount: string; owner_equity_amount: string }>`
      SELECT id, as_of::text AS as_of, cash_amount::numeric(14,2)::text AS cash_amount,
        owner_equity_amount::numeric(14,2)::text AS owner_equity_amount
      FROM balance_sheet_openings WHERE organization_id=${actor.orgId} AND location_id=${input.location_id}`.execute(trx)).rows[0];
    if (!opening) throw new PlatformError('Save the balance sheet opening cash and owner equity first', 409);
    const cash = toCents(opening.cash_amount);
    const savedEquity = toCents(opening.owner_equity_amount);
    if (cash === 0n && savedEquity === 0n) throw new PlatformError('Opening balances are zero; nothing to import', 409);
    if (cash <= 0n) throw new PlatformError('Opening cash must be greater than zero to import opening balances', 409);
    const existing = (await sql<{ id: string }>`SELECT id FROM journal_entries
      WHERE organization_id=${actor.orgId} AND location_id=${input.location_id} AND source_type='opening'
        AND source_id=${opening.id} AND automatic=true`.execute(trx)).rows[0];
    if (existing) throw new PlatformError('Opening balances are already imported', 409);
    const closed = await currentClosedThrough(trx, actor.orgId, input.location_id);
    if (closed && opening.as_of <= closed) {
      throw new PlatformError(`Accounting entries on or before ${closed} are locked by a period close`, 409);
    }
    const builder = new EntryBuilder().debit('cash', cash).credit('owner_equity', cash);
    const lines = builder.lines();
    const note = 'Opening balances from the balance sheet opening';
    const saved = (await sql<{ id: string }>`INSERT INTO journal_entries(organization_id, location_id, entry_date, note, entered_by,
        source_type, source_id, automatic)
      VALUES (${actor.orgId}, ${input.location_id}, ${opening.as_of}::date, ${note}, ${actor.userId},
        'opening', ${opening.id}, true) RETURNING id`.execute(trx)).rows[0];
    if (!saved) throw new Error('Opening ledger entry save failed');
    for (const line of lines) {
      await sql`INSERT INTO journal_lines(organization_id, location_id, entry_id, account_code, debit, credit)
        VALUES (${actor.orgId}, ${input.location_id}, ${saved.id}, ${line.account_code}, ${line.debit}::numeric, ${line.credit}::numeric)`.execute(trx);
    }
    const entry = (await sql<Row>`SELECT e.id, e.location_id, e.entry_date::text AS entry_date, e.note, e.entered_by,
        e.entered_at, e.source_type, e.source_id, e.automatic,
        COALESCE((SELECT json_agg(json_build_object('account_code', l.account_code, 'debit', l.debit::text, 'credit', l.credit::text) ORDER BY l.id)
          FROM journal_lines l WHERE l.entry_id=e.id AND l.location_id=e.location_id), '[]'::json) AS lines
      FROM journal_entries e WHERE e.organization_id=${actor.orgId} AND e.id=${saved.id}`.execute(trx)).rows[0];
    if (!entry) throw new Error('Opening ledger entry not returned');
    const difference = cash - savedEquity;
    const response: Row = {
      ...entry,
      opening: { id: opening.id, as_of: opening.as_of, cash_amount: formatCents(cash), owner_equity_amount: formatCents(savedEquity) },
      difference: formatCents(difference), notes: OPENING_NOTES,
    };
    await auditAuth(trx, actor, 'ledger.opening.import', 'journal_entry', saved.id, input.location_id, response);
    return response;
  });
}

export async function ledgerTrialBalanceReport(db: Kysely<unknown>, p: Principal | null, q: z.infer<typeof ledgerTrialBalanceQuery>): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const date = (await sql<{ as_of: string }>`SELECT COALESCE(${q.as_of ?? null}::date, CURRENT_DATE)::text AS as_of`.execute(db)).rows[0]?.as_of;
  if (!date) throw new Error('As-of date not returned');
  const rows = (await sql<{ account_code: string; debits: string; credits: string; debit_balance: string; credit_balance: string }>`
    SELECT l.account_code, sum(l.debit)::numeric(30,2)::text AS debits, sum(l.credit)::numeric(30,2)::text AS credits,
      (sum(l.debit) - sum(l.credit))::numeric(30,2)::text AS debit_balance,
      (sum(l.credit) - sum(l.debit))::numeric(30,2)::text AS credit_balance
    FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id AND e.location_id=l.location_id
    WHERE e.organization_id=${actor.orgId} AND e.location_id=${q.location_id} AND e.entry_date <= ${date}::date
    GROUP BY l.account_code`.execute(db)).rows;
  const counts = (await sql<{ entry_count: number; automatic_entry_count: number; manual_entry_count: number }>`
    SELECT count(*)::int AS entry_count, count(*) FILTER (WHERE automatic)::int AS automatic_entry_count,
      count(*) FILTER (WHERE NOT automatic)::int AS manual_entry_count
    FROM journal_entries WHERE organization_id=${actor.orgId} AND location_id=${q.location_id} AND entry_date <= ${date}::date`.execute(db)).rows[0];
  const accounts = manualAccountDefinitions.map(account => {
    const row = rows.find(item => item.account_code === account.code);
    return {
      ...account, debits: row?.debits ?? '0.00', credits: row?.credits ?? '0.00',
      debit_balance: row?.debit_balance ?? '0.00', credit_balance: row?.credit_balance ?? '0.00',
      balance: (account.type === 'asset' || account.type === 'expense' ? row?.debit_balance : row?.credit_balance) ?? '0.00',
    };
  });
  const totalDebits = accounts.reduce((sum, item) => sum + toCents(item.debits), 0n);
  const totalCredits = accounts.reduce((sum, item) => sum + toCents(item.credits), 0n);
  return {
    location_id: q.location_id, as_of: date, accounts,
    total_debits: formatCents(totalDebits), total_credits: formatCents(totalCredits),
    balanced: totalDebits === totalCredits,
    entry_count: counts?.entry_count ?? 0, automatic_entry_count: counts?.automatic_entry_count ?? 0,
    manual_entry_count: counts?.manual_entry_count ?? 0, notes: TRIAL_BALANCE_NOTES,
  };
}

export async function ledgerTrialBalanceCsv(db: Kysely<unknown>, p: Principal | null, q: z.infer<typeof ledgerTrialBalanceQuery>): Promise<string> {
  const report = await ledgerTrialBalanceReport(db, p, q);
  const lines = ['section,code,name,type,debits,credits,debit_balance,credit_balance,balance'];
  const add = (...values: unknown[]) => lines.push(values.map(csvCell).join(','));
  add('report', '', 'Location', report.location_id, '', '', '', '', '');
  add('report', '', 'As of', report.as_of, '', '', '', '', '');
  for (const account of report.accounts as Row[]) {
    add('account', account.code, account.name, account.type, account.debits, account.credits, account.debit_balance, account.credit_balance, account.balance);
  }
  add('total', '', '', '', report.total_debits, report.total_credits, '', '', report.balanced ? 'balanced' : 'unbalanced');
  for (const note of report.notes as string[]) add('note', '', note, '', '', '', '', '', '');
  return `${lines.join('\n')}\n`;
}

export async function ledgerTrialBalancePdf(db: Kysely<unknown>, p: Principal | null, q: z.infer<typeof ledgerTrialBalanceQuery>): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await ledgerTrialBalanceReport(db, p, q);
  const branding = await getBranding(db, q.location_id);
  const location = (await sql<Row>`SELECT name, address_line1, address_line2, city, region, county, postal_code, country, phone, email
    FROM locations WHERE organization_id=${p.orgId} AND id=${q.location_id}`.execute(db)).rows[0] ?? {};
  const accountRows = (report.accounts as Row[])
    .filter(account => toCents(account.debits) !== 0n || toCents(account.credits) !== 0n)
    .map(account => [`${String(account.code)} ${String(account.name)}`, String(account.type),
      String(account.debits), String(account.credits), String(account.balance)]);
  const sections: PdfSection[] = [
    { kind: 'summary', rows: [
      { label: 'Total debits', value: String(report.total_debits) },
      { label: 'Total credits', value: String(report.total_credits) },
      { label: 'Balanced', value: report.balanced ? 'Yes' : 'No', strong: true },
      { label: 'Entries', value: `${String(report.entry_count)} (${String(report.automatic_entry_count)} automatic, ${String(report.manual_entry_count)} manual)` },
    ] },
    { kind: 'table', table: {
      columns: [
        { label: 'Account', width: 200 }, { label: 'Type', width: 70 },
        { label: 'Debits', width: 84, align: 'right' }, { label: 'Credits', width: 84, align: 'right' },
        { label: 'Balance', width: 94, align: 'right' },
      ],
      rows: accountRows,
    } },
    ...(report.notes as string[]).map(note => ({ kind: 'note' as const, text: note })),
  ];
  return {
    pdf: reportPdf({ title: 'Trial Balance', subtitle: `As of ${String(report.as_of)}`, sections }, branding, location),
    filename: `trial-balance-${String(report.as_of)}.pdf`,
  };
}
