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

    // Owner contributions and draws: list, add, void, validation, and permissions.
    const movementsUrl = (loc: string) => `/api/v1/reports/balance-sheet-owner-movements?location_id=${loc}`;
    const emptyMovements = await inject({ method: 'GET', url: movementsUrl(location) });
    expect(emptyMovements.statusCode).toBe(200);
    expect(emptyMovements.json()).toMatchObject({ location_id: location, movements: [] });
    const contribution = { movement_date: '2026-02-10', kind: 'contribution', amount: '50.00', note: 'Owner deposit' };
    const draw = { movement_date: '2026-03-05', kind: 'draw', amount: '20.50' };
    expect((await counterInject({ method: 'POST', url: movementsUrl(location), payload: contribution })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: movementsUrl(location), payload: { ...contribution, movement_date: '2026-01-15' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: movementsUrl(location), payload: { ...contribution, amount: '0.00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: movementsUrl(location), payload: { ...contribution, kind: 'loan' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: movementsUrl(location), payload: { ...contribution, movement_date: '2026-02-30' } })).statusCode).toBe(400);
    const addedContribution = await managerInject({ method: 'POST', url: movementsUrl(location), payload: contribution });
    expect(addedContribution.statusCode).toBe(201);
    expect(addedContribution.json()).toMatchObject({
      location_id: location, movement_date: '2026-02-10', kind: 'contribution', amount: '50.00', note: 'Owner deposit',
      entered_by: managerId, voided: false, void_reason: null,
    });
    const addedDraw = await managerInject({ method: 'POST', url: movementsUrl(location), payload: draw });
    expect(addedDraw.statusCode).toBe(201);
    expect(addedDraw.json()).toMatchObject({ movement_date: '2026-03-05', kind: 'draw', amount: '20.50', note: null });
    const listed = await inject({ method: 'GET', url: movementsUrl(location) });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().movements.map((row: { kind: string; amount: string }) => [row.kind, row.amount])).toEqual([['contribution', '50.00'], ['draw', '20.50']]);
    expect(listed.json().notes.length).toBeGreaterThan(0);

    const drawId: string = addedDraw.json().id;
    const voidUrl = `/api/v1/reports/balance-sheet-owner-movements/${drawId}/void`;
    expect((await counterInject({ method: 'POST', url: voidUrl, payload: { reason: 'Entered twice' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: voidUrl, payload: { reason: '   ' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/balance-sheet-owner-movements/00000000-0000-4000-8000-000000000000/void', payload: { reason: 'Missing' } })).statusCode).toBe(404);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/balance-sheet-owner-movements/not-a-uuid/void', payload: { reason: 'Bad id' } })).statusCode).toBe(400);
    const voided = await managerInject({ method: 'POST', url: voidUrl, payload: { reason: 'Entered twice' } });
    expect(voided.statusCode).toBe(201);
    expect(voided.json()).toMatchObject({ id: drawId, kind: 'draw', amount: '20.50', voided: true, void_reason: 'Entered twice' });
    expect((await managerInject({ method: 'POST', url: voidUrl, payload: { reason: 'Again' } })).statusCode).toBe(409);
    const afterVoid = await inject({ method: 'GET', url: movementsUrl(location) });
    expect(afterVoid.json().movements.map((row: { kind: string; voided: boolean }) => [row.kind, row.voided])).toEqual([['contribution', false], ['draw', true]]);
    const movementAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='balance_sheet_owner_movement' AND location_id=${location} ORDER BY created_at`.execute(database);
    expect(movementAudit.rows.map(row => row.action)).toEqual([
      'balance_sheet_owner_movement.create', 'balance_sheet_owner_movement.create', 'balance_sheet_owner_movement.void',
    ]);
    expect((await inject({ method: 'POST', url: movementsUrl('00000000-0000-4000-8000-000000000000'), payload: contribution })).statusCode).toBe(404);
    expect((await inject({ method: 'GET', url: movementsUrl('00000000-0000-4000-8000-000000000000') })).statusCode).toBe(404);
    expect((await server.inject({ method: 'GET', url: movementsUrl(location) })).statusCode).toBe(401);

    // Sales tax remittances: list, add, void, validation, and permissions.
    const remittanceUrl = (loc: string) => `/api/v1/reports/sales-tax-remittances?location_id=${loc}`;
    const emptyRemittances = await inject({ method: 'GET', url: remittanceUrl(location) });
    expect(emptyRemittances.statusCode).toBe(200);
    expect(emptyRemittances.json()).toMatchObject({ location_id: location, remittances: [] });
    const remittance = { remittance_date: '2026-04-15', jurisdiction_level: 'state', jurisdiction_name: 'CA', amount: '12.50', note: 'Q1 payment' };
    expect((await counterInject({ method: 'POST', url: remittanceUrl(location), payload: remittance })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: remittanceUrl(location), payload: { ...remittance, amount: '0.00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: remittanceUrl(location), payload: { ...remittance, jurisdiction_level: 'federal' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: remittanceUrl(location), payload: { ...remittance, jurisdiction_name: '   ' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: remittanceUrl(location), payload: { ...remittance, remittance_date: '2026-02-30' } })).statusCode).toBe(400);
    const addedRemittance = await managerInject({ method: 'POST', url: remittanceUrl(location), payload: remittance });
    expect(addedRemittance.statusCode).toBe(201);
    expect(addedRemittance.json()).toMatchObject({
      location_id: location, remittance_date: '2026-04-15', jurisdiction_level: 'state', jurisdiction_name: 'CA',
      amount: '12.50', note: 'Q1 payment', entered_by: managerId, voided: false, void_reason: null,
    });
    const addedCounty = await managerInject({ method: 'POST', url: remittanceUrl(location),
      payload: { remittance_date: '2026-04-20', jurisdiction_level: 'county', jurisdiction_name: 'Test County', amount: '3.25' } });
    expect(addedCounty.statusCode).toBe(201);
    expect(addedCounty.json()).toMatchObject({ jurisdiction_level: 'county', jurisdiction_name: 'Test County', amount: '3.25', note: null });
    const listedRemittances = await inject({ method: 'GET', url: remittanceUrl(location) });
    expect(listedRemittances.statusCode).toBe(200);
    expect(listedRemittances.json().remittances.map((row: { jurisdiction_name: string; amount: string }) => [row.jurisdiction_name, row.amount]))
      .toEqual([['CA', '12.50'], ['Test County', '3.25']]);
    expect(listedRemittances.json().notes.length).toBeGreaterThan(0);

    const countyId: string = addedCounty.json().id;
    const remittanceVoidUrl = `/api/v1/reports/sales-tax-remittances/${countyId}/void`;
    expect((await counterInject({ method: 'POST', url: remittanceVoidUrl, payload: { reason: 'Entered twice' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: remittanceVoidUrl, payload: { reason: '   ' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/sales-tax-remittances/00000000-0000-4000-8000-000000000000/void', payload: { reason: 'Missing' } })).statusCode).toBe(404);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/sales-tax-remittances/not-a-uuid/void', payload: { reason: 'Bad id' } })).statusCode).toBe(400);
    const voidedRemittance = await managerInject({ method: 'POST', url: remittanceVoidUrl, payload: { reason: 'Entered twice' } });
    expect(voidedRemittance.statusCode).toBe(201);
    expect(voidedRemittance.json()).toMatchObject({ id: countyId, jurisdiction_name: 'Test County', amount: '3.25', voided: true, void_reason: 'Entered twice' });
    expect((await managerInject({ method: 'POST', url: remittanceVoidUrl, payload: { reason: 'Again' } })).statusCode).toBe(409);
    const afterRemittanceVoid = await inject({ method: 'GET', url: remittanceUrl(location) });
    expect(afterRemittanceVoid.json().remittances.map((row: { jurisdiction_name: string; voided: boolean }) => [row.jurisdiction_name, row.voided]))
      .toEqual([['CA', false], ['Test County', true]]);
    const remittanceAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='sales_tax_remittance' AND location_id=${location} ORDER BY created_at`.execute(database);
    expect(remittanceAudit.rows.map(row => row.action)).toEqual([
      'sales_tax_remittance.create', 'sales_tax_remittance.create', 'sales_tax_remittance.void',
    ]);
    expect((await inject({ method: 'POST', url: remittanceUrl('00000000-0000-4000-8000-000000000000'), payload: remittance })).statusCode).toBe(404);
    expect((await inject({ method: 'GET', url: remittanceUrl('00000000-0000-4000-8000-000000000000') })).statusCode).toBe(404);
    expect((await server.inject({ method: 'GET', url: remittanceUrl(location) })).statusCode).toBe(401);

    // The location check rejects a location that does not exist in this organization.
    const missing = await inject({ method: 'GET', url: url('00000000-0000-4000-8000-000000000000') });
    expect(missing.statusCode).toBe(404);
    expect((await inject({ method: 'PUT', url: url('00000000-0000-4000-8000-000000000000'), payload })).statusCode).toBe(404);

    // Sign-in is required.
    const anonymous = await server.inject({ method: 'GET', url: url(location) });
    expect(anonymous.statusCode).toBe(401);
    const anonymousWrite = await server.inject({ method: 'PUT', url: url(location), headers: { origin: 'http://localhost:80' }, payload });
    expect(anonymousWrite.statusCode).toBe(401);

    // The migration down-steps remove the remittance tables, owner movement tables, permission, then the opening table.
    await migrate(db, 'down');
    const remittancesGone = await sql<{ remittances: string | null; voids: string | null }>`SELECT to_regclass('sales_tax_remittances')::text AS remittances,
      to_regclass('sales_tax_remittance_voids')::text AS voids`.execute(database);
    expect(remittancesGone.rows[0]).toEqual({ remittances: null, voids: null });
    await migrate(db, 'down');
    const movementsGone = await sql<{ movements: string | null; voids: string | null }>`SELECT to_regclass('balance_sheet_owner_movements')::text AS movements,
      to_regclass('balance_sheet_owner_movement_voids')::text AS voids`.execute(database);
    expect(movementsGone.rows[0]).toEqual({ movements: null, voids: null });
    await migrate(db, 'down');
    const permissionGone = await sql<{ n: string }>`SELECT count(*)::text AS n FROM permissions WHERE code='reports.manage'`.execute(database);
    expect(permissionGone.rows[0]).toEqual({ n: '0' });
    await migrate(db, 'down');
    const gone = await sql<{ t: string | null }>`SELECT to_regclass('balance_sheet_openings')::text AS t`.execute(database);
    expect(gone.rows[0]).toEqual({ t: null });
    await migrate(db, 'up');
    await migrate(db, 'up');
    await migrate(db, 'up');
    await migrate(db, 'up');
  });
});
