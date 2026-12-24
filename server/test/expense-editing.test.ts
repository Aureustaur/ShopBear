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
const databaseName = `expense_editing_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'editing-test-password';

describe('expense editing', () => {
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
    await createFirstAdmin(db, 'Editing Admin', 'editing-admin@example.test', password);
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

  it('edits active expenses with RBAC and audit, and locks voided and posted rows', async () => {
    if (!app || !db) throw new Error('Expense editing test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'editing-admin@example.test', password } });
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
    for (const [name, email, role] of [['Editing Manager', 'editing-manager@example.test', 'Manager'], ['Editing Tech', 'editing-tech@example.test', 'Tech'], ['Editing Counter', 'editing-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('editing-manager@example.test');
    const techInject = await loginAs('editing-tech@example.test');
    const counterInject = await loginAs('editing-counter@example.test');
    const branchRes = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Editing Branch', code: 'EDITB' } });
    expect(branchRes.statusCode).toBe(201);
    const branch: string = branchRes.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Branch Counter', email: 'editing-branch@example.test', password, role: 'Counter', location_id: branch } })).statusCode).toBe(201);
    const branchCounterInject = await loginAs('editing-branch@example.test');
    const vendorRes = await inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'Power Co' } });
    expect(vendorRes.statusCode).toBe(201);
    const vendorId: string = vendorRes.json().id;

    // One active bill, one voided bill, and one expense posted by a recurring schedule.
    const expenseRes = await counterInject({ method: 'POST', url: '/api/v1/expenses', payload: { location_id: location, expense_date: '2026-12-10', category: 'utilities', description: 'Power bill', amount: '30.00' } });
    expect(expenseRes.statusCode).toBe(201);
    const expenseId: string = expenseRes.json().id;
    const voidedRes = await managerInject({ method: 'POST', url: '/api/v1/expenses', payload: { location_id: location, expense_date: '2026-12-11', category: 'rent', description: 'Rent test', amount: '500.00' } });
    expect(voidedRes.statusCode).toBe(201);
    const voidedId: string = voidedRes.json().id;
    expect((await managerInject({ method: 'POST', url: `/api/v1/expenses/${voidedId}/void`, payload: { reason: 'Entered twice' } })).statusCode).toBe(201);
    const scheduleRes = await counterInject({ method: 'POST', url: '/api/v1/recurring-expenses', payload: {
      location_id: location, category: 'rent', description: 'Recurring rent', amount: '10.00', frequency: 'monthly', next_due_date: '2026-12-12',
    } });
    expect(scheduleRes.statusCode).toBe(201);
    const postedRes = await counterInject({ method: 'POST', url: '/api/v1/recurring-expenses/post-due', payload: { location_id: location, as_of: '2026-12-12' } });
    expect(postedRes.statusCode).toBe(200);
    const postedExpenseId: string = postedRes.json().postings[0].expense_id;

    // RBAC and validation.
    expect((await server.inject({ method: 'PATCH', url: `/api/v1/expenses/${expenseId}`, headers: { origin: 'http://localhost:80' }, payload: { description: 'No auth' } })).statusCode).toBe(401);
    expect((await techInject({ method: 'PATCH', url: `/api/v1/expenses/${expenseId}`, payload: { description: 'Tech edit' } })).statusCode).toBe(403);
    expect((await branchCounterInject({ method: 'PATCH', url: `/api/v1/expenses/${expenseId}`, payload: { description: 'Branch edit' } })).statusCode).toBe(403);
    expect((await counterInject({ method: 'PATCH', url: '/api/v1/expenses/00000000-0000-4000-8000-000000000000', payload: { description: 'Missing' } })).statusCode).toBe(404);
    expect((await counterInject({ method: 'PATCH', url: `/api/v1/expenses/${expenseId}`, payload: {} })).statusCode).toBe(400);
    expect((await counterInject({ method: 'PATCH', url: `/api/v1/expenses/${expenseId}`, payload: { amount: '0' } })).statusCode).toBe(400);
    expect((await counterInject({ method: 'PATCH', url: `/api/v1/expenses/${expenseId}`, payload: { location_id: branch } })).statusCode).toBe(400);
    expect((await counterInject({ method: 'PATCH', url: `/api/v1/expenses/${expenseId}`, payload: { vendor_id: '00000000-0000-4000-8000-000000000000' } })).statusCode).toBe(404);

    // Edit all fields, then clear the vendor.
    const edited = await counterInject({ method: 'PATCH', url: `/api/v1/expenses/${expenseId}`, payload: {
      expense_date: '2026-12-09', vendor_id: vendorId, category: 'supplies', description: 'Power bill corrected', amount: '45.50', tax_amount: '4.50',
    } });
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({
      id: expenseId, expense_date: '2026-12-09', vendor_id: vendorId, vendor_name: 'Power Co', category: 'supplies',
      description: 'Power bill corrected', amount: '45.50', tax_amount: '4.50', voided: false, receipt_count: 0,
    });
    const cleared = await counterInject({ method: 'PATCH', url: `/api/v1/expenses/${expenseId}`, payload: { vendor_id: null } });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({ vendor_id: null, vendor_name: null, description: 'Power bill corrected' });
    const audit = (await sql<{ before_desc: string; after_amount: string; before_vendor: string | null }>`SELECT
        after->'before'->>'description' AS before_desc, after->'after'->>'amount' AS after_amount, after->'before'->>'vendor_id' AS before_vendor
      FROM audit_logs WHERE action='expense.update' AND after->'before'->>'description'='Power bill'`.execute(database)).rows[0];
    expect(audit).toEqual({ before_desc: 'Power bill', after_amount: '45.50', before_vendor: null });
    const auditCount = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='expense.update'`.execute(database)).rows[0]?.n;
    expect(auditCount).toBe(2);
    const pnl = await inject({ method: 'GET', url: `/api/v1/reports/pnl?location_id=${location}&from=2026-12-01&to=2026-12-31` });
    expect(pnl.statusCode).toBe(200);
    expect(pnl.json().expenses).toBe('55.50');

    // Voided and recurring-posted rows cannot be edited through the API or with direct SQL.
    expect((await managerInject({ method: 'PATCH', url: `/api/v1/expenses/${voidedId}`, payload: { description: 'Change voided' } })).statusCode).toBe(409);
    expect((await managerInject({ method: 'PATCH', url: `/api/v1/expenses/${postedExpenseId}`, payload: { description: 'Change posted' } })).statusCode).toBe(409);
    await expect(sql`UPDATE expense_voids SET reason='changed'`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM expenses WHERE id=${expenseId}`.execute(database)).rejects.toThrow(/cannot be deleted/);
    await expect(sql`UPDATE expenses SET location_id=${branch} WHERE id=${expenseId}`.execute(database)).rejects.toThrow(/identity fields cannot change/);
    await expect(sql`UPDATE expenses SET amount=99 WHERE id=${voidedId}`.execute(database)).rejects.toThrow(/Voided expenses cannot be changed/);
    await expect(sql`UPDATE expenses SET amount=99 WHERE id=${postedExpenseId}`.execute(database)).rejects.toThrow(/Recurring expense postings cannot be changed/);
    await sql`UPDATE expenses SET description='Direct edit' WHERE id=${expenseId}`.execute(database);
    const direct = (await sql<{ description: string }>`SELECT description FROM expenses WHERE id=${expenseId}`.execute(database)).rows[0];
    expect(direct?.description).toBe('Direct edit');

    const openapi = await inject({ method: 'GET', url: '/api/v1/openapi.json' });
    expect(openapi.statusCode).toBe(200);
    expect(openapi.json().paths).toHaveProperty('/api/v1/expenses/{id}');
  }, 60_000);
});
