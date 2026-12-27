import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InjectOptions } from 'light-my-request';
import pg from 'pg';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/database.js';
import { createMigrator, migrate } from '../src/migrations.js';
import { seed } from '../src/seed.js';
import { createFirstAdmin } from '../src/first-admin.js';

// All schema changes and fixtures use a new database on the dedicated test server.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `expense_history_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
const password = 'expense-history-test-password';
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let baselineActive = '';
let baselineVoided = '';

describe('expense history integration', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: testUrl });
    try { await admin.connect(); await admin.query(`CREATE DATABASE "${databaseName}"`); created = true; }
    finally { await admin.end(); }
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    db = createDatabase(isolatedUrl.toString());
    await migrate(db, 'up');
    await seed(db);
    await createFirstAdmin(db, 'History Admin', 'history-admin@example.test', password);

    // Simulate records that existed before the history migration, including a void.
    const rollback = await createMigrator(db).migrateTo('0031_payroll_runs');
    if (rollback.error) throw rollback.error;
    const location = (await sql<{ id: string; organization_id: string }>`SELECT id, organization_id FROM locations LIMIT 1`.execute(db)).rows[0];
    if (!location) throw new Error('Missing seeded location');
    const active = (await sql<{ id: string }>`INSERT INTO expenses
      (organization_id, location_id, expense_date, category, description, amount, tax_amount)
      VALUES (${location.organization_id}, ${location.id}, '2025-01-01', 'rent', 'Existing active', 10, 1) RETURNING id`.execute(db)).rows[0];
    const voided = (await sql<{ id: string }>`INSERT INTO expenses
      (organization_id, location_id, expense_date, category, description, amount, tax_amount)
      VALUES (${location.organization_id}, ${location.id}, '2025-01-02', 'fees', 'Existing voided', 20, 2) RETURNING id`.execute(db)).rows[0];
    if (!active || !voided) throw new Error('Missing baseline fixtures');
    baselineActive = active.id;
    baselineVoided = voided.id;
    await sql`INSERT INTO expense_voids (organization_id, location_id, expense_id, reason)
      VALUES (${location.organization_id}, ${location.id}, ${baselineVoided}, 'Before migration')`.execute(db);
    await migrate(db, 'up');
    app = await buildApp(db);
  });

  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) await db.destroy();
    } finally {
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('records baselines and immutable expense snapshots with scoped access', async () => {
    if (!app || !db) throw new Error('Expense history setup failed');
    const server = app;
    const database = db;
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const cookie = String(response.headers['set-cookie']).split(';')[0];
      return { response, inject: (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } }) };
    };
    const admin = await loginAs('history-admin@example.test');
    const location: string = admin.response.json().active_location_id;
    const branchResponse = await admin.inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'History branch', code: 'HIST' } });
    expect(branchResponse.statusCode).toBe(201);
    const branch: string = branchResponse.json().id;
    for (const [email, role, home] of [['history-manager@example.test', 'Manager', location], ['history-counter@example.test', 'Counter', location],
      ['history-tech@example.test', 'Tech', location], ['history-branch@example.test', 'Counter', branch]] as const) {
      expect((await admin.inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: email, email, password, role, location_id: home } })).statusCode).toBe(201);
    }
    const manager = (await loginAs('history-manager@example.test')).inject;
    const counter = (await loginAs('history-counter@example.test')).inject;
    const tech = (await loginAs('history-tech@example.test')).inject;
    const branchCounter = (await loginAs('history-branch@example.test')).inject;
    const historyUrl = (id: string) => `/api/v1/expenses/${id}/history`;

    const activeHistory = await admin.inject({ method: 'GET', url: historyUrl(baselineActive) });
    expect(activeHistory.statusCode).toBe(200);
    expect(activeHistory.json()).toEqual([expect.objectContaining({ event_type: 'baseline', expense_date: '2025-01-01', category: 'rent', amount: '10.00', tax_amount: '1.00', void_reason: null })]);
    const voidHistory = await admin.inject({ method: 'GET', url: historyUrl(baselineVoided) });
    expect(voidHistory.statusCode).toBe(200);
    expect(voidHistory.json()).toEqual([expect.objectContaining({ event_type: 'baseline', description: 'Existing voided', amount: '20.00', void_reason: 'Before migration' })]);

    const vendor = await admin.inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'History vendor' } });
    expect(vendor.statusCode).toBe(201);
    const vendorId: string = vendor.json().id;
    const expense = await counter({ method: 'POST', url: '/api/v1/expenses', payload: {
      location_id: location, expense_date: '2026-01-15', vendor_id: vendorId, category: 'utilities', description: 'Original expense', amount: '12.50', tax_amount: '1.00',
    } });
    expect(expense.statusCode).toBe(201);
    const id: string = expense.json().id;
    expect((await counter({ method: 'PATCH', url: `/api/v1/expenses/${id}`, payload: { amount: '13.75', description: 'First edit' } })).statusCode).toBe(200);
    expect((await manager({ method: 'PATCH', url: `/api/v1/expenses/${id}`, payload: { expense_date: '2026-02-01', vendor_id: null, category: 'fees', tax_amount: '2.00' } })).statusCode).toBe(200);
    expect((await counter({ method: 'POST', url: `/api/v1/expenses/${id}/void`, payload: { reason: 'Denied' } })).statusCode).toBe(403);
    expect((await manager({ method: 'POST', url: `/api/v1/expenses/${id}/void`, payload: { reason: 'Duplicate' } })).statusCode).toBe(201);
    expect((await manager({ method: 'PATCH', url: `/api/v1/expenses/${id}`, payload: { amount: '50.00' } })).statusCode).toBe(409);
    expect((await manager({ method: 'POST', url: `/api/v1/expenses/${id}/void`, payload: { reason: 'Again' } })).statusCode).toBe(409);

    const response = await counter({ method: 'GET', url: historyUrl(id) });
    expect(response.statusCode).toBe(200);
    const rows = response.json() as Array<{ id: string; sequence: string; recorded_at: string }>;
    expect(rows).toHaveLength(4);
    expect(rows).toEqual([
      expect.objectContaining({ event_type: 'created', expense_date: '2026-01-15', vendor_id: vendorId, category: 'utilities', description: 'Original expense', amount: '12.50', tax_amount: '1.00', void_reason: null }),
      expect.objectContaining({ event_type: 'updated', expense_date: '2026-01-15', vendor_id: vendorId, description: 'First edit', amount: '13.75', tax_amount: '1.00', void_reason: null }),
      expect.objectContaining({ event_type: 'updated', expense_date: '2026-02-01', vendor_id: null, category: 'fees', description: 'First edit', amount: '13.75', tax_amount: '2.00', void_reason: null }),
      expect.objectContaining({ event_type: 'voided', expense_date: '2026-02-01', vendor_id: null, category: 'fees', amount: '13.75', tax_amount: '2.00', void_reason: 'Duplicate' }),
    ]);
    for (const [index, row] of rows.entries()) {
      expect(row.sequence).toMatch(/^\d+$/);
      expect(Number.isNaN(Date.parse(row.recorded_at))).toBe(false);
      if (index > 0) expect(BigInt(row.sequence) > BigInt(rows[index - 1]!.sequence)).toBe(true);
    }
    expect((await server.inject({ method: 'GET', url: historyUrl(id) })).statusCode).toBe(401);
    expect((await tech({ method: 'GET', url: historyUrl(id) })).statusCode).toBe(403);
    expect((await branchCounter({ method: 'GET', url: historyUrl(id) })).statusCode).toBe(403);
    expect((await manager({ method: 'GET', url: historyUrl('00000000-0000-4000-8000-000000000000') })).statusCode).toBe(404);
    expect((await manager({ method: 'GET', url: historyUrl('not-a-uuid') })).statusCode).toBe(400);
    await expect(sql`UPDATE expense_history SET description='changed' WHERE id=${rows[0]!.id}`.execute(database)).rejects.toThrow(/immutable/i);
    await expect(sql`DELETE FROM expense_history WHERE id=${rows[0]!.id}`.execute(database)).rejects.toThrow(/immutable/i);

    const schedule = await counter({ method: 'POST', url: '/api/v1/recurring-expenses', payload: {
      location_id: location, category: 'rent', description: 'Recurring rent', amount: '30.00', frequency: 'monthly', next_due_date: '2026-01-01',
    } });
    expect(schedule.statusCode).toBe(201);
    const posted = await counter({ method: 'POST', url: '/api/v1/recurring-expenses/post-due', payload: { location_id: location, as_of: '2026-01-01' } });
    expect(posted.statusCode).toBe(200);
    expect(posted.json().posted_count).toBe(1);
    const recurringId: string = posted.json().postings[0].expense_id;
    const recurringHistory = await manager({ method: 'GET', url: historyUrl(recurringId) });
    expect(recurringHistory.statusCode).toBe(200);
    expect(recurringHistory.json()).toEqual([expect.objectContaining({ event_type: 'created', expense_date: '2026-01-01', category: 'rent', amount: '30.00', void_reason: null })]);
    expect((await manager({ method: 'PATCH', url: `/api/v1/expenses/${recurringId}`, payload: { amount: '35.00' } })).statusCode).toBe(409);

    // A transaction failure rolls back both the expense write and the trigger snapshot.
    const before = await admin.inject({ method: 'GET', url: historyUrl(baselineActive) });
    await expect(database.transaction().execute(async trx => {
      await sql`UPDATE expenses SET amount=55 WHERE id=${baselineActive}`.execute(trx);
      throw new Error('Force transaction rollback');
    })).rejects.toThrow('Force transaction rollback');
    const after = await admin.inject({ method: 'GET', url: historyUrl(baselineActive) });
    expect(after.json()).toEqual(before.json());
    const activeAmount = (await sql<{ amount: string }>`SELECT amount::text AS amount FROM expenses WHERE id=${baselineActive}`.execute(database)).rows[0];
    expect(activeAmount?.amount).toBe('10.00');
  });
});
