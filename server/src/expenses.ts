import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { PlatformError, uuid } from './platform.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;

export const expenseCategories = ['rent', 'utilities', 'insurance', 'supplies', 'parts_purchase', 'fees', 'other'] as const;
export type ExpenseCategory = (typeof expenseCategories)[number];

const money = (min: number) => z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,2})?$/.test(value) && Number(value) >= min, 'Use a money amount with at most 2 places');
const isoDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date as YYYY-MM-DD')
  .refine(value => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, 'Use a valid date');

export const createExpenseInput = z.object({
  location_id: uuid, expense_date: isoDate, vendor_id: uuid.nullable().optional(),
  category: z.enum(expenseCategories), description: z.string().trim().min(1).max(400),
  amount: money(0.01), tax_amount: money(0).optional(),
}).strict();
export type CreateExpenseInput = z.infer<typeof createExpenseInput>;
export const voidExpenseInput = z.object({ reason: z.string().trim().min(1).max(400) }).strict();
export const expenseListQuery = z.object({ location_id: uuid, from: isoDate.optional(), to: isoDate.optional() }).strict();
export type ExpenseListQuery = z.infer<typeof expenseListQuery>;

async function access(db: DB, p: Principal | null, permission: string, location: string | null): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  if (!location) throw new PlatformError('Choose an active location', 403);
  await requirePermission(db, p, permission, location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return p;
}

const expenseColumns = sql`e.id, e.organization_id, e.location_id, e.expense_date::text AS expense_date, e.vendor_id,
  v.name::text AS vendor_name, e.category, e.description, e.amount::text AS amount, e.tax_amount::text AS tax_amount,
  e.created_by, e.created_at, (ev.id IS NOT NULL) AS voided, ev.reason AS void_reason`;

export async function createExpense(db: Kysely<unknown>, p: Principal | null, input: CreateExpenseInput): Promise<Row> {
  const actor = await access(db, p, 'expenses.write', input.location_id);
  return db.transaction().execute(async trx => {
    if (input.vendor_id) {
      const vendor = (await sql<{ id: string }>`SELECT id FROM vendors WHERE organization_id=${actor.orgId} AND id=${input.vendor_id}`.execute(trx)).rows[0];
      if (!vendor) throw new PlatformError('Vendor not found', 404);
    }
    const row = (await sql<Row>`INSERT INTO expenses(organization_id,location_id,expense_date,vendor_id,category,description,amount,tax_amount,created_by)
      VALUES (${actor.orgId},${input.location_id},${input.expense_date}::date,${input.vendor_id ?? null},${input.category},${input.description},
        ${input.amount}::numeric,${input.tax_amount ?? '0'}::numeric,${actor.userId})
      RETURNING id, organization_id, location_id, expense_date::text AS expense_date, vendor_id, category, description,
        amount::text AS amount, tax_amount::text AS tax_amount, created_by, created_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Expense creation failed');
    await auditAuth(trx, actor, 'expense.create', 'expense', row.id, input.location_id, row);
    return { ...row, vendor_name: null, voided: false, void_reason: null };
  });
}

export async function listExpenses(db: Kysely<unknown>, p: Principal | null, q: ExpenseListQuery): Promise<Row[]> {
  const actor = await access(db, p, 'expenses.read', q.location_id);
  const from = q.from ?? '0001-01-01';
  const to = q.to ?? '9999-12-31';
  return (await sql<Row>`SELECT ${expenseColumns} FROM expenses e
    LEFT JOIN vendors v ON v.organization_id=e.organization_id AND v.id=e.vendor_id
    LEFT JOIN expense_voids ev ON ev.expense_id=e.id
    WHERE e.organization_id=${actor.orgId} AND e.location_id=${q.location_id}
      AND e.expense_date BETWEEN ${from}::date AND ${to}::date
    ORDER BY e.expense_date DESC, e.created_at DESC, e.id`.execute(db)).rows;
}

// Voiding is append-only: the original expense row stays. Reports skip voided expenses.
export async function voidExpense(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const expense = (await sql<{ location_id: string }>`SELECT location_id FROM expenses WHERE organization_id=${actor.orgId} AND id=${id}`.execute(trx)).rows[0];
    if (!expense) throw new PlatformError('Expense not found', 404);
    await access(trx, actor, 'expenses.manage', expense.location_id);
    const existing = (await sql<{ id: string }>`SELECT id FROM expense_voids WHERE expense_id=${id}`.execute(trx)).rows[0];
    if (existing) throw new PlatformError('Expense is already voided', 409);
    const row = (await sql<Row>`INSERT INTO expense_voids(organization_id,location_id,expense_id,reason,voided_by)
      VALUES (${actor.orgId},${expense.location_id},${id},${reason},${actor.userId}) RETURNING id, expense_id, reason, created_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Expense void failed');
    await auditAuth(trx, actor, 'expense.void', 'expense', id, expense.location_id, row);
    return row;
  });
}
