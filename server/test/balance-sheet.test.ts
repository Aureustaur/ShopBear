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
const databaseName = `balance_sheet_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'balance-sheet-test-password';

describe('balance sheet opening amounts', () => {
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
    await createFirstAdmin(db, 'Balance Admin', 'balance-admin@example.test', password);
    app = await buildApp(db);
  });
  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          for (let i = 0; i < 40; i++) await migrate(db, 'down');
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

  it('reads and saves the opening row per location and enforces access', async () => {
    if (!app || !db) throw new Error('Balance sheet test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'balance-admin@example.test', password } });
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
    const url = (loc: string) => `/api/v1/reports/balance-sheet-openings?location_id=${loc}`;
    for (const [name, email, role] of [['Opening Manager', 'opening-manager@example.test', 'Manager'], ['Opening Counter', 'opening-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('opening-manager@example.test');
    const counterInject = await loginAs('opening-counter@example.test');
    const managerId = (await sql<{ id: string }>`SELECT id FROM users WHERE email='opening-manager@example.test'`.execute(database)).rows[0]?.id;

    // No opening row yet: the report is empty and does not invent amounts.
    const empty = await inject({ method: 'GET', url: url(location) });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ location_id: location, opening: null });
    expect(empty.json().notes.length).toBeGreaterThan(0);

    // Only managers (and SuperAdmins) can save the opening amounts.
    const payload = { as_of: '2026-01-01', cash_amount: '125.50', owner_equity_amount: '-40.00' };
    expect((await counterInject({ method: 'PUT', url: url(location), payload })).statusCode).toBe(403);
    expect((await managerInject({ method: 'PUT', url: url(location), payload })).statusCode).toBe(200);

    const saved = await inject({ method: 'GET', url: url(location) });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      location_id: location,
      opening: { location_id: location, as_of: '2026-01-01', cash_amount: '125.50', owner_equity_amount: '-40.00', entered_by: managerId },
    });

    // A manager can change the saved row; the location keeps one row and records the new values.
    const changed = await managerInject({ method: 'PUT', url: url(location), payload: { as_of: '2026-02-01', cash_amount: '200.00', owner_equity_amount: '15.75' } });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().opening).toMatchObject({ as_of: '2026-02-01', cash_amount: '200.00', owner_equity_amount: '15.75', entered_by: managerId });
    const reread = await inject({ method: 'GET', url: url(location) });
    expect(reread.json().opening).toMatchObject({ as_of: '2026-02-01', cash_amount: '200.00', owner_equity_amount: '15.75' });
    const rows = await sql<{ n: string }>`SELECT count(*)::text AS n FROM balance_sheet_openings WHERE location_id=${location}`.execute(database);
    expect(rows.rows[0]).toEqual({ n: '1' });
    const audit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='balance_sheet_opening' AND location_id=${location} ORDER BY created_at`.execute(database);
    expect(audit.rows.map(row => row.action)).toEqual(['balance_sheet_opening.create', 'balance_sheet_opening.update']);

    // Bad amounts and dates are rejected before anything is stored.
    expect((await managerInject({ method: 'PUT', url: url(location), payload: { ...payload, cash_amount: '-1.00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'PUT', url: url(location), payload: { ...payload, owner_equity_amount: '1.234' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'PUT', url: url(location), payload: { ...payload, as_of: '2026-02-30' } })).statusCode).toBe(400);

    // The location check rejects a location that does not exist in this organization.
    const missing = await inject({ method: 'GET', url: url('00000000-0000-4000-8000-000000000000') });
    expect(missing.statusCode).toBe(404);
    expect((await inject({ method: 'PUT', url: url('00000000-0000-4000-8000-000000000000'), payload })).statusCode).toBe(404);

    // Sign-in is required.
    const anonymous = await server.inject({ method: 'GET', url: url(location) });
    expect(anonymous.statusCode).toBe(401);
    const anonymousWrite = await server.inject({ method: 'PUT', url: url(location), headers: { origin: 'http://localhost:80' }, payload });
    expect(anonymousWrite.statusCode).toBe(401);

    // The migration down-steps remove the permission and then the table.
    await migrate(db, 'down');
    const permissionGone = await sql<{ n: string }>`SELECT count(*)::text AS n FROM permissions WHERE code='reports.manage'`.execute(database);
    expect(permissionGone.rows[0]).toEqual({ n: '0' });
    await migrate(db, 'down');
    const gone = await sql<{ t: string | null }>`SELECT to_regclass('balance_sheet_openings')::text AS t`.execute(database);
    expect(gone.rows[0]).toEqual({ t: null });
    await migrate(db, 'up');
    await migrate(db, 'up');
  });
});
