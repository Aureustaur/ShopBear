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

// Each test file uses its own database on the dedicated test server.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `manual_period_close_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
const password = 'manual-period-close-test-password';
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

describe('manual accounting period close', () => {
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
    await createFirstAdmin(db, 'Period Admin', 'period-admin@example.test', password);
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

  it('locks manual entries through a closed date, keeps reports separate, and supports reopen', async () => {
    if (!app || !db) throw new Error('Manual period close test setup failed');
    const server = app;
    const database = db;
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const cookie = String(response.headers['set-cookie']).split(';')[0];
      return { response, inject: (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } }) };
    };
    const admin = await loginAs('period-admin@example.test');
    const location: string = admin.response.json().active_location_id;
    const branchResponse = await admin.inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Period branch', code: 'PER' } });
    expect(branchResponse.statusCode).toBe(201);
    const branch: string = branchResponse.json().id;
    for (const [email, role, home] of [
      ['period-manager@example.test', 'Manager', location],
      ['period-counter@example.test', 'Counter', location],
      ['period-branch@example.test', 'Manager', branch],
    ] as const) {
      expect((await admin.inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: email, email, password, role, location_id: home } })).statusCode).toBe(201);
    }
    const manager = await loginAs('period-manager@example.test');
    const counter = await loginAs('period-counter@example.test');
    const branchManager = await loginAs('period-branch@example.test');
    const managerId = (await sql<{ id: string }>`SELECT id FROM users WHERE email='period-manager@example.test'`.execute(database)).rows[0]?.id;
    const orgId = (await sql<{ organization_id: string }>`SELECT organization_id FROM locations WHERE id=${location}`.execute(database)).rows[0]?.organization_id;
    if (!managerId || !orgId) throw new Error('Missing test user or organization');
    const periodUrl = `/api/v1/reports/manual-period-closes?location_id=${location}`;
    const closeUrl = '/api/v1/reports/manual-period-closes';
    const reopenUrl = '/api/v1/reports/manual-period-closes/reopen';
    const entriesUrl = `/api/v1/reports/manual-entries?location_id=${location}`;
    const accountsUrl = (asOf: string, loc = location) => `/api/v1/reports/manual-accounts?location_id=${loc}&as_of=${asOf}`;
    const sheetUrl = `/api/v1/reports/balance-sheet?location_id=${location}&as_of=2026-12-31`;
    const pnlUrl = `/api/v1/reports/accrual-pnl?location_id=${location}&from=2026-01-01&to=2026-12-31`;
    const entry = (entryDate: string, loc = location) => ({
      location_id: loc, entry_date: entryDate, note: `Entry ${entryDate}`,
      lines: [{ account_code: 'cash', debit: '100.00' }, { account_code: 'owner_equity', credit: '100.00' }],
    });
    const baselineSheet = await manager.inject({ method: 'GET', url: sheetUrl });
    const baselinePnl = await manager.inject({ method: 'GET', url: pnlUrl });
    expect(baselineSheet.statusCode).toBe(200);
    expect(baselinePnl.statusCode).toBe(200);

    const initial = await manager.inject({ method: 'POST', url: '/api/v1/reports/manual-entries', payload: entry('2026-03-10') });
    expect(initial.statusCode).toBe(201);
    const initialId: string = initial.json().id;

    expect((await server.inject({ method: 'GET', url: periodUrl })).statusCode).toBe(401);
    expect((await counter.inject({ method: 'GET', url: periodUrl })).statusCode).toBe(403);
    expect((await branchManager.inject({ method: 'GET', url: periodUrl })).statusCode).toBe(403);
    const empty = await manager.inject({ method: 'GET', url: periodUrl });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ location_id: location, closed_through: null, events: [], notes: expect.any(Array) });

    const closePayload = { location_id: location, closed_through: '2026-04-30', note: 'April closed' };
    expect((await counter.inject({ method: 'POST', url: closeUrl, payload: closePayload })).statusCode).toBe(403);
    expect((await branchManager.inject({ method: 'POST', url: closeUrl, payload: closePayload })).statusCode).toBe(403);
    for (const bad of [
      { ...closePayload, closed_through: '2026-02-30' },
      { ...closePayload, closed_through: '0000-01-01' },
      { ...closePayload, location_id: 'missing' },
    ]) expect((await manager.inject({ method: 'POST', url: closeUrl, payload: bad })).statusCode).toBe(400);
    expect((await manager.inject({ method: 'POST', url: reopenUrl, payload: { location_id: location, reason: 'Not closed yet' } })).statusCode).toBe(409);

    const closed = await manager.inject({ method: 'POST', url: closeUrl, payload: closePayload });
    expect(closed.statusCode).toBe(201);
    expect(closed.json()).toMatchObject({
      location_id: location, event_type: 'close', closed_through: '2026-04-30', note: 'April closed',
      reason: null, entered_by: managerId, entered_at: expect.any(String),
    });
    const closeId: string = closed.json().id;
    const listed = await manager.inject({ method: 'GET', url: periodUrl });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toMatchObject({
      location_id: location, closed_through: '2026-04-30',
      events: [expect.objectContaining({ id: closeId, event_type: 'close', closed_through: '2026-04-30' })],
    });
    expect((await manager.inject({ method: 'POST', url: closeUrl, payload: closePayload })).statusCode).toBe(409);
    expect((await manager.inject({ method: 'POST', url: closeUrl, payload: { ...closePayload, closed_through: '2026-04-29' } })).statusCode).toBe(409);

    // Period records are append-only.
    await expect(sql`UPDATE manual_period_events SET note='Changed' WHERE id=${closeId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM manual_period_events WHERE id=${closeId}`.execute(database)).rejects.toThrow(/immutable/);

    // The database guard blocks direct inserts too.
    await expect(database.transaction().execute(async trx => {
      const row = (await sql<{ id: string }>`INSERT INTO journal_entries(organization_id, location_id, entry_date)
        VALUES (${orgId}, ${location}, '2026-04-30') RETURNING id`.execute(trx)).rows[0];
      if (!row) throw new Error('Missing entry');
      await sql`INSERT INTO journal_lines(organization_id, location_id, entry_id, account_code, debit, credit)
        VALUES (${orgId}, ${location}, ${row.id}, 'cash', 1, 0), (${orgId}, ${location}, ${row.id}, 'income', 0, 1)`.execute(trx);
    })).rejects.toThrow(/locked/);

    for (const date of ['2026-04-30', '2026-04-29', '2026-03-01']) {
      expect((await manager.inject({ method: 'POST', url: '/api/v1/reports/manual-entries', payload: entry(date) })).statusCode).toBe(409);
    }
    const may = await manager.inject({ method: 'POST', url: '/api/v1/reports/manual-entries', payload: entry('2026-05-01') });
    expect(may.statusCode).toBe(201);
    const reverseUrl = `/api/v1/reports/manual-entries/${initialId}/reverse`;
    expect((await manager.inject({ method: 'POST', url: reverseUrl, payload: { reversal_date: '2026-04-30', reason: 'Correction' } })).statusCode).toBe(409);
    const reversed = await manager.inject({ method: 'POST', url: reverseUrl, payload: { reversal_date: '2026-05-02', reason: 'Correction' } });
    expect(reversed.statusCode).toBe(201);
    expect((await admin.inject({ method: 'POST', url: '/api/v1/reports/manual-entries', payload: entry('2026-04-30', branch) })).statusCode).toBe(201);

    const aprilAccounts = await manager.inject({ method: 'GET', url: accountsUrl('2026-04-30') });
    expect(aprilAccounts.statusCode).toBe(200);
    expect(aprilAccounts.json().accounts.find((account: { code: string }) => account.code === 'cash')).toMatchObject({ balance: '100.00' });
    expect((await manager.inject({ method: 'GET', url: sheetUrl })).json()).toEqual(baselineSheet.json());
    expect((await manager.inject({ method: 'GET', url: pnlUrl })).json()).toEqual(baselinePnl.json());

    const reopenPayload = { location_id: location, reason: 'Late correction' };
    expect((await counter.inject({ method: 'POST', url: reopenUrl, payload: reopenPayload })).statusCode).toBe(403);
    expect((await branchManager.inject({ method: 'POST', url: reopenUrl, payload: reopenPayload })).statusCode).toBe(403);
    expect((await manager.inject({ method: 'POST', url: reopenUrl, payload: { ...reopenPayload, reason: ' ' } })).statusCode).toBe(400);
    const reopened = await manager.inject({ method: 'POST', url: reopenUrl, payload: reopenPayload });
    expect(reopened.statusCode).toBe(201);
    expect(reopened.json()).toMatchObject({
      location_id: location, event_type: 'reopen', closed_through: null, note: null,
      reason: 'Late correction', entered_by: managerId, entered_at: expect.any(String),
    });
    expect((await manager.inject({ method: 'GET', url: periodUrl })).json()).toMatchObject({ closed_through: null, events: expect.any(Array) });
    expect((await manager.inject({ method: 'POST', url: reopenUrl, payload: reopenPayload })).statusCode).toBe(409);
    expect((await manager.inject({ method: 'POST', url: '/api/v1/reports/manual-entries', payload: entry('2026-04-30') })).statusCode).toBe(201);

    const secondClose = await manager.inject({ method: 'POST', url: closeUrl, payload: { location_id: location, closed_through: '2026-06-30' } });
    expect(secondClose.statusCode).toBe(201);
    expect(secondClose.json()).toMatchObject({ event_type: 'close', closed_through: '2026-06-30', note: null });
    const advanced = await manager.inject({ method: 'POST', url: closeUrl, payload: { location_id: location, closed_through: '2026-07-31' } });
    expect(advanced.statusCode).toBe(201);
    expect(advanced.json()).toMatchObject({ event_type: 'close', closed_through: '2026-07-31' });
    expect((await manager.inject({ method: 'POST', url: closeUrl, payload: { location_id: location, closed_through: '2026-07-01' } })).statusCode).toBe(409);
    expect((await manager.inject({ method: 'POST', url: '/api/v1/reports/manual-entries', payload: entry('2026-07-31') })).statusCode).toBe(409);
    expect((await manager.inject({ method: 'POST', url: '/api/v1/reports/manual-entries', payload: entry('2026-08-01') })).statusCode).toBe(201);

    const finalPeriod = await manager.inject({ method: 'GET', url: periodUrl });
    expect(finalPeriod.statusCode).toBe(200);
    expect(finalPeriod.json().closed_through).toBe('2026-07-31');
    expect(finalPeriod.json().events.map((event: { event_type: string }) => event.event_type)).toEqual(['close', 'reopen', 'close', 'close']);
    expect((await manager.inject({ method: 'GET', url: entriesUrl })).statusCode).toBe(200);
    expect((await manager.inject({ method: 'GET', url: sheetUrl })).json()).toEqual(baselineSheet.json());
    expect((await manager.inject({ method: 'GET', url: pnlUrl })).json()).toEqual(baselinePnl.json());

    const audit = await sql<{ action: string; count: number }>`SELECT action, count(*)::int AS count FROM audit_logs
      WHERE entity_type='manual_period_event' AND location_id=${location} GROUP BY action ORDER BY action`.execute(database);
    expect(audit.rows).toEqual([
      { action: 'manual_period.close', count: 3 },
      { action: 'manual_period.reopen', count: 1 },
    ]);
  });
});
