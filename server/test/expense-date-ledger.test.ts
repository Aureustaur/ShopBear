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

// A new database on the dedicated test server keeps this file independent of other workers.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `expense_date_ledger_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
const password = 'expense-date-ledger-password';
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

describe('expense date edits in the automatic ledger', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: testUrl });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
    } finally { await admin.end(); }
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    process.env.COMMERCE_WEBHOOK_SECRET = 'test-only-webhook-secret';
    db = createDatabase(isolatedUrl.toString());
    await migrate(db, 'up');
    await seed(db);
    await createFirstAdmin(db, 'Expense Date Admin', 'expense-date-admin@example.test', password);
    app = await buildApp(db);
  });

  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) await db.destroy();
    } finally {
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try {
          await admin.connect();
          await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${databaseName}' AND pid<>pg_backend_pid()`);
          await admin.query(`DROP DATABASE "${databaseName}"`);
        } finally { await admin.end(); }
      }
    }
  });

  it('reverses the old date and posts the new date without changing saved entries', async () => {
    if (!app || !db) throw new Error('Expense date ledger test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: {
      email: 'expense-date-admin@example.test', password,
    } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const location: string = login.json().active_location_id;
    const postingsUrl = '/api/v1/reports/ledger/postings';
    const trialUrl = (asOf: string) => `/api/v1/reports/ledger-trial-balance?location_id=${location}&as_of=${asOf}`;
    const balance = (trial: { accounts: { code: string; balance: string }[] }, code: string) =>
      trial.accounts.find(account => account.code === code)?.balance;

    const expenseRes = await inject({ method: 'POST', url: '/api/v1/expenses', payload: {
      location_id: location, expense_date: '2026-02-10', category: 'supplies', description: 'Moved supplies', amount: '40.00',
    } });
    expect(expenseRes.statusCode).toBe(201);
    const expenseId: string = expenseRes.json().id;

    const firstRun = await inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: '2026-02-28' } });
    expect(firstRun.statusCode).toBe(200);
    expect(firstRun.json().entries).toContainEqual(expect.objectContaining({
      source_type: 'expense', source_id: expenseId, entry_date: '2026-02-10',
    }));
    const beforeEdit = await inject({ method: 'GET', url: trialUrl('2026-02-28') });
    expect(balance(beforeEdit.json(), 'expenses')).toBe('40.00');
    expect(balance(beforeEdit.json(), 'cash')).toBe('-40.00');

    // Change only the date through the normal edit route.
    const edited = await inject({ method: 'PATCH', url: `/api/v1/expenses/${expenseId}`, payload: { expense_date: '2026-03-15' } });
    expect(edited.statusCode).toBe(200);
    const editRow = (await sql<{ id: string; recorded_date: string }>`SELECT id, recorded_at::date::text AS recorded_date FROM expense_history
      WHERE expense_id=${expenseId} AND event_type='updated' ORDER BY sequence DESC LIMIT 1`.execute(database)).rows[0];
    if (!editRow) throw new Error('Expense edit history missing');
    const editHistoryId = editRow.id;
    const secondThrough = editRow.recorded_date > '2026-03-31' ? editRow.recorded_date : '2026-03-31';

    const secondRun = await inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: secondThrough } });
    expect(secondRun.statusCode).toBe(200);
    const dateEntries = await sql<{ id: string; entry_date: string; source_type: string; source_id: string; note: string }>`
      SELECT id, entry_date::text AS entry_date, source_type, source_id, note FROM journal_entries
      WHERE organization_id=(SELECT organization_id FROM locations WHERE id=${location}) AND location_id=${location}
        AND source_type IN ('expense_date_edit_reversal','expense_date_edit') AND source_id=${editHistoryId}
      ORDER BY source_type`.execute(database);
    expect(dateEntries.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_type: 'expense_date_edit_reversal', source_id: editHistoryId, entry_date: '2026-02-10' }),
      expect.objectContaining({ source_type: 'expense_date_edit', source_id: editHistoryId, entry_date: '2026-03-15' }),
    ]));
    expect(dateEntries.rows).toHaveLength(2);
    const reversalLines = (await sql<{ account_code: string; debit: string; credit: string }>`SELECT l.account_code, l.debit::text AS debit, l.credit::text AS credit
      FROM journal_entries e JOIN journal_lines l ON l.entry_id=e.id AND l.location_id=e.location_id
      WHERE e.location_id=${location} AND e.source_type='expense_date_edit_reversal' AND e.source_id=${editHistoryId}`.execute(database)).rows;
    expect(reversalLines).toEqual(expect.arrayContaining([
      { account_code: 'cash', debit: '40.00', credit: '0.00' },
      { account_code: 'expenses', debit: '0.00', credit: '40.00' },
    ]));
    const movedLines = (await sql<{ account_code: string; debit: string; credit: string }>`SELECT l.account_code, l.debit::text AS debit, l.credit::text AS credit
      FROM journal_entries e JOIN journal_lines l ON l.entry_id=e.id AND l.location_id=e.location_id
      WHERE e.location_id=${location} AND e.source_type='expense_date_edit' AND e.source_id=${editHistoryId}`.execute(database)).rows;
    expect(movedLines).toEqual(expect.arrayContaining([
      { account_code: 'expenses', debit: '40.00', credit: '0.00' },
      { account_code: 'cash', debit: '0.00', credit: '40.00' },
    ]));

    // The old date now has no expense; the new date carries it. Saved original entries stay unchanged.
    const oldDateTrial = await inject({ method: 'GET', url: trialUrl('2026-02-28') });
    expect(balance(oldDateTrial.json(), 'expenses')).toBe('0.00');
    expect(balance(oldDateTrial.json(), 'cash')).toBe('0.00');
    const newDateTrial = await inject({ method: 'GET', url: trialUrl('2026-03-31') });
    expect(newDateTrial.json()).toMatchObject({ balanced: true });
    expect(balance(newDateTrial.json(), 'expenses')).toBe('40.00');
    expect(balance(newDateTrial.json(), 'cash')).toBe('-40.00');
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM journal_entries
      WHERE location_id=${location} AND source_type='expense' AND source_id=${expenseId}`.execute(database)).rows[0]?.n).toBe(1);

    // Re-running does not post the date edit again.
    const rerun = await inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: secondThrough } });
    expect(rerun.statusCode).toBe(200);
    expect(rerun.json().posted_count).toBe(0);
    expect(rerun.json().skipped_existing).toBeGreaterThanOrEqual(1);

    // If either affected date is closed, both date-edit entries are skipped together.
    const lockedExpense = await inject({ method: 'POST', url: '/api/v1/expenses', payload: {
      location_id: location, expense_date: '2026-04-01', category: 'rent', description: 'Locked date move', amount: '20.00',
    } });
    expect(lockedExpense.statusCode).toBe(201);
    const lockedId: string = lockedExpense.json().id;
    expect((await inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: secondThrough } })).statusCode).toBe(200);
    expect((await inject({ method: 'PATCH', url: `/api/v1/expenses/${lockedId}`, payload: { expense_date: '2026-04-20' } })).statusCode).toBe(200);
    const lockedEditDate = (await sql<{ recorded_date: string }>`SELECT recorded_at::date::text AS recorded_date FROM expense_history
      WHERE expense_id=${lockedId} AND event_type='updated' ORDER BY sequence DESC LIMIT 1`.execute(database)).rows[0]?.recorded_date;
    if (!lockedEditDate) throw new Error('Locked expense edit history missing');
    expect((await inject({ method: 'POST', url: '/api/v1/reports/manual-period-closes', payload: {
      location_id: location, closed_through: '2026-04-15', note: 'Close before date edit postings',
    } })).statusCode).toBe(201);
    const lockedThrough = lockedEditDate > '2026-04-30' ? lockedEditDate : '2026-04-30';
    const lockedRun = await inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: lockedThrough } });
    expect(lockedRun.statusCode).toBe(200);
    expect(lockedRun.json().skipped_locked).toBeGreaterThanOrEqual(2);
    const lockedRows = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM journal_entries
      WHERE location_id=${location} AND source_type IN ('expense_date_edit_reversal','expense_date_edit')
        AND source_id IN (SELECT id::text FROM expense_history WHERE expense_id=${lockedId} AND event_type='updated')`.execute(database)).rows[0]?.n;
    expect(lockedRows).toBe(0);
  });
});
