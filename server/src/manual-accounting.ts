import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { PlatformError, uuid } from './platform.js';
import type { ValuationQuery } from './reports.js';

type Row = Record<string, unknown>;

const accounts = [
  { code: 'cash', name: 'Cash', type: 'asset' },
  { code: 'bank', name: 'Bank', type: 'asset' },
  { code: 'invoice_receivables', name: 'Invoice receivables', type: 'asset' },
  { code: 'inventory', name: 'Inventory', type: 'asset' },
  { code: 'fixed_assets', name: 'Fixed assets', type: 'asset' },
  { code: 'accounts_payable', name: 'Accounts payable', type: 'liability' },
  { code: 'sales_tax_owed', name: 'Sales tax owed', type: 'liability' },
  { code: 'customer_deposits', name: 'Customer deposits', type: 'liability' },
  { code: 'store_credit', name: 'Store credit', type: 'liability' },
  { code: 'owner_equity', name: 'Owner equity', type: 'equity' },
  { code: 'income', name: 'Income', type: 'income' },
  { code: 'expenses', name: 'Expenses', type: 'expense' },
] as const;

const NOTES = [
  'Manual accounting entries are separate from the existing balance sheet and profit and loss reports.',
  'Existing transactions and opening balances are not posted automatically. This is a partial accounting record, not a complete balance sheet.',
  'Reversals take effect on their reversal date. Account balances include entries through the selected date.',
];

const isoDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date as YYYY-MM-DD')
  .refine(value => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, 'Use a valid date');
const amount = z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,2})?$/.test(value), 'Use a money amount with at most 2 places');
const accountCode = z.enum(['cash', 'bank', 'invoice_receivables', 'inventory', 'fixed_assets', 'accounts_payable',
  'sales_tax_owed', 'customer_deposits', 'store_credit', 'owner_equity', 'income', 'expenses']);
const cents = (value: string): bigint => {
  if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) return 0n;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole ?? '0') * 100n + BigInt(fraction.padEnd(2, '0'));
};
const lineInput = z.object({ account_code: accountCode, debit: amount.optional(), credit: amount.optional() }).strict()
  .refine(line => (cents(line.debit ?? '0') > 0n) !== (cents(line.credit ?? '0') > 0n),
    'Each line must have a positive debit or credit, but not both');
export const manualEntryInput = z.object({
  location_id: uuid, entry_date: isoDate, note: z.string().trim().max(400).optional(), lines: z.array(lineInput).min(2),
}).strict().refine(entry => entry.lines.reduce((sum, line) => sum + cents(line.debit ?? '0') - cents(line.credit ?? '0'), 0n) === 0n,
  'Debits and credits must be equal');
export const manualReversalInput = z.object({ reversal_date: isoDate, reason: z.string().trim().min(1).max(400) }).strict();
export type ManualEntryInput = z.infer<typeof manualEntryInput>;
export type ManualReversalInput = z.infer<typeof manualReversalInput>;

async function access(db: Kysely<unknown>, p: Principal | null, permission: string, location: string): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, permission, location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId}
    AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return p;
}

const entryColumns = sql`e.id, e.location_id, e.entry_date::text AS entry_date, e.note, e.entered_by, e.entered_at,
  e.reversal_of, e.reversal_reason,
  COALESCE((SELECT json_agg(json_build_object('account_code', l.account_code, 'debit', l.debit::text, 'credit', l.credit::text) ORDER BY l.id)
    FROM journal_lines l WHERE l.entry_id=e.id AND l.location_id=e.location_id), '[]'::json) AS lines`;

export async function manualEntriesReport(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Row> {
  const actor = await access(db, p, 'reports.read', location);
  const entries = (await sql<Row>`SELECT ${entryColumns} FROM journal_entries e
    WHERE e.organization_id=${actor.orgId} AND e.location_id=${location}
    ORDER BY e.entry_date, e.entered_at, e.id`.execute(db)).rows;
  return { location_id: location, entries, notes: NOTES };
}

export async function manualAccountsReport(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<Row> {
  const actor = await access(db, p, 'reports.read', q.location_id);
  const date = (await sql<{ as_of: string }>`SELECT COALESCE(${q.as_of ?? null}::date, CURRENT_DATE)::text AS as_of`.execute(db)).rows[0];
  if (!date) throw new Error('As-of date not returned');
  const rows = (await sql<{ account_code: string; debits: string; credits: string; debit_balance: string; credit_balance: string }>`SELECT l.account_code,
      sum(l.debit)::numeric(30,2)::text AS debits, sum(l.credit)::numeric(30,2)::text AS credits,
      (sum(l.debit) - sum(l.credit))::numeric(30,2)::text AS debit_balance,
      (sum(l.credit) - sum(l.debit))::numeric(30,2)::text AS credit_balance
    FROM journal_lines l JOIN journal_entries e ON e.id=l.entry_id AND e.location_id=l.location_id
    WHERE e.organization_id=${actor.orgId} AND e.location_id=${q.location_id} AND e.entry_date <= ${date.as_of}::date
    GROUP BY l.account_code`.execute(db)).rows;
  return { location_id: q.location_id, as_of: date.as_of, accounts: accounts.map(account => {
    const row = rows.find(item => item.account_code === account.code);
    return { ...account, debits: row?.debits ?? '0.00', credits: row?.credits ?? '0.00',
      balance: (account.type === 'asset' || account.type === 'expense' ? row?.debit_balance : row?.credit_balance) ?? '0.00' };
  }), notes: NOTES };
}

export async function createManualEntry(db: Kysely<unknown>, p: Principal | null, input: ManualEntryInput): Promise<Row> {
  const actor = await access(db, p, 'reports.manage', input.location_id);
  return db.transaction().execute(async trx => {
    const saved = (await sql<{ id: string }>`INSERT INTO journal_entries(organization_id, location_id, entry_date, note, entered_by)
      VALUES (${actor.orgId}, ${input.location_id}, ${input.entry_date}::date, ${input.note || null}, ${actor.userId}) RETURNING id`.execute(trx)).rows[0];
    if (!saved) throw new Error('Manual entry save failed');
    for (const line of input.lines) {
      await sql`INSERT INTO journal_lines(organization_id, location_id, entry_id, account_code, debit, credit)
        VALUES (${actor.orgId}, ${input.location_id}, ${saved.id}, ${line.account_code}, ${line.debit ?? '0'}::numeric, ${line.credit ?? '0'}::numeric)`.execute(trx);
    }
    const entry = (await sql<Row>`SELECT ${entryColumns} FROM journal_entries e WHERE e.id=${saved.id}`.execute(trx)).rows[0];
    if (!entry) throw new Error('Manual entry not returned');
    await auditAuth(trx, actor, 'manual_entry.create', 'journal_entry', saved.id, input.location_id, entry);
    return entry;
  });
}

export async function reverseManualEntry(db: Kysely<unknown>, p: Principal | null, id: string, input: ManualReversalInput): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  return db.transaction().execute(async trx => {
    const original = (await sql<{ id: string; location_id: string; entry_date: string; reversal_of: string | null }>`SELECT id, location_id,
      entry_date::text AS entry_date, reversal_of FROM journal_entries
      WHERE organization_id=${p.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!original) throw new PlatformError('Manual entry not found', 404);
    const actor = await access(trx, p, 'reports.manage', original.location_id);
    if (original.reversal_of) throw new PlatformError('A reversal cannot be reversed', 409);
    if (input.reversal_date < original.entry_date) throw new PlatformError('Reversal date must not be before the entry date', 409);
    const existing = (await sql<{ id: string }>`SELECT id FROM journal_entries WHERE reversal_of=${id} AND location_id=${original.location_id}`.execute(trx)).rows[0];
    if (existing) throw new PlatformError('Manual entry is already reversed', 409);
    const saved = (await sql<{ id: string }>`INSERT INTO journal_entries(organization_id, location_id, entry_date, note, entered_by, reversal_of, reversal_reason)
      VALUES (${actor.orgId}, ${original.location_id}, ${input.reversal_date}::date, NULL, ${actor.userId}, ${id}, ${input.reason}) RETURNING id`.execute(trx)).rows[0];
    if (!saved) throw new Error('Manual reversal save failed');
    await sql`INSERT INTO journal_lines(organization_id, location_id, entry_id, account_code, debit, credit)
      SELECT organization_id, location_id, ${saved.id}, account_code, credit, debit FROM journal_lines
      WHERE entry_id=${id} AND location_id=${original.location_id}`.execute(trx);
    const entry = (await sql<Row>`SELECT ${entryColumns} FROM journal_entries e WHERE e.id=${saved.id}`.execute(trx)).rows[0];
    if (!entry) throw new Error('Manual reversal not returned');
    await auditAuth(trx, actor, 'manual_entry.reverse', 'journal_entry', saved.id, original.location_id, entry);
    return entry;
  });
}
