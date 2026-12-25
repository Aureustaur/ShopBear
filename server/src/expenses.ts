import { createHash, randomUUID } from 'node:crypto';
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
export const updateExpenseInput = z.object({
  expense_date: isoDate.optional(), vendor_id: uuid.nullable().optional(), category: z.enum(expenseCategories).optional(),
  description: z.string().trim().min(1).max(400).optional(), amount: money(0.01).optional(), tax_amount: money(0).optional(),
}).strict().refine(value => Object.keys(value).length > 0, 'Provide at least one change');
export type UpdateExpenseInput = z.infer<typeof updateExpenseInput>;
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
  e.created_by, e.created_at, (ev.id IS NOT NULL) AS voided, ev.reason AS void_reason,
  (SELECT count(*)::int FROM expense_receipts er WHERE er.organization_id=e.organization_id AND er.expense_id=e.id) AS receipt_count`;

async function expenseRowById(db: DB, org: string, id: string): Promise<Row> {
  const row = (await sql<Row>`SELECT ${expenseColumns} FROM expenses e
    LEFT JOIN vendors v ON v.organization_id=e.organization_id AND v.id=e.vendor_id
    LEFT JOIN expense_voids ev ON ev.expense_id=e.id
    WHERE e.organization_id=${org} AND e.id=${id}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Expense not found', 404);
  return row;
}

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
    return { ...row, vendor_name: null, voided: false, void_reason: null, receipt_count: 0 };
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

// Return recorded snapshots in sequence order. A baseline is only the state at migration time.
export async function listExpenseHistory(db: Kysely<unknown>, p: Principal | null, id: string): Promise<Row[]> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const expense = await expenseRecord(db, p, id);
  await access(db, p, 'expenses.read', expense.location_id);
  return (await sql<Row>`SELECT h.id, h.sequence::text AS sequence, h.event_type, h.expense_date::text AS expense_date,
      h.vendor_id, h.category, h.description, h.amount::text AS amount, h.tax_amount::text AS tax_amount,
      h.void_reason, h.recorded_at
    FROM expense_history h
    WHERE h.organization_id=${p.orgId} AND h.location_id=${expense.location_id} AND h.expense_id=${id}
    ORDER BY h.sequence`.execute(db)).rows;
}

// Edits an active expense and audits the row before and after. Voided expenses and rows posted by a recurring schedule stay locked.
export async function updateExpense(db: Kysely<unknown>, p: Principal | null, id: string, input: UpdateExpenseInput): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const current = (await sql<{ location_id: string }>`SELECT location_id FROM expenses
      WHERE organization_id=${actor.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!current) throw new PlatformError('Expense not found', 404);
    await access(trx, actor, 'expenses.write', current.location_id);
    const voided = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM expense_voids
      WHERE organization_id=${actor.orgId} AND expense_id=${id}) AS ok`.execute(trx)).rows[0]?.ok;
    if (voided) throw new PlatformError('Expense is voided', 409);
    const posted = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM recurring_expense_postings
      WHERE organization_id=${actor.orgId} AND expense_id=${id}) AS ok`.execute(trx)).rows[0]?.ok;
    if (posted) throw new PlatformError('Recurring expense postings cannot be edited', 409);
    const before = await expenseRowById(trx, actor.orgId, id);
    if (input.vendor_id !== undefined) await validateExpenseVendor(trx, actor.orgId, input.vendor_id);
    const changes = [];
    if (input.expense_date !== undefined) changes.push(sql`expense_date=${input.expense_date}::date`);
    if (input.vendor_id !== undefined) changes.push(sql`vendor_id=${input.vendor_id}`);
    if (input.category !== undefined) changes.push(sql`category=${input.category}`);
    if (input.description !== undefined) changes.push(sql`description=${input.description}`);
    if (input.amount !== undefined) changes.push(sql`amount=${input.amount}::numeric`);
    if (input.tax_amount !== undefined) changes.push(sql`tax_amount=${input.tax_amount}::numeric`);
    await sql`UPDATE expenses SET ${sql.join(changes)} WHERE organization_id=${actor.orgId} AND id=${id}`.execute(trx);
    const after = await expenseRowById(trx, actor.orgId, id);
    await auditAuth(trx, actor, 'expense.update', 'expense', id, current.location_id, { before, after });
    return after;
  });
}

// Voiding is append-only: the original expense row stays. Reports skip voided expenses.
export async function voidExpense(db: Kysely<unknown>, p: Principal | null, id: string, reason: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const expense = (await sql<{ location_id: string }>`SELECT location_id FROM expenses WHERE organization_id=${actor.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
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

export const expenseReceiptMimeTypes = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'] as const;
export type ExpenseReceiptMimeType = (typeof expenseReceiptMimeTypes)[number];

export const expenseReceiptUploadInput = z.object({
  filename: z.string().min(1).max(255).refine(value => !Array.from(value).some(char => {
    const code = char.codePointAt(0) ?? 0;
    return code < 32 || code === 127;
  }), 'Use a file name without control characters'),
  mime_type: z.enum(expenseReceiptMimeTypes),
  data_base64: z.string().min(1).max(2796204).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, 'Use valid base64 data'),
}).strict();
export type ExpenseReceiptUploadInput = z.infer<typeof expenseReceiptUploadInput>;

async function expenseRecord(db: DB, p: Principal, id: string): Promise<{ id: string; location_id: string }> {
  const row = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM expenses
    WHERE organization_id=${p.orgId} AND id=${id}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Expense not found', 404);
  return row;
}

function validateReceipt(input: ExpenseReceiptUploadInput): Buffer {
  const data = Buffer.from(input.data_base64, 'base64');
  const png = data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpg = data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  const webp = data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
  const pdf = data.length >= 5 && data.toString('ascii', 0, 5) === '%PDF-';
  const matches = (input.mime_type === 'image/png' && png) || (input.mime_type === 'image/jpeg' && jpg) ||
    (input.mime_type === 'image/webp' && webp) || (input.mime_type === 'application/pdf' && pdf);
  if (!data.length || data.length > 2097152 || data.toString('base64') !== input.data_base64 || !matches) {
    throw new PlatformError('Upload a PNG, JPEG, WebP, or PDF receipt up to 2 MiB');
  }
  return data;
}

export async function listExpenseReceipts(db: Kysely<unknown>, p: Principal | null, expenseId: string): Promise<Row[]> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const expense = await expenseRecord(db, p, expenseId);
  await access(db, p, 'expenses.read', expense.location_id);
  return (await sql<Row>`SELECT r.id, r.organization_id, r.location_id, r.expense_id, m.original_filename AS filename,
      m.mime_type, m.byte_size, r.uploaded_by, r.created_at
    FROM expense_receipts r JOIN media_assets m ON m.id=r.media_asset_id AND m.organization_id=r.organization_id
    WHERE r.organization_id=${p.orgId} AND r.expense_id=${expenseId}
    ORDER BY r.created_at, r.id`.execute(db)).rows;
}

export async function createExpenseReceipt(db: Kysely<unknown>, p: Principal | null, expenseId: string, input: ExpenseReceiptUploadInput): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const expense = await expenseRecord(trx, actor, expenseId);
    await access(trx, actor, 'expenses.write', expense.location_id);
    const voided = (await sql<{ voided: boolean }>`SELECT EXISTS(SELECT 1 FROM expense_voids
      WHERE organization_id=${actor.orgId} AND expense_id=${expenseId}) AS voided`.execute(trx)).rows[0]?.voided;
    if (voided) throw new PlatformError('Expense is voided', 409);
    const data = validateReceipt(input);
    const mediaId = randomUUID();
    const hash = createHash('sha256').update(data).digest('hex');
    const actorId = actor.kind === 'session' ? actor.userId : null;
    await sql`INSERT INTO media_assets(id, organization_id, location_id, kind, original_filename, storage_key, mime_type, byte_size, sha256, content, uploaded_by)
      VALUES (${mediaId}, ${actor.orgId}, ${expense.location_id}, 'expense_receipt', ${input.filename}, ${mediaId}, ${input.mime_type},
        ${data.length}, ${hash}, ${data}, ${actorId})`.execute(trx);
    const row = (await sql<Row>`INSERT INTO expense_receipts(organization_id, location_id, expense_id, media_asset_id, uploaded_by)
      VALUES (${actor.orgId}, ${expense.location_id}, ${expenseId}, ${mediaId}, ${actorId})
      RETURNING id, organization_id, location_id, expense_id, uploaded_by, created_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Receipt creation failed');
    const result = { ...row, filename: input.filename, mime_type: input.mime_type, byte_size: data.length };
    await auditAuth(trx, actor, 'expense.receipt.create', 'expense_receipt', row.id, expense.location_id, result);
    return result;
  });
}

export async function expenseReceiptContent(db: Kysely<unknown>, p: Principal | null, id: string): Promise<{ content: Buffer; mime_type: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const receipt = (await sql<{ location_id: string; media_asset_id: string; mime_type: string }>`SELECT r.location_id, r.media_asset_id, m.mime_type
    FROM expense_receipts r JOIN media_assets m ON m.id=r.media_asset_id AND m.organization_id=r.organization_id
    WHERE r.organization_id=${p.orgId} AND r.id=${id}`.execute(db)).rows[0];
  if (!receipt) throw new PlatformError('Receipt not found', 404);
  await access(db, p, 'expenses.read', receipt.location_id);
  const asset = (await sql<{ content: Buffer }>`SELECT content FROM media_assets
    WHERE organization_id=${p.orgId} AND id=${receipt.media_asset_id}`.execute(db)).rows[0];
  if (!asset) throw new PlatformError('Receipt not found', 404);
  return { content: asset.content, mime_type: receipt.mime_type };
}

export const recurringFrequencies = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;
export type RecurringFrequency = (typeof recurringFrequencies)[number];

export const recurringExpenseInput = z.object({
  location_id: uuid, vendor_id: uuid.nullable().optional(),
  category: z.enum(expenseCategories), description: z.string().trim().min(1).max(400),
  amount: money(0.01), tax_amount: money(0).optional(),
  frequency: z.enum(recurringFrequencies), next_due_date: isoDate,
}).strict();
export type RecurringExpenseInput = z.infer<typeof recurringExpenseInput>;
export const recurringExpensePatchInput = z.object({
  vendor_id: uuid.nullable().optional(), category: z.enum(expenseCategories).optional(),
  description: z.string().trim().min(1).max(400).optional(),
  amount: money(0.01).optional(), tax_amount: money(0).optional(),
  frequency: z.enum(recurringFrequencies).optional(), next_due_date: isoDate.optional(),
  is_active: z.boolean().optional(),
}).strict().refine(value => Object.keys(value).length > 0, 'Provide at least one change');
export type RecurringExpensePatchInput = z.infer<typeof recurringExpensePatchInput>;
export const postRecurringInput = z.object({ location_id: uuid, as_of: isoDate.optional() }).strict();

export const dayOf = (date: string): number => Number(date.slice(8, 10));

// Moves a due date forward one period. Monthly, quarterly, and yearly dates keep their anchor day,
// clamped to the last day of the target month (Jan 31 monthly is Feb 28, then Mar 31).
export function advanceDueDate(date: string, frequency: RecurringFrequency, anchorDay: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  if (frequency === 'weekly') {
    return new Date(Date.UTC(year, month - 1, day + 7)).toISOString().slice(0, 10);
  }
  const months = frequency === 'monthly' ? 1 : frequency === 'quarterly' ? 3 : 12;
  const total = month - 1 + months;
  const targetYear = year + Math.floor(total / 12);
  const targetMonth = total % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(anchorDay, lastDay);
  return `${String(targetYear).padStart(4, '0')}-${String(targetMonth + 1).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
}

const recurringColumns = sql`r.id, r.organization_id, r.location_id, r.vendor_id, v.name::text AS vendor_name,
  r.category, r.description, r.amount::text AS amount, r.tax_amount::text AS tax_amount, r.frequency,
  r.next_due_date::text AS next_due_date, r.is_active, r.created_by, r.created_at, r.updated_at`;

async function recurringRows(db: DB, org: string, location: string): Promise<Row[]> {
  return (await sql<Row>`SELECT ${recurringColumns} FROM recurring_expenses r
    LEFT JOIN vendors v ON v.organization_id=r.organization_id AND v.id=r.vendor_id
    WHERE r.organization_id=${org} AND r.location_id=${location}
    ORDER BY r.is_active DESC, r.next_due_date, r.created_at, r.id`.execute(db)).rows;
}

async function recurringRowById(db: DB, org: string, id: string): Promise<Row> {
  const row = (await sql<Row>`SELECT ${recurringColumns} FROM recurring_expenses r
    LEFT JOIN vendors v ON v.organization_id=r.organization_id AND v.id=r.vendor_id
    WHERE r.organization_id=${org} AND r.id=${id}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Recurring expense not found', 404);
  return row;
}

async function validateExpenseVendor(db: DB, org: string, vendorId: string | null | undefined): Promise<void> {
  if (!vendorId) return;
  const vendor = (await sql<{ id: string }>`SELECT id FROM vendors WHERE organization_id=${org} AND id=${vendorId}`.execute(db)).rows[0];
  if (!vendor) throw new PlatformError('Vendor not found', 404);
}

export async function listRecurringExpenses(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Row[]> {
  const actor = await access(db, p, 'expenses.read', location);
  return recurringRows(db, actor.orgId, location);
}

export async function createRecurringExpense(db: Kysely<unknown>, p: Principal | null, input: RecurringExpenseInput): Promise<Row> {
  const actor = await access(db, p, 'expenses.write', input.location_id);
  return db.transaction().execute(async trx => {
    await validateExpenseVendor(trx, actor.orgId, input.vendor_id);
    const actorId = actor.kind === 'session' ? actor.userId : null;
    const row = (await sql<{ id: string }>`INSERT INTO recurring_expenses(organization_id,location_id,vendor_id,category,description,amount,tax_amount,frequency,next_due_date,anchor_day,created_by)
      VALUES (${actor.orgId},${input.location_id},${input.vendor_id ?? null},${input.category},${input.description},
        ${input.amount}::numeric,${input.tax_amount ?? '0'}::numeric,${input.frequency},${input.next_due_date}::date,${dayOf(input.next_due_date)},${actorId})
      RETURNING id`.execute(trx)).rows[0];
    if (!row) throw new Error('Recurring expense creation failed');
    const result = await recurringRowById(trx, actor.orgId, row.id);
    await auditAuth(trx, actor, 'expense.recurring.create', 'recurring_expense', row.id, input.location_id, result);
    return result;
  });
}

export async function updateRecurringExpense(db: Kysely<unknown>, p: Principal | null, id: string, input: RecurringExpensePatchInput): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const current = (await sql<{ location_id: string }>`SELECT location_id FROM recurring_expenses
      WHERE organization_id=${actor.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!current) throw new PlatformError('Recurring expense not found', 404);
    await access(trx, actor, 'expenses.write', current.location_id);
    const before = await recurringRowById(trx, actor.orgId, id);
    if (input.vendor_id !== undefined) await validateExpenseVendor(trx, actor.orgId, input.vendor_id);
    const changes = [sql`updated_at=now()`];
    if (input.vendor_id !== undefined) changes.push(sql`vendor_id=${input.vendor_id}`);
    if (input.category !== undefined) changes.push(sql`category=${input.category}`);
    if (input.description !== undefined) changes.push(sql`description=${input.description}`);
    if (input.amount !== undefined) changes.push(sql`amount=${input.amount}::numeric`);
    if (input.tax_amount !== undefined) changes.push(sql`tax_amount=${input.tax_amount}::numeric`);
    if (input.frequency !== undefined) changes.push(sql`frequency=${input.frequency}`);
    if (input.next_due_date !== undefined) {
      changes.push(sql`next_due_date=${input.next_due_date}::date`);
      changes.push(sql`anchor_day=${dayOf(input.next_due_date)}`);
    }
    if (input.is_active !== undefined) changes.push(sql`is_active=${input.is_active}`);
    await sql`UPDATE recurring_expenses SET ${sql.join(changes)} WHERE organization_id=${actor.orgId} AND id=${id}`.execute(trx);
    const after = await recurringRowById(trx, actor.orgId, id);
    await auditAuth(trx, actor, 'expense.recurring.update', 'recurring_expense', id, current.location_id, { before, after });
    return after;
  });
}

type DueSchedule = {
  id: string; vendor_id: string | null; category: string; description: string; amount: string; tax_amount: string;
  frequency: RecurringFrequency; next_due_date: string; anchor_day: number;
};

// Posts one expense row for each unposted due date of each active schedule at one location, up to asOf.
// Posting rows keep each schedule period from being posted twice, and next_due_date moves past the last posted date.
// A null actor marks an automatic system job.
async function postDueForLocation(trx: Transaction<unknown>, org: string, location: string, asOf: string, actor: Principal | null): Promise<Row[]> {
  const actorId = actor?.kind === 'session' ? actor.userId : null;
  const due = (await sql<DueSchedule>`SELECT id, vendor_id, category, description, amount::text AS amount, tax_amount::text AS tax_amount,
      frequency, next_due_date::text AS next_due_date, anchor_day
    FROM recurring_expenses WHERE organization_id=${org} AND location_id=${location}
      AND is_active AND next_due_date <= ${asOf}::date
    ORDER BY next_due_date, id FOR UPDATE`.execute(trx)).rows;
  const postings: Row[] = [];
  for (const schedule of due) {
    let dueDate = schedule.next_due_date;
    let guard = 0;
    while (dueDate <= asOf) {
      guard += 1;
      if (guard > 1000) throw new PlatformError('Recurring expense is too far behind; set its next due date', 409);
      const posted = (await sql<{ id: string }>`SELECT id FROM recurring_expense_postings
        WHERE organization_id=${org} AND schedule_id=${schedule.id} AND due_date=${dueDate}::date`.execute(trx)).rows[0];
      if (!posted) {
        const expense = (await sql<Row>`INSERT INTO expenses(organization_id,location_id,expense_date,vendor_id,category,description,amount,tax_amount,created_by)
          VALUES (${org},${location},${dueDate}::date,${schedule.vendor_id},${schedule.category},${schedule.description},
            ${schedule.amount}::numeric,${schedule.tax_amount}::numeric,${actorId})
          RETURNING id, organization_id, location_id, expense_date::text AS expense_date, vendor_id, category, description,
            amount::text AS amount, tax_amount::text AS tax_amount, created_by, created_at`.execute(trx)).rows[0];
        if (!expense || typeof expense.id !== 'string') throw new Error('Recurring expense posting failed');
        const posting = (await sql<Row>`INSERT INTO recurring_expense_postings(organization_id,location_id,schedule_id,expense_id,due_date,created_by)
          VALUES (${org},${location},${schedule.id},${expense.id},${dueDate}::date,${actorId})
          RETURNING id, organization_id, location_id, schedule_id, expense_id, due_date::text AS due_date, created_by, created_at`.execute(trx)).rows[0];
        if (!posting) throw new Error('Recurring expense posting failed');
        await auditAuth(trx, actor, 'expense.recurring.post', 'expense', expense.id, location, {
          schedule_id: schedule.id, due_date: dueDate, posting_id: posting.id, automatic: actor === null, expense,
        });
        postings.push(posting);
      }
      dueDate = advanceDueDate(dueDate, schedule.frequency, schedule.anchor_day);
    }
    await sql`UPDATE recurring_expenses SET next_due_date=${dueDate}::date, updated_at=now()
      WHERE organization_id=${org} AND id=${schedule.id}`.execute(trx);
  }
  return postings;
}

// Manual posting from the API, with an expenses.write check on the caller.
export async function postDueRecurringExpenses(db: Kysely<unknown>, p: Principal | null, input: z.infer<typeof postRecurringInput>): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  const asOf = input.as_of ?? new Date().toISOString().slice(0, 10);
  return db.transaction().execute(async trx => {
    await access(trx, actor, 'expenses.write', input.location_id);
    const postings = await postDueForLocation(trx, actor.orgId, input.location_id, asOf, actor);
    return { as_of: asOf, posted_count: postings.length, postings, schedules: await recurringRows(trx, actor.orgId, input.location_id) };
  });
}

// Automatic posting for every active location, for the scheduler. Each location runs in its own transaction,
// so one failed location does not block the others.
export async function postAllDueRecurringExpenses(db: Kysely<unknown>, asOf = new Date().toISOString().slice(0, 10)): Promise<{ as_of: string; posted_count: number; location_count: number }> {
  const dueLocations = (await sql<{ organization_id: string; location_id: string }>`SELECT DISTINCT r.organization_id, r.location_id
    FROM recurring_expenses r JOIN locations l ON l.organization_id=r.organization_id AND l.id=r.location_id AND l.is_active AND l.archived_at IS NULL
    WHERE r.is_active AND r.next_due_date <= ${asOf}::date
    ORDER BY r.organization_id, r.location_id`.execute(db)).rows;
  let postedCount = 0;
  let locationCount = 0;
  for (const item of dueLocations) {
    try {
      const count = await db.transaction().execute(async trx =>
        (await postDueForLocation(trx, item.organization_id, item.location_id, asOf, null)).length);
      postedCount += count;
      locationCount += 1;
    } catch (error) {
      console.error('Recurring expense posting failed', item.location_id, error instanceof Error ? error.message : error);
    }
  }
  return { as_of: asOf, posted_count: postedCount, location_count: locationCount };
}

// Checks for due schedules every minute while the server runs.
export function startRecurringExpenseScheduler(db: Kysely<unknown>): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void postAllDueRecurringExpenses(db)
      .catch((error: unknown) => { console.error('Recurring expense scheduler tick failed', error instanceof Error ? error.message : error); })
      .finally(() => { busy = false; });
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
