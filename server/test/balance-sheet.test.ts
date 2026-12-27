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
          for (let i = 0; i < 41; i++) await migrate(db, 'down');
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

    // Vendor bills and payments: list, add, void, validation, and permissions.
    const vendor = await inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'Parts supplier' } });
    expect(vendor.statusCode).toBe(201);
    const vendorId: string = vendor.json().id;
    const billsUrl = (loc: string) => `/api/v1/reports/vendor-bills?location_id=${loc}`;
    const emptyBills = await inject({ method: 'GET', url: billsUrl(location) });
    expect(emptyBills.statusCode).toBe(200);
    expect(emptyBills.json()).toMatchObject({ location_id: location, bills: [] });
    const bill = { bill_date: '2026-05-01', due_date: '2026-05-31', vendor_id: vendorId, bill_number: 'INV-100', amount: '80.00', note: 'Monthly parts' };
    expect((await counterInject({ method: 'POST', url: billsUrl(location), payload: bill })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: billsUrl(location), payload: { ...bill, amount: '0.00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: billsUrl(location), payload: { ...bill, due_date: '2026-04-30' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: billsUrl(location), payload: { ...bill, bill_date: '2026-02-30' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: billsUrl(location), payload: { ...bill, vendor_id: '00000000-0000-4000-8000-000000000000' } })).statusCode).toBe(404);
    const addedBill = await managerInject({ method: 'POST', url: billsUrl(location), payload: bill });
    expect(addedBill.statusCode).toBe(201);
    expect(addedBill.json()).toMatchObject({
      location_id: location, vendor_id: vendorId, vendor_name: 'Parts supplier', bill_date: '2026-05-01', due_date: '2026-05-31',
      bill_number: 'INV-100', amount: '80.00', paid_amount: '0.00', balance: '80.00', note: 'Monthly parts',
      entered_by: managerId, voided: false, void_reason: null,
    });
    const secondBill = await managerInject({ method: 'POST', url: billsUrl(location), payload: { bill_date: '2026-05-10', vendor_id: vendorId, amount: '20.00' } });
    expect(secondBill.statusCode).toBe(201);
    expect(secondBill.json()).toMatchObject({ due_date: null, bill_number: null, note: null, amount: '20.00', balance: '20.00' });
    const listedBills = await inject({ method: 'GET', url: billsUrl(location) });
    expect(listedBills.statusCode).toBe(200);
    expect(listedBills.json().bills.map((row: { vendor_name: string; amount: string }) => [row.vendor_name, row.amount]))
      .toEqual([['Parts supplier', '80.00'], ['Parts supplier', '20.00']]);
    expect(listedBills.json().notes.length).toBeGreaterThan(0);

    const billId: string = addedBill.json().id;
    const paymentsUrl = (loc: string) => `/api/v1/reports/vendor-bill-payments?location_id=${loc}`;
    const emptyPayments = await inject({ method: 'GET', url: paymentsUrl(location) });
    expect(emptyPayments.statusCode).toBe(200);
    expect(emptyPayments.json()).toMatchObject({ location_id: location, payments: [] });
    const payment = { bill_id: billId, payment_date: '2026-05-15', amount: '30.00', note: 'Check 101' };
    expect((await counterInject({ method: 'POST', url: paymentsUrl(location), payload: payment })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: paymentsUrl(location), payload: { ...payment, amount: '0.00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: paymentsUrl(location), payload: { ...payment, bill_id: '00000000-0000-4000-8000-000000000000' } })).statusCode).toBe(404);
    expect((await managerInject({ method: 'POST', url: paymentsUrl(location), payload: { ...payment, payment_date: '2026-04-30' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: paymentsUrl(location), payload: { ...payment, amount: '80.01' } })).statusCode).toBe(400);
    const addedPayment = await managerInject({ method: 'POST', url: paymentsUrl(location), payload: payment });
    expect(addedPayment.statusCode).toBe(201);
    expect(addedPayment.json()).toMatchObject({
      location_id: location, bill_id: billId, bill_date: '2026-05-01', vendor_name: 'Parts supplier', payment_date: '2026-05-15',
      amount: '30.00', note: 'Check 101', entered_by: managerId, voided: false, void_reason: null,
    });
    expect((await managerInject({ method: 'POST', url: paymentsUrl(location), payload: { ...payment, payment_date: '2026-05-16', amount: '50.01' } })).statusCode).toBe(400);
    const listedPayments = await inject({ method: 'GET', url: paymentsUrl(location) });
    expect(listedPayments.statusCode).toBe(200);
    expect(listedPayments.json().payments).toHaveLength(1);
    expect(listedPayments.json().notes.length).toBeGreaterThan(0);
    const billsAfterPayment = await inject({ method: 'GET', url: billsUrl(location) });
    expect(billsAfterPayment.json().bills[0]).toMatchObject({ id: billId, paid_amount: '30.00', balance: '50.00' });

    // A bill with an active payment cannot be voided; void the payment first.
    const billVoidUrl = `/api/v1/reports/vendor-bills/${billId}/void`;
    expect((await counterInject({ method: 'POST', url: billVoidUrl, payload: { reason: 'Wrong vendor' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: billVoidUrl, payload: { reason: '   ' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/vendor-bills/00000000-0000-4000-8000-000000000000/void', payload: { reason: 'Missing' } })).statusCode).toBe(404);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/vendor-bills/not-a-uuid/void', payload: { reason: 'Bad id' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: billVoidUrl, payload: { reason: 'Wrong vendor' } })).statusCode).toBe(409);
    const paymentId: string = addedPayment.json().id;
    const paymentVoidUrl = `/api/v1/reports/vendor-bill-payments/${paymentId}/void`;
    expect((await counterInject({ method: 'POST', url: paymentVoidUrl, payload: { reason: 'Entered twice' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: paymentVoidUrl, payload: { reason: '   ' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/vendor-bill-payments/00000000-0000-4000-8000-000000000000/void', payload: { reason: 'Missing' } })).statusCode).toBe(404);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/vendor-bill-payments/not-a-uuid/void', payload: { reason: 'Bad id' } })).statusCode).toBe(400);
    const voidedPayment = await managerInject({ method: 'POST', url: paymentVoidUrl, payload: { reason: 'Entered twice' } });
    expect(voidedPayment.statusCode).toBe(201);
    expect(voidedPayment.json()).toMatchObject({ id: paymentId, amount: '30.00', voided: true, void_reason: 'Entered twice' });
    expect((await managerInject({ method: 'POST', url: paymentVoidUrl, payload: { reason: 'Again' } })).statusCode).toBe(409);
    const billsAfterPaymentVoid = await inject({ method: 'GET', url: billsUrl(location) });
    expect(billsAfterPaymentVoid.json().bills[0]).toMatchObject({ id: billId, paid_amount: '0.00', balance: '80.00' });
    const voidedBill = await managerInject({ method: 'POST', url: billVoidUrl, payload: { reason: 'Wrong vendor' } });
    expect(voidedBill.statusCode).toBe(201);
    expect(voidedBill.json()).toMatchObject({ id: billId, vendor_name: 'Parts supplier', amount: '80.00', voided: true, void_reason: 'Wrong vendor' });
    expect((await managerInject({ method: 'POST', url: billVoidUrl, payload: { reason: 'Again' } })).statusCode).toBe(409);
    const afterBillVoid = await inject({ method: 'GET', url: billsUrl(location) });
    expect(afterBillVoid.json().bills.map((row: { amount: string; voided: boolean }) => [row.amount, row.voided]))
      .toEqual([['80.00', true], ['20.00', false]]);
    const afterPaymentVoid = await inject({ method: 'GET', url: paymentsUrl(location) });
    expect(afterPaymentVoid.json().payments.map((row: { amount: string; voided: boolean }) => [row.amount, row.voided]))
      .toEqual([['30.00', true]]);
    const billAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='vendor_bill' AND location_id=${location} ORDER BY created_at`.execute(database);
    expect(billAudit.rows.map(row => row.action)).toEqual(['vendor_bill.create', 'vendor_bill.create', 'vendor_bill.void']);
    const paymentAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='vendor_bill_payment' AND location_id=${location} ORDER BY created_at`.execute(database);
    expect(paymentAudit.rows.map(row => row.action)).toEqual(['vendor_bill_payment.create', 'vendor_bill_payment.void']);
    expect((await inject({ method: 'POST', url: billsUrl('00000000-0000-4000-8000-000000000000'), payload: bill })).statusCode).toBe(404);
    expect((await inject({ method: 'GET', url: billsUrl('00000000-0000-4000-8000-000000000000') })).statusCode).toBe(404);
    expect((await server.inject({ method: 'GET', url: billsUrl(location) })).statusCode).toBe(401);
    expect((await server.inject({ method: 'GET', url: paymentsUrl(location) })).statusCode).toBe(401);

    // Fixed assets: list, add, void, validation, and permissions.
    const assetsUrl = (loc: string) => `/api/v1/reports/fixed-assets?location_id=${loc}`;
    const emptyAssets = await inject({ method: 'GET', url: assetsUrl(location) });
    expect(emptyAssets.statusCode).toBe(200);
    expect(emptyAssets.json()).toMatchObject({ location_id: location, assets: [] });
    const asset = { acquired_date: '2026-06-01', name: 'Delivery van', asset_tag: 'VAN-1', cost: '12000.00', note: 'Used for deliveries' };
    expect((await counterInject({ method: 'POST', url: assetsUrl(location), payload: asset })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: assetsUrl(location), payload: { ...asset, cost: '0.00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: assetsUrl(location), payload: { ...asset, name: '   ' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: assetsUrl(location), payload: { ...asset, acquired_date: '2026-02-30' } })).statusCode).toBe(400);
    const addedAsset = await managerInject({ method: 'POST', url: assetsUrl(location), payload: asset });
    expect(addedAsset.statusCode).toBe(201);
    expect(addedAsset.json()).toMatchObject({
      location_id: location, name: 'Delivery van', asset_tag: 'VAN-1', acquired_date: '2026-06-01', cost: '12000.00',
      note: 'Used for deliveries', entered_by: managerId, voided: false, void_reason: null,
    });
    const secondAsset = await managerInject({ method: 'POST', url: assetsUrl(location), payload: { acquired_date: '2026-06-15', name: 'Lift', cost: '450.50' } });
    expect(secondAsset.statusCode).toBe(201);
    expect(secondAsset.json()).toMatchObject({ asset_tag: null, note: null, cost: '450.50' });
    const listedAssets = await inject({ method: 'GET', url: assetsUrl(location) });
    expect(listedAssets.statusCode).toBe(200);
    expect(listedAssets.json().assets.map((row: { name: string; cost: string }) => [row.name, row.cost]))
      .toEqual([['Delivery van', '12000.00'], ['Lift', '450.50']]);
    expect(listedAssets.json().notes.length).toBeGreaterThan(0);

    const liftId: string = secondAsset.json().id;
    const assetVoidUrl = `/api/v1/reports/fixed-assets/${liftId}/void`;
    expect((await counterInject({ method: 'POST', url: assetVoidUrl, payload: { reason: 'Sold' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: assetVoidUrl, payload: { reason: '   ' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/fixed-assets/00000000-0000-4000-8000-000000000000/void', payload: { reason: 'Missing' } })).statusCode).toBe(404);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/fixed-assets/not-a-uuid/void', payload: { reason: 'Bad id' } })).statusCode).toBe(400);
    const voidedAsset = await managerInject({ method: 'POST', url: assetVoidUrl, payload: { reason: 'Sold' } });
    expect(voidedAsset.statusCode).toBe(201);
    expect(voidedAsset.json()).toMatchObject({ id: liftId, name: 'Lift', cost: '450.50', voided: true, void_reason: 'Sold' });
    expect((await managerInject({ method: 'POST', url: assetVoidUrl, payload: { reason: 'Again' } })).statusCode).toBe(409);
    const afterAssetVoid = await inject({ method: 'GET', url: assetsUrl(location) });
    expect(afterAssetVoid.json().assets.map((row: { name: string; voided: boolean }) => [row.name, row.voided]))
      .toEqual([['Delivery van', false], ['Lift', true]]);
    const assetAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='fixed_asset' AND location_id=${location} ORDER BY created_at`.execute(database);
    expect(assetAudit.rows.map(row => row.action)).toEqual(['fixed_asset.create', 'fixed_asset.create', 'fixed_asset.void']);
    expect((await inject({ method: 'POST', url: assetsUrl('00000000-0000-4000-8000-000000000000'), payload: asset })).statusCode).toBe(404);
    expect((await inject({ method: 'GET', url: assetsUrl('00000000-0000-4000-8000-000000000000') })).statusCode).toBe(404);
    expect((await server.inject({ method: 'GET', url: assetsUrl(location) })).statusCode).toBe(401);

    // Bank accounts and reconciliations: list, add, void, validation, and permissions.
    const bankAccountsUrl = (loc: string) => `/api/v1/reports/bank-accounts?location_id=${loc}`;
    const reconciliationsUrl = (loc: string) => `/api/v1/reports/bank-reconciliations?location_id=${loc}`;
    const emptyBankAccounts = await inject({ method: 'GET', url: bankAccountsUrl(location) });
    expect(emptyBankAccounts.statusCode).toBe(200);
    expect(emptyBankAccounts.json()).toMatchObject({ location_id: location, accounts: [] });
    const emptyReconciliations = await inject({ method: 'GET', url: reconciliationsUrl(location) });
    expect(emptyReconciliations.statusCode).toBe(200);
    expect(emptyReconciliations.json()).toMatchObject({ location_id: location, reconciliations: [] });
    const checking = { name: 'Main checking', account_reference: '4821', note: 'Daily account' };
    expect((await counterInject({ method: 'POST', url: bankAccountsUrl(location), payload: checking })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: bankAccountsUrl(location), payload: { ...checking, name: '   ' } })).statusCode).toBe(400);
    const addedAccount = await managerInject({ method: 'POST', url: bankAccountsUrl(location), payload: checking });
    expect(addedAccount.statusCode).toBe(201);
    expect(addedAccount.json()).toMatchObject({
      location_id: location, name: 'Main checking', account_reference: '4821', note: 'Daily account',
      entered_by: managerId, voided: false, void_reason: null, latest_balance: null, latest_date: null,
    });
    const savings = await managerInject({ method: 'POST', url: bankAccountsUrl(location), payload: { name: 'Savings' } });
    expect(savings.statusCode).toBe(201);
    expect(savings.json()).toMatchObject({ account_reference: null, note: null });
    const listedAccounts = await inject({ method: 'GET', url: bankAccountsUrl(location) });
    expect(listedAccounts.statusCode).toBe(200);
    expect(listedAccounts.json().accounts.map((row: { name: string }) => row.name)).toEqual(['Main checking', 'Savings']);
    expect(listedAccounts.json().notes.length).toBeGreaterThan(0);

    const accountId: string = addedAccount.json().id;
    const savingsId: string = savings.json().id;
    const reconciliation = { account_id: accountId, reconciliation_date: '2026-06-30', statement_balance: '1000.50', note: 'June statement' };
    expect((await counterInject({ method: 'POST', url: reconciliationsUrl(location), payload: reconciliation })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: reconciliationsUrl(location), payload: { ...reconciliation, statement_balance: '1.234' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: reconciliationsUrl(location), payload: { ...reconciliation, reconciliation_date: '2026-02-30' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: reconciliationsUrl(location), payload: { ...reconciliation, account_id: '00000000-0000-4000-8000-000000000000' } })).statusCode).toBe(404);
    const addedReconciliation = await managerInject({ method: 'POST', url: reconciliationsUrl(location), payload: reconciliation });
    expect(addedReconciliation.statusCode).toBe(201);
    expect(addedReconciliation.json()).toMatchObject({
      location_id: location, account_id: accountId, account_name: 'Main checking', reconciliation_date: '2026-06-30',
      statement_balance: '1000.50', note: 'June statement', entered_by: managerId, voided: false, void_reason: null,
    });
    expect((await managerInject({ method: 'POST', url: reconciliationsUrl(location), payload: reconciliation })).statusCode).toBe(409);
    const negativeReconciliation = await managerInject({ method: 'POST', url: reconciliationsUrl(location),
      payload: { account_id: accountId, reconciliation_date: '2026-07-31', statement_balance: '-25.00', note: 'Overdrawn' } });
    expect(negativeReconciliation.statusCode).toBe(201);
    expect(negativeReconciliation.json()).toMatchObject({ statement_balance: '-25.00' });
    const afterReconciliations = await inject({ method: 'GET', url: bankAccountsUrl(location) });
    expect(afterReconciliations.json().accounts[0]).toMatchObject({ id: accountId, latest_balance: '-25.00', latest_date: '2026-07-31' });
    const listedReconciliations = await inject({ method: 'GET', url: reconciliationsUrl(location) });
    expect(listedReconciliations.statusCode).toBe(200);
    expect(listedReconciliations.json().reconciliations.map((row: { statement_balance: string }) => row.statement_balance))
      .toEqual(['1000.50', '-25.00']);
    expect(listedReconciliations.json().notes.length).toBeGreaterThan(0);

    // A bank account with active reconciliations cannot be voided, and a voided account cannot get new reconciliations.
    const accountVoidUrl = `/api/v1/reports/bank-accounts/${accountId}/void`;
    expect((await counterInject({ method: 'POST', url: accountVoidUrl, payload: { reason: 'Closed' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: accountVoidUrl, payload: { reason: '   ' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/bank-accounts/00000000-0000-4000-8000-000000000000/void', payload: { reason: 'Missing' } })).statusCode).toBe(404);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/bank-accounts/not-a-uuid/void', payload: { reason: 'Bad id' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: accountVoidUrl, payload: { reason: 'Closed' } })).statusCode).toBe(409);
    const reconciliationId: string = negativeReconciliation.json().id;
    const reconciliationVoidUrl = `/api/v1/reports/bank-reconciliations/${reconciliationId}/void`;
    expect((await counterInject({ method: 'POST', url: reconciliationVoidUrl, payload: { reason: 'Wrong statement' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: reconciliationVoidUrl, payload: { reason: '   ' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/bank-reconciliations/00000000-0000-4000-8000-000000000000/void', payload: { reason: 'Missing' } })).statusCode).toBe(404);
    expect((await managerInject({ method: 'POST', url: '/api/v1/reports/bank-reconciliations/not-a-uuid/void', payload: { reason: 'Bad id' } })).statusCode).toBe(400);
    const voidedReconciliation = await managerInject({ method: 'POST', url: reconciliationVoidUrl, payload: { reason: 'Wrong statement' } });
    expect(voidedReconciliation.statusCode).toBe(201);
    expect(voidedReconciliation.json()).toMatchObject({ id: reconciliationId, account_name: 'Main checking', statement_balance: '-25.00', voided: true, void_reason: 'Wrong statement' });
    expect((await managerInject({ method: 'POST', url: reconciliationVoidUrl, payload: { reason: 'Again' } })).statusCode).toBe(409);
    const afterReconciliationVoid = await inject({ method: 'GET', url: bankAccountsUrl(location) });
    expect(afterReconciliationVoid.json().accounts[0]).toMatchObject({ id: accountId, latest_balance: '1000.50', latest_date: '2026-06-30' });
    const voidedAccount = await managerInject({ method: 'POST', url: `/api/v1/reports/bank-accounts/${savingsId}/void`, payload: { reason: 'Closed' } });
    expect(voidedAccount.statusCode).toBe(201);
    expect(voidedAccount.json()).toMatchObject({ id: savingsId, name: 'Savings', voided: true, void_reason: 'Closed' });
    expect((await managerInject({ method: 'POST', url: reconciliationsUrl(location),
      payload: { account_id: savingsId, reconciliation_date: '2026-08-31', statement_balance: '10.00' } })).statusCode).toBe(409);
    const afterAccountVoid = await inject({ method: 'GET', url: bankAccountsUrl(location) });
    expect(afterAccountVoid.json().accounts.map((row: { name: string; voided: boolean }) => [row.name, row.voided]))
      .toEqual([['Main checking', false], ['Savings', true]]);
    const afterAccountReconciliationVoid = await inject({ method: 'GET', url: reconciliationsUrl(location) });
    expect(afterAccountReconciliationVoid.json().reconciliations.map((row: { statement_balance: string; voided: boolean }) => [row.statement_balance, row.voided]))
      .toEqual([['1000.50', false], ['-25.00', true]]);
    const bankAccountAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='bank_account' AND location_id=${location} ORDER BY created_at`.execute(database);
    expect(bankAccountAudit.rows.map(row => row.action)).toEqual(['bank_account.create', 'bank_account.create', 'bank_account.void']);
    const reconciliationAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='bank_reconciliation' AND location_id=${location} ORDER BY created_at`.execute(database);
    expect(reconciliationAudit.rows.map(row => row.action)).toEqual(['bank_reconciliation.create', 'bank_reconciliation.create', 'bank_reconciliation.void']);
    expect((await inject({ method: 'POST', url: bankAccountsUrl('00000000-0000-4000-8000-000000000000'), payload: checking })).statusCode).toBe(404);
    expect((await inject({ method: 'GET', url: bankAccountsUrl('00000000-0000-4000-8000-000000000000') })).statusCode).toBe(404);
    expect((await server.inject({ method: 'GET', url: bankAccountsUrl(location) })).statusCode).toBe(401);
    expect((await server.inject({ method: 'GET', url: reconciliationsUrl(location) })).statusCode).toBe(401);

    // The location check rejects a location that does not exist in this organization.
    const missing = await inject({ method: 'GET', url: url('00000000-0000-4000-8000-000000000000') });
    expect(missing.statusCode).toBe(404);
    expect((await inject({ method: 'PUT', url: url('00000000-0000-4000-8000-000000000000'), payload })).statusCode).toBe(404);

    // Sign-in is required.
    const anonymous = await server.inject({ method: 'GET', url: url(location) });
    expect(anonymous.statusCode).toBe(401);
    const anonymousWrite = await server.inject({ method: 'PUT', url: url(location), headers: { origin: 'http://localhost:80' }, payload });
    expect(anonymousWrite.statusCode).toBe(401);

    // Remove the guard migration, then manual accounting and the balance sheet tables.
    await migrate(db, 'down');
    await migrate(db, 'down');
    const journalGone = await sql<{ entries: string | null; lines: string | null }>`SELECT to_regclass('journal_entries')::text AS entries,
      to_regclass('journal_lines')::text AS lines`.execute(database);
    expect(journalGone.rows[0]).toEqual({ entries: null, lines: null });
    await migrate(db, 'down');
    const bankGone = await sql<{ accounts: string | null; reconciliations: string | null; account_voids: string | null; reconciliation_voids: string | null }>`SELECT to_regclass('bank_accounts')::text AS accounts,
      to_regclass('bank_reconciliations')::text AS reconciliations, to_regclass('bank_account_voids')::text AS account_voids,
      to_regclass('bank_reconciliation_voids')::text AS reconciliation_voids`.execute(database);
    expect(bankGone.rows[0]).toEqual({ accounts: null, reconciliations: null, account_voids: null, reconciliation_voids: null });
    await migrate(db, 'down');
    const assetsGone = await sql<{ assets: string | null; voids: string | null }>`SELECT to_regclass('fixed_assets')::text AS assets,
      to_regclass('fixed_asset_voids')::text AS voids`.execute(database);
    expect(assetsGone.rows[0]).toEqual({ assets: null, voids: null });
    await migrate(db, 'down');
    const billsGone = await sql<{ bills: string | null; bill_voids: string | null; payments: string | null; payment_voids: string | null }>`SELECT to_regclass('vendor_bills')::text AS bills,
      to_regclass('vendor_bill_voids')::text AS bill_voids, to_regclass('vendor_bill_payments')::text AS payments,
      to_regclass('vendor_bill_payment_voids')::text AS payment_voids`.execute(database);
    expect(billsGone.rows[0]).toEqual({ bills: null, bill_voids: null, payments: null, payment_voids: null });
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
    await migrate(db, 'up');
    await migrate(db, 'up');
    await migrate(db, 'up');
  });
});
