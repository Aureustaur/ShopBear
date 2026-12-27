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

// Use a separate, randomly named database on a dedicated test server.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `historical_bills_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
const password = 'historical-bills-test-password';
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

describe('historical vendor bill balances', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: testUrl });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
      await admin.query(`ALTER DATABASE "${databaseName}" SET timezone TO 'UTC'`);
    } finally { await admin.end(); }
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    db = createDatabase(isolatedUrl.toString());
    await migrate(db, 'up');
    await seed(db);
    await createFirstAdmin(db, 'Historical Bills Admin', 'historical-bills-admin@example.test', password);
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

  it('uses effective dates, saved dates, and dated voids without changing other reports', async () => {
    if (!app || !db) throw new Error('Historical vendor bill test setup failed');
    const server = app;
    const database = db;
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const cookie = String(response.headers['set-cookie']).split(';')[0];
      return { response, inject: (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } }) };
    };
    const admin = await loginAs('historical-bills-admin@example.test');
    const location: string = admin.response.json().active_location_id;
    const branchResponse = await admin.inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Historical bills branch', code: 'HIST' } });
    expect(branchResponse.statusCode).toBe(201);
    const branch: string = branchResponse.json().id;
    for (const [email, role, home] of [
      ['historical-bills-manager@example.test', 'Manager', location],
      ['historical-bills-counter@example.test', 'Counter', location],
      ['historical-bills-branch@example.test', 'Manager', branch],
    ] as const) {
      expect((await admin.inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: email, email, password, role, location_id: home } })).statusCode).toBe(201);
    }
    const manager = await loginAs('historical-bills-manager@example.test');
    const counter = await loginAs('historical-bills-counter@example.test');
    const branchManager = await loginAs('historical-bills-branch@example.test');
    const url = (date: string, loc = location) => `/api/v1/reports/historical-vendor-bills?location_id=${loc}&as_of=${date}`;
    expect((await server.inject({ method: 'GET', url: url('2026-01-10') })).statusCode).toBe(401);
    expect((await counter.inject({ method: 'GET', url: url('2026-01-10') })).statusCode).toBe(403);
    expect((await branchManager.inject({ method: 'GET', url: url('2026-01-10') })).statusCode).toBe(403);
    expect((await manager.inject({ method: 'GET', url: url('') })).statusCode).toBe(400);
    expect((await manager.inject({ method: 'GET', url: url('2026-02-30') })).statusCode).toBe(400);
    expect((await manager.inject({ method: 'GET', url: url('0000-01-01') })).statusCode).toBe(400);

    const empty = await manager.inject({ method: 'GET', url: url('2026-01-10') });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ location_id: location, as_of: '2026-01-10', bills: [], total_owed: '0.00', notes: expect.any(Array) });
    expect(empty.json().notes.join(' ')).toMatch(/database session time zone/i);
    expect(empty.json().notes.join(' ')).toMatch(/commit time/i);
    const vendorResponse = await admin.inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'History supplier' } });
    expect(vendorResponse.statusCode).toBe(201);
    const vendor: string = vendorResponse.json().id;
    const org = (await sql<{ organization_id: string }>`SELECT organization_id FROM locations WHERE id=${location}`.execute(database)).rows[0]!.organization_id;

    // Insert immutable test records with known saved times; production records are never changed.
    async function bill(loc: string, date: string, saved: string, amount: string, number: string) {
      const row = (await sql<{ id: string }>`INSERT INTO vendor_bills
        (organization_id, location_id, vendor_id, bill_date, due_date, bill_number, amount, entered_at)
        VALUES (${org}, ${loc}, ${vendor}, ${date}::date, '2026-02-01', ${number}, ${amount}::numeric, ${saved}::timestamptz)
        RETURNING id`.execute(database)).rows[0];
      return row!.id;
    }
    async function payment(id: string, date: string, saved: string, amount: string) {
      return (await sql<{ id: string }>`INSERT INTO vendor_bill_payments
        (organization_id, location_id, bill_id, payment_date, amount, entered_at)
        VALUES (${org}, ${location}, ${id}, ${date}::date, ${amount}::numeric, ${saved}::timestamptz) RETURNING id`.execute(database)).rows[0]!.id;
    }
    async function voidBill(id: string, saved: string) {
      await sql`INSERT INTO vendor_bill_voids(organization_id, location_id, bill_id, reason, created_at)
        VALUES (${org}, ${location}, ${id}, 'Test', ${saved}::timestamptz)`.execute(database);
    }
    async function voidPayment(id: string, saved: string) {
      await sql`INSERT INTO vendor_bill_payment_voids(organization_id, location_id, payment_id, reason, created_at)
        VALUES (${org}, ${location}, ${id}, 'Test', ${saved}::timestamptz)`.execute(database);
    }
    const main = await bill(location, '2026-01-01', '2026-01-01T12:00:00Z', '100.00', 'MAIN');
    await payment(main, '2026-01-10', '2026-01-10T23:59:59Z', '20.00'); // Both cutoffs include the boundary day.
    await payment(main, '2026-01-11', '2026-01-02T12:00:00Z', '10.00'); // Future payment date.
    await payment(main, '2026-01-08', '2026-01-11T00:00:00Z', '5.00'); // Saved late.
    const laterVoidPayment = await payment(main, '2026-01-08', '2026-01-08T12:00:00Z', '7.00');
    await voidPayment(laterVoidPayment, '2026-01-11T00:00:00Z');
    const sameDayVoidPayment = await payment(main, '2026-01-08', '2026-01-08T12:00:00Z', '8.00');
    await voidPayment(sameDayVoidPayment, '2026-01-10T23:59:59Z');
    const laterVoidBill = await bill(location, '2026-01-05', '2026-01-05T12:00:00Z', '50.00', 'LATER-VOID');
    await voidBill(laterVoidBill, '2026-01-11T00:00:00Z');
    const lateBill = await bill(location, '2026-01-01', '2026-01-11T00:00:00Z', '40.00', 'SAVED-LATE');
    const futureBill = await bill(location, '2026-01-11', '2026-01-01T12:00:00Z', '60.00', 'FUTURE');
    const sameDayVoidBill = await bill(location, '2026-01-01', '2026-01-01T12:00:00Z', '30.00', 'VOID');
    await voidBill(sameDayVoidBill, '2026-01-10T23:59:59Z');
    const paidBill = await bill(location, '2026-01-01', '2026-01-01T12:00:00Z', '10.00', 'PAID');
    await payment(paidBill, '2026-01-02', '2026-01-02T12:00:00Z', '10.00');
    await bill(branch, '2026-01-01', '2026-01-01T12:00:00Z', '999.00', 'BRANCH');

    const sheetUrl = `/api/v1/reports/balance-sheet?location_id=${location}&as_of=2026-01-10`;
    const accountsUrl = `/api/v1/reports/manual-accounts?location_id=${location}&as_of=2026-01-10`;
    const sheetBefore = await manager.inject({ method: 'GET', url: sheetUrl });
    const accountsBefore = await manager.inject({ method: 'GET', url: accountsUrl });
    expect(sheetBefore.statusCode).toBe(200);
    expect(accountsBefore.statusCode).toBe(200);

    const early = await manager.inject({ method: 'GET', url: url('2026-01-10') });
    expect(early.statusCode).toBe(200);
    expect(early.json()).toMatchObject({ location_id: location, as_of: '2026-01-10', total_owed: '123.00' });
    expect(early.json().bills).toHaveLength(3);
    expect(early.json().bills).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: main, vendor_id: vendor, vendor_name: 'History supplier', bill_date: '2026-01-01', due_date: '2026-02-01', bill_number: 'MAIN', amount: '100.00', paid: '27.00', balance: '73.00' }),
      expect.objectContaining({ id: laterVoidBill, amount: '50.00', paid: '0.00', balance: '50.00' }),
      expect.objectContaining({ id: paidBill, amount: '10.00', paid: '10.00', balance: '0.00' }),
    ]));
    const later = await manager.inject({ method: 'GET', url: url('2026-01-11') });
    expect(later.statusCode).toBe(200);
    expect(later.json()).toMatchObject({ total_owed: '165.00', as_of: '2026-01-11' });
    expect(later.json().bills).toHaveLength(4);
    expect(later.json().bills).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: main, paid: '35.00', balance: '65.00' }),
      expect.objectContaining({ id: lateBill, balance: '40.00' }),
      expect.objectContaining({ id: futureBill, balance: '60.00' }),
      expect.objectContaining({ id: paidBill, balance: '0.00' }),
    ]));
    const branchReport = await branchManager.inject({ method: 'GET', url: url('2026-01-10', branch) });
    expect(branchReport.statusCode).toBe(200);
    expect(branchReport.json()).toMatchObject({ location_id: branch, total_owed: '999.00' });
    expect(branchReport.json().bills).toHaveLength(1);
    expect((await manager.inject({ method: 'GET', url: sheetUrl })).json()).toEqual(sheetBefore.json());
    expect((await manager.inject({ method: 'GET', url: accountsUrl })).json()).toEqual(accountsBefore.json());
    expect(sheetBefore.json().accounts_payable).not.toBe(early.json().total_owed);

    const manual = await manager.inject({ method: 'POST', url: '/api/v1/reports/manual-entries', payload: {
      location_id: location, entry_date: '2026-01-01', lines: [
        { account_code: 'expenses', debit: '55.00' }, { account_code: 'accounts_payable', credit: '55.00' },
      ],
    } });
    expect(manual.statusCode).toBe(201);
    expect((await manager.inject({ method: 'GET', url: url('2026-01-10') })).json()).toEqual(early.json());
  });
});
