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

  it('reads the opening row per location, returns null when none exists, and enforces access', async () => {
    if (!app || !db) throw new Error('Balance sheet test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'balance-admin@example.test', password } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const location: string = login.json().active_location_id;
    const url = (loc: string) => `/api/v1/reports/balance-sheet-openings?location_id=${loc}`;

    // No opening row yet: the report is empty and does not invent amounts.
    const empty = await inject({ method: 'GET', url: url(location) });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ location_id: location, opening: null });
    expect(empty.json().notes.length).toBeGreaterThan(0);

    // Insert one opening row directly. The write API is a later slice.
    const orgRow = (await sql<{ organization_id: string }>`SELECT organization_id FROM locations WHERE id=${location}`.execute(database)).rows[0];
    const adminId = (await sql<{ id: string }>`SELECT id FROM users WHERE email='balance-admin@example.test'`.execute(database)).rows[0]?.id;
    await sql`INSERT INTO balance_sheet_openings (organization_id, location_id, as_of, cash_amount, owner_equity_amount, entered_by)
      VALUES (${orgRow?.organization_id}, ${location}, '2026-01-01', 125.50, -40.00, ${adminId})`.execute(database);

    const saved = await inject({ method: 'GET', url: url(location) });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      location_id: location,
      opening: { location_id: location, as_of: '2026-01-01', cash_amount: '125.50', owner_equity_amount: '-40.00', entered_by: adminId },
    });

    // The location check rejects a location that does not exist in this organization.
    const missing = await inject({ method: 'GET', url: url('00000000-0000-4000-8000-000000000000') });
    expect(missing.statusCode).toBe(404);

    // Sign-in is required.
    const anonymous = await server.inject({ method: 'GET', url: url(location) });
    expect(anonymous.statusCode).toBe(401);

    // The migration down-step removes the table.
    await migrate(db, 'down');
    const gone = await sql<{ t: string | null }>`SELECT to_regclass('balance_sheet_openings')::text AS t`.execute(database);
    expect(gone.rows[0]).toEqual({ t: null });
    await migrate(db, 'up');
  });
});
