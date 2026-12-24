import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InjectOptions } from 'light-my-request';
import pg from 'pg';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/database.js';
import { migrate } from '../src/migrations.js';
import { seed } from '../src/seed.js';
import { createFirstAdmin } from '../src/first-admin.js';
import { advanceDueDate, postAllDueRecurringExpenses } from '../src/expenses.js';

// A new database on the dedicated test server keeps this file independent of other workers.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `recurring_expenses_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'recurring-test-password';

describe('recurring expenses', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: testUrl });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
    } finally { await admin.end(); }
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    db = createDatabase(isolatedUrl.toString());
    await migrate(db, 'up');
    await seed(db);
    await createFirstAdmin(db, 'Recurring Admin', 'recurring-admin@example.test', password);
    app = await buildApp(db);
  });

  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          for (let i = 0; i < 30; i++) {
            try { await migrate(db, 'down'); } catch { break; }
          }
        } finally { await db.destroy(); }
      }
    } finally {
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('moves due dates by frequency with month-end clamping', () => {
    expect(advanceDueDate('2026-01-31', 'monthly', 31)).toBe('2026-02-28');
    expect(advanceDueDate('2026-02-28', 'monthly', 31)).toBe('2026-03-31');
    expect(advanceDueDate('2026-01-31', 'quarterly', 31)).toBe('2026-04-30');
    expect(advanceDueDate('2024-02-29', 'yearly', 29)).toBe('2025-02-28');
    expect(advanceDueDate('2026-12-29', 'weekly', 29)).toBe('2027-01-05');
  });

  it('creates schedules, posts due rows once, advances due dates, and enforces RBAC', async () => {
    if (!app || !db) throw new Error('Recurring expense test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'recurring-admin@example.test', password } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };
    const location: string = login.json().active_location_id;
    for (const [name, email, role] of [['Recurring Manager', 'recurring-manager@example.test', 'Manager'], ['Recurring Tech', 'recurring-tech@example.test', 'Tech'], ['Recurring Counter', 'recurring-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('recurring-manager@example.test');
    const techInject = await loginAs('recurring-tech@example.test');
    const counterInject = await loginAs('recurring-counter@example.test');
    const branchRes = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Recurring Branch', code: 'RECB' } });
    expect(branchRes.statusCode).toBe(201);
    const branch: string = branchRes.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Branch Counter', email: 'recurring-branch@example.test', password, role: 'Counter', location_id: branch } })).statusCode).toBe(201);
    const branchCounterInject = await loginAs('recurring-branch@example.test');

    const vendorRes = await inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'Power Co' } });
    expect(vendorRes.statusCode).toBe(201);
    const vendorId: string = vendorRes.json().id;

    const scheduleBody = (overrides: Record<string, unknown> = {}) => ({
      location_id: location, vendor_id: vendorId, category: 'utilities', description: 'Power bill',
      amount: '30.00', tax_amount: '3.00', frequency: 'monthly', next_due_date: '2026-01-31', ...overrides,
    });
    const postDue = (caller: typeof counterInject, body: Record<string, unknown>) => caller({ method: 'POST', url: '/api/v1/recurring-expenses/post-due', payload: body });

    // RBAC and validation.
    expect((await server.inject({ method: 'GET', url: `/api/v1/recurring-expenses?location_id=${location}` })).statusCode).toBe(401);
    expect((await techInject({ method: 'GET', url: `/api/v1/recurring-expenses?location_id=${location}` })).statusCode).toBe(403);
    expect((await techInject({ method: 'POST', url: '/api/v1/recurring-expenses', payload: scheduleBody() })).statusCode).toBe(403);
    expect((await postDue(techInject, { location_id: location, as_of: '2026-03-31' })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: '/api/v1/recurring-expenses', payload: scheduleBody({ location_id: branch }) })).statusCode).toBe(403);
    expect((await branchCounterInject({ method: 'GET', url: `/api/v1/recurring-expenses?location_id=${location}` })).statusCode).toBe(403);
    expect((await postDue(branchCounterInject, { location_id: location, as_of: '2026-03-31' })).statusCode).toBe(403);
    expect((await managerInject({ method: 'GET', url: `/api/v1/recurring-expenses?location_id=${branch}` })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: '/api/v1/recurring-expenses', payload: scheduleBody({ amount: '0' }) })).statusCode).toBe(400);
    expect((await counterInject({ method: 'POST', url: '/api/v1/recurring-expenses', payload: scheduleBody({ next_due_date: '2026-02-30' }) })).statusCode).toBe(400);
    expect((await counterInject({ method: 'POST', url: '/api/v1/recurring-expenses', payload: scheduleBody({ frequency: 'daily' }) })).statusCode).toBe(400);
    expect((await counterInject({ method: 'POST', url: '/api/v1/recurring-expenses', payload: scheduleBody({ vendor_id: '00000000-0000-4000-8000-000000000000' }) })).statusCode).toBe(404);

    // Create a monthly schedule and post three months of due rows.
    const created = await counterInject({ method: 'POST', url: '/api/v1/recurring-expenses', payload: scheduleBody() });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      location_id: location, vendor_id: vendorId, vendor_name: 'Power Co', category: 'utilities', description: 'Power bill',
      amount: '30.00', tax_amount: '3.00', frequency: 'monthly', next_due_date: '2026-01-31', is_active: true,
    });
    const monthlyId: string = created.json().id;
    expect((await techInject({ method: 'PATCH', url: `/api/v1/recurring-expenses/${monthlyId}`, payload: { is_active: false } })).statusCode).toBe(403);
    expect((await branchCounterInject({ method: 'PATCH', url: `/api/v1/recurring-expenses/${monthlyId}`, payload: { is_active: false } })).statusCode).toBe(403);
    const listed = await counterInject({ method: 'GET', url: `/api/v1/recurring-expenses?location_id=${location}` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toHaveLength(1);
    expect(listed.json()[0]).toMatchObject({ id: monthlyId, vendor_name: 'Power Co' });

    const firstRun = await postDue(counterInject, { location_id: location, as_of: '2026-03-31' });
    expect(firstRun.statusCode).toBe(200);
    expect(firstRun.json().posted_count).toBe(3);
    expect(firstRun.json().as_of).toBe('2026-03-31');
    expect(firstRun.json().postings.map((posting: { due_date: string }) => posting.due_date)).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
    expect(firstRun.json().schedules.find((row: { id: string }) => row.id === monthlyId).next_due_date).toBe('2026-04-30');
    const postedExpenses = (await sql<{ expense_date: string; amount: string; tax_amount: string; vendor_id: string | null; category: string; description: string; expense_id: string }>`SELECT e.expense_date::text AS expense_date, e.amount::text AS amount, e.tax_amount::text AS tax_amount,
        e.vendor_id, e.category, e.description, p.expense_id
      FROM recurring_expense_postings p JOIN expenses e ON e.id=p.expense_id
      WHERE p.schedule_id=${monthlyId} ORDER BY p.due_date`.execute(database)).rows;
    expect(postedExpenses.map(row => row.expense_date)).toEqual(['2026-01-31', '2026-02-28', '2026-03-31']);
    for (const row of postedExpenses) {
      expect(row).toMatchObject({ amount: '30.00', tax_amount: '3.00', vendor_id: vendorId, category: 'utilities', description: 'Power bill' });
    }
    // A repeat run for the same date posts nothing and keeps the next due date.
    const repeatRun = await postDue(counterInject, { location_id: location, as_of: '2026-03-31' });
    expect(repeatRun.statusCode).toBe(200);
    expect(repeatRun.json().posted_count).toBe(0);
    expect(repeatRun.json().schedules.find((row: { id: string }) => row.id === monthlyId).next_due_date).toBe('2026-04-30');
    // Posting the next month adds one row and advances to May 31.
    const aprilRun = await postDue(counterInject, { location_id: location, as_of: '2026-04-30' });
    expect(aprilRun.statusCode).toBe(200);
    expect(aprilRun.json().posted_count).toBe(1);
    expect(aprilRun.json().postings[0].due_date).toBe('2026-04-30');
    expect(aprilRun.json().schedules.find((row: { id: string }) => row.id === monthlyId).next_due_date).toBe('2026-05-31');

    // Pause stops posting; resume posts again.
    expect((await counterInject({ method: 'PATCH', url: `/api/v1/recurring-expenses/${monthlyId}`, payload: { is_active: false } })).json().is_active).toBe(false);
    const pausedRun = await postDue(counterInject, { location_id: location, as_of: '2026-12-31' });
    expect(pausedRun.statusCode).toBe(200);
    expect(pausedRun.json().posted_count).toBe(0);
    expect((await counterInject({ method: 'PATCH', url: `/api/v1/recurring-expenses/${monthlyId}`, payload: { is_active: true } })).json().is_active).toBe(true);
    const resumedRun = await postDue(counterInject, { location_id: location, as_of: '2026-05-31' });
    expect(resumedRun.statusCode).toBe(200);
    expect(resumedRun.json().posted_count).toBe(1);
    expect(resumedRun.json().postings[0].due_date).toBe('2026-05-31');
    expect(resumedRun.json().schedules.find((row: { id: string }) => row.id === monthlyId).next_due_date).toBe('2026-06-30');

    // Patch validation, vendor changes, amount change, and next due date change.
    expect((await counterInject({ method: 'PATCH', url: `/api/v1/recurring-expenses/${monthlyId}`, payload: {} })).statusCode).toBe(400);
    expect((await counterInject({ method: 'PATCH', url: '/api/v1/recurring-expenses/00000000-0000-4000-8000-000000000000', payload: { is_active: false } })).statusCode).toBe(404);
    expect((await counterInject({ method: 'PATCH', url: `/api/v1/recurring-expenses/${monthlyId}`, payload: { vendor_id: '00000000-0000-4000-8000-000000000000' } })).statusCode).toBe(404);
    const vendorCleared = await counterInject({ method: 'PATCH', url: `/api/v1/recurring-expenses/${monthlyId}`, payload: { vendor_id: null } });
    expect(vendorCleared.statusCode).toBe(200);
    expect(vendorCleared.json()).toMatchObject({ vendor_id: null, vendor_name: null });
    expect((await counterInject({ method: 'PATCH', url: `/api/v1/recurring-expenses/${monthlyId}`, payload: { vendor_id: vendorId } })).json().vendor_name).toBe('Power Co');
    const patched = await counterInject({ method: 'PATCH', url: `/api/v1/recurring-expenses/${monthlyId}`, payload: { amount: '40.00', next_due_date: '2027-01-31' } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ amount: '40.00', next_due_date: '2027-01-31' });
    const janRun = await postDue(counterInject, { location_id: location, as_of: '2027-01-31' });
    expect(janRun.statusCode).toBe(200);
    expect(janRun.json().posted_count).toBe(1);
    const janExpense = (await sql<{ amount: string }>`SELECT e.amount::text AS amount FROM recurring_expense_postings p
      JOIN expenses e ON e.id=p.expense_id WHERE p.schedule_id=${monthlyId} AND p.due_date='2027-01-31'`.execute(database)).rows[0];
    expect(janExpense?.amount).toBe('40.00');

    // Weekly and yearly schedules post their due dates and advance.
    const weekly = await counterInject({ method: 'POST', url: '/api/v1/recurring-expenses', payload: scheduleBody({ vendor_id: null, category: 'supplies', description: 'Shop towels', amount: '5.00', tax_amount: '0', frequency: 'weekly', next_due_date: '2026-12-01' }) });
    expect(weekly.statusCode).toBe(201);
    const weeklyId: string = weekly.json().id;
    const yearly = await counterInject({ method: 'POST', url: '/api/v1/recurring-expenses', payload: scheduleBody({ vendor_id: null, category: 'insurance', description: 'Annual policy', amount: '100.00', tax_amount: '0', frequency: 'yearly', next_due_date: '2024-02-29' }) });
    expect(yearly.statusCode).toBe(201);
    const yearlyId: string = yearly.json().id;
    const mixedRun = await postDue(managerInject, { location_id: location, as_of: '2026-12-15' });
    expect(mixedRun.statusCode).toBe(200);
    expect(mixedRun.json().posted_count).toBe(6);
    const postingsFor = (scheduleId: string) => mixedRun.json().postings.filter((posting: { schedule_id: string }) => posting.schedule_id === scheduleId).map((posting: { due_date: string }) => posting.due_date);
    expect(postingsFor(weeklyId)).toEqual(['2026-12-01', '2026-12-08', '2026-12-15']);
    expect(postingsFor(yearlyId)).toEqual(['2024-02-29', '2025-02-28', '2026-02-28']);
    expect(mixedRun.json().schedules.find((row: { id: string }) => row.id === weeklyId).next_due_date).toBe('2026-12-22');
    expect(mixedRun.json().schedules.find((row: { id: string }) => row.id === yearlyId).next_due_date).toBe('2027-02-28');

    // Posted rows count in the expense ledger and P&L: 190 + 15 + 300 = 505.00.
    const allExpenses = await counterInject({ method: 'GET', url: `/api/v1/expenses?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(allExpenses.statusCode).toBe(200);
    expect(allExpenses.json()).toHaveLength(12);
    const pnl = await managerInject({ method: 'GET', url: `/api/v1/reports/pnl?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(pnl.statusCode).toBe(200);
    expect(pnl.json().expenses).toBe('505.00');

    // Audit rows and immutable posting ledger.
    const createAudits = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='expense.recurring.create'`.execute(database)).rows[0]?.n;
    expect(createAudits).toBe(3);
    const updateAudits = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='expense.recurring.update'`.execute(database)).rows[0]?.n;
    expect(updateAudits).toBe(5);
    const postAudits = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='expense.recurring.post'`.execute(database)).rows[0]?.n;
    expect(postAudits).toBe(12);
    const postingId: string = firstRun.json().postings[0].id;
    await expect(sql`UPDATE recurring_expense_postings SET due_date=due_date WHERE id=${postingId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM recurring_expense_postings WHERE id=${postingId}`.execute(database)).rejects.toThrow(/immutable/);

    // Automatic posting covers every active location without a user session and marks audit rows as system jobs.
    const branchSchedule = await branchCounterInject({ method: 'POST', url: '/api/v1/recurring-expenses', payload: {
      location_id: branch, category: 'rent', description: 'Branch rent', amount: '10.00', frequency: 'monthly', next_due_date: '2026-06-30',
    } });
    expect(branchSchedule.statusCode).toBe(201);
    const automaticRun = await postAllDueRecurringExpenses(database, '2026-12-31');
    expect(automaticRun).toEqual({ as_of: '2026-12-31', posted_count: 9, location_count: 2 });
    const repeatAutomatic = await postAllDueRecurringExpenses(database, '2026-12-31');
    expect(repeatAutomatic).toEqual({ as_of: '2026-12-31', posted_count: 0, location_count: 0 });
    const branchExpenses = (await sql<{ n: number; total: string; undated: number }>`SELECT count(*)::int AS n, sum(amount)::text AS total,
        count(*) FILTER (WHERE created_by IS NULL)::int AS undated FROM expenses WHERE location_id=${branch}`.execute(database)).rows[0];
    expect(branchExpenses).toEqual({ n: 7, total: '70.00', undated: 7 });
    const branchScheduleRow = (await sql<{ next_due_date: string }>`SELECT next_due_date::text AS next_due_date FROM recurring_expenses
      WHERE location_id=${branch}`.execute(database)).rows[0];
    expect(branchScheduleRow?.next_due_date).toBe('2027-01-30');
    const weeklyRow = (await sql<{ next_due_date: string }>`SELECT next_due_date::text AS next_due_date FROM recurring_expenses WHERE id=${weeklyId}`.execute(database)).rows[0];
    expect(weeklyRow?.next_due_date).toBe('2027-01-05');
    const systemAudits = (await sql<{ n: number; automatic: number }>`SELECT count(*)::int AS n,
        count(*) FILTER (WHERE (after->>'automatic')::boolean)::int AS automatic FROM audit_logs
      WHERE action='expense.recurring.post' AND actor_type='system'`.execute(database)).rows[0];
    expect(systemAudits).toEqual({ n: 9, automatic: 9 });
    const userPostedAudits = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs
      WHERE action='expense.recurring.post' AND actor_type='user'`.execute(database)).rows[0]?.n;
    expect(userPostedAudits).toBe(12);
    const branchPnl = await inject({ method: 'GET', url: `/api/v1/reports/pnl?location_id=${branch}&from=2000-01-01&to=2100-01-01` });
    expect(branchPnl.statusCode).toBe(200);
    expect(branchPnl.json().expenses).toBe('70.00');
  }, 60_000);
});
