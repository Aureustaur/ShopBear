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
const databaseName = `accounting_completion_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'accounting-completion-test-password';

describe('accounting completion slices', () => {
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
    await createFirstAdmin(db, 'Accounting Admin', 'accounting-admin@example.test', password);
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

  it('adds fixed asset depreciation and disposal without changing reports when unused', async () => {
    if (!app || !db) throw new Error('Accounting completion test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'accounting-admin@example.test', password } });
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
    for (const [name, email, role] of [['Accounting Manager', 'accounting-manager@example.test', 'Manager'], ['Accounting Counter', 'accounting-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('accounting-manager@example.test');
    const counterInject = await loginAs('accounting-counter@example.test');
    const orgRow = (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(database)).rows[0];
    if (!orgRow) throw new Error('Organization missing');
    const orgId = orgRow.id;
    const assetsUrl = `/api/v1/reports/fixed-assets?location_id=${location}`;

    // Empty state includes the new balance sheet lines at zero.
    const emptySheet = await managerInject({ method: 'GET', url: `/api/v1/reports/balance-sheet?location_id=${location}&as_of=2026-03-31` });
    expect(emptySheet.statusCode).toBe(200);
    expect(emptySheet.json()).toMatchObject({ fixed_assets: '0.00', accumulated_depreciation: '0.00', fixed_assets_net: '0.00', total_assets: '0.00' });

    // Validation and permissions for the new fields and disposal route.
    expect((await counterInject({ method: 'POST', url: assetsUrl, payload: { acquired_date: '2026-01-15', name: 'Van', cost: '1200.00' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: assetsUrl, payload: { acquired_date: '2026-01-15', name: 'Van', cost: '1200.00', salvage_value: '1200.00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: assetsUrl, payload: { acquired_date: '2026-01-15', name: 'Van', cost: '1200.00', useful_life_months: 0 } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: assetsUrl, payload: { acquired_date: '2026-01-15', name: 'Van', cost: '1200.00', useful_life_months: 601 } })).statusCode).toBe(400);

    const van = await managerInject({ method: 'POST', url: assetsUrl, payload: { acquired_date: '2026-01-15', name: 'Delivery van', cost: '1200.00', salvage_value: '0.00', useful_life_months: 12, note: 'Depreciated monthly' } });
    expect(van.statusCode).toBe(201);
    expect(van.json()).toMatchObject({ name: 'Delivery van', cost: '1200.00', salvage_value: '0.00', useful_life_months: 12, disposal_date: null, voided: false });
    const lift = await managerInject({ method: 'POST', url: assetsUrl, payload: { acquired_date: '2026-02-01', name: 'Lift', cost: '450.50' } });
    expect(lift.statusCode).toBe(201);
    expect(lift.json()).toMatchObject({ useful_life_months: null, salvage_value: '0.00' });

    // Straight-line depreciation counts full calendar months from the acquired month and is capped.
    const january = await managerInject({ method: 'GET', url: `/api/v1/reports/balance-sheet?location_id=${location}&as_of=2026-01-31` });
    expect(january.json()).toMatchObject({ fixed_assets: '1200.00', accumulated_depreciation: '0.00', fixed_assets_net: '1200.00', total_assets: '1200.00' });
    const march = await managerInject({ method: 'GET', url: `/api/v1/reports/balance-sheet?location_id=${location}&as_of=2026-03-15` });
    expect(march.json()).toMatchObject({ fixed_assets: '1650.50', accumulated_depreciation: '200.00', fixed_assets_net: '1450.50', total_assets: '1450.50' });
    const yearsLater = await managerInject({ method: 'GET', url: `/api/v1/reports/balance-sheet?location_id=${location}&as_of=2030-01-01` });
    expect(yearsLater.json()).toMatchObject({ fixed_assets: '1650.50', accumulated_depreciation: '1200.00', fixed_assets_net: '450.50' });

    // Disposal validation, duplicate rejection, and exclusion from the balance sheet from the disposal date.
    const vanId: string = van.json().id;
    expect((await counterInject({ method: 'POST', url: `/api/v1/reports/fixed-assets/${vanId}/dispose`, payload: { disposal_date: '2026-03-20', reason: 'Sold' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/fixed-assets/${vanId}/dispose`, payload: { disposal_date: '2026-01-01', reason: 'Too early' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/fixed-assets/${vanId}/dispose`, payload: { disposal_date: '2026-03-20', reason: '   ' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/fixed-assets/${vanId}/dispose`, payload: { disposal_date: '2026-03-20', proceeds: '-1.00', reason: 'Sold' } })).statusCode).toBe(400);
    const disposed = await managerInject({ method: 'POST', url: `/api/v1/reports/fixed-assets/${vanId}/dispose`, payload: { disposal_date: '2026-03-20', proceeds: '100.00', reason: 'Sold to staff' } });
    expect(disposed.statusCode).toBe(201);
    expect(disposed.json()).toMatchObject({ id: vanId, disposal_date: '2026-03-20', disposal_proceeds: '100.00', disposal_reason: 'Sold to staff' });
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/fixed-assets/${vanId}/dispose`, payload: { disposal_date: '2026-03-21', reason: 'Again' } })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/fixed-assets/${vanId}/void`, payload: { reason: 'Sold' } })).statusCode).toBe(409);

    const dayBefore = await managerInject({ method: 'GET', url: `/api/v1/reports/balance-sheet?location_id=${location}&as_of=2026-03-19` });
    expect(dayBefore.json()).toMatchObject({ fixed_assets: '1650.50', accumulated_depreciation: '200.00', fixed_assets_net: '1450.50' });
    const disposalDay = await managerInject({ method: 'GET', url: `/api/v1/reports/balance-sheet?location_id=${location}&as_of=2026-03-20` });
    expect(disposalDay.json()).toMatchObject({ fixed_assets: '450.50', accumulated_depreciation: '0.00', fixed_assets_net: '450.50', total_assets: '450.50' });
    expect((await managerInject({ method: 'GET', url: `/api/v1/reports/fixed-assets/00000000-0000-4000-8000-000000000000/dispose`, payload: {} })).statusCode).not.toBe(201);

    const list = await managerInject({ method: 'GET', url: assetsUrl });
    expect(list.statusCode).toBe(200);
    expect(list.json().assets.find((asset: { id: string }) => asset.id === vanId)).toMatchObject({ disposal_date: '2026-03-20', disposal_proceeds: '100.00', disposal_reason: 'Sold to staff', useful_life_months: 12 });
    const audit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='fixed_asset' AND location_id=${location} ORDER BY created_at`.execute(database);
    expect(audit.rows.map(row => row.action)).toEqual(['fixed_asset.create', 'fixed_asset.create', 'fixed_asset.dispose']);

    // Direct database guards: disposals are immutable and must follow the acquired date.
    await expect(sql`UPDATE fixed_asset_disposals SET reason='Changed' WHERE asset_id=${vanId}`.execute(database)).rejects.toThrow();
    await expect(sql`INSERT INTO fixed_asset_disposals(organization_id, location_id, asset_id, disposal_date, reason)
      VALUES (${orgId}, ${location}, ${lift.json().id}, '2025-01-01', 'Before acquired')`.execute(database)).rejects.toThrow();

    // CSV and PDF include depreciation lines.
    const csv = await managerInject({ method: 'GET', url: `/api/v1/reports/balance-sheet.csv?location_id=${location}&as_of=2026-03-15` });
    expect(csv.body).toContain('assets,fixed_assets,1650.50');
    expect(csv.body).toContain('assets,accumulated_depreciation,200.00');
    expect(csv.body).toContain('assets,fixed_assets_net,1450.50');
    const pdf = await managerInject({ method: 'GET', url: `/api/v1/reports/balance-sheet.pdf?location_id=${location}&as_of=2026-03-15` });
    expect(pdf.statusCode).toBe(200);
    const pdfText = pdf.rawPayload.toString('latin1');
    expect(pdfText).toContain('Accumulated depreciation');
    expect(pdfText).toContain('Fixed assets, net');
  });

  it('matches bank statement lines to bank journal entries with append-only records', async () => {
    if (!app || !db) throw new Error('Accounting completion test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'accounting-admin@example.test', password } });
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const adminInject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };
    const location: string = login.json().active_location_id;
    const managerInject = await loginAs('accounting-manager@example.test');
    const counterInject = await loginAs('accounting-counter@example.test');
    const orgId = (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(database)).rows[0]?.id;
    if (!orgId) throw new Error('Organization missing');

    const account = await managerInject({ method: 'POST', url: `/api/v1/reports/bank-accounts?location_id=${location}`, payload: { name: 'Checking', account_reference: '1001' } });
    expect(account.statusCode).toBe(201);
    const accountId: string = account.json().id;
    const makeEntry = async (amount: string, note: string) => {
      const entry = await managerInject({ method: 'POST', url: '/api/v1/reports/manual-entries', payload: {
        location_id: location, entry_date: '2026-04-01', note,
        lines: [{ account_code: 'bank', debit: amount, credit: '0' }, { account_code: 'owner_equity', debit: '0', credit: amount }],
      } });
      expect(entry.statusCode).toBe(201);
      return entry.json().id as string;
    };
    const entry50 = await makeEntry('50.00', 'Owner bank deposit');
    const entry30 = await makeEntry('30.00', 'Smaller deposit');
    const linesUrl = `/api/v1/reports/bank-statement-lines?location_id=${location}`;

    // Empty state lists open bank entries ready to match.
    const before = await managerInject({ method: 'GET', url: linesUrl });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({ location_id: location, lines: [] });
    expect(before.json().open_entries.map((entry: { journal_entry_id: string }) => entry.journal_entry_id)).toEqual(expect.arrayContaining([entry50, entry30]));

    // Validation, permissions, voided account rejection, and audit rows.
    expect((await counterInject({ method: 'POST', url: linesUrl, payload: { account_id: accountId, line_date: '2026-04-02', description: 'Deposit', amount: '50.00' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: linesUrl, payload: { account_id: accountId, line_date: '2026-04-02', description: 'Deposit', amount: '0.00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: linesUrl, payload: { account_id: accountId, line_date: '2026-02-30', description: 'Deposit', amount: '50.00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: linesUrl, payload: { account_id: '00000000-0000-4000-8000-000000000000', line_date: '2026-04-02', description: 'Deposit', amount: '50.00' } })).statusCode).toBe(404);
    const added = await managerInject({ method: 'POST', url: linesUrl, payload: { account_id: accountId, line_date: '2026-04-02', description: 'Customer deposit', amount: '50.00', reference: 'DEP-1' } });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({ account_id: accountId, account_name: 'Checking', line_date: '2026-04-02', amount: '50.00', matched: false, voided: false });
    const lineId: string = added.json().id;
    const addedSecond = await managerInject({ method: 'POST', url: linesUrl, payload: { account_id: accountId, line_date: '2026-04-03', description: 'Second deposit', amount: '50.00' } });
    expect(addedSecond.statusCode).toBe(201);
    const secondLineId: string = addedSecond.json().id;

    // Amounts must equal the bank line on the journal entry.
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${lineId}/match`, payload: { journal_entry_id: entry30 } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${lineId}/match`, payload: { journal_entry_id: '00000000-0000-4000-8000-000000000000' } })).statusCode).toBe(404);
    expect((await counterInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${lineId}/match`, payload: { journal_entry_id: entry50 } })).statusCode).toBe(403);
    const matched = await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${lineId}/match`, payload: { journal_entry_id: entry50 } });
    expect(matched.statusCode).toBe(201);
    expect(matched.json()).toMatchObject({ line_id: lineId, journal_entry_id: entry50, entry_date: '2026-04-01', voided: false });
    const matchId: string = matched.json().id;

    // One active match per line and per entry.
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${lineId}/match`, payload: { journal_entry_id: entry30 } })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${secondLineId}/match`, payload: { journal_entry_id: entry50 } })).statusCode).toBe(409);

    const matchedList = await managerInject({ method: 'GET', url: linesUrl });
    expect(matchedList.json().lines.find((line: { id: string }) => line.id === lineId)).toMatchObject({
      matched: true, match_id: matchId, journal_entry_id: entry50, entry_date: '2026-04-01', entry_note: 'Owner bank deposit',
    });
    expect(matchedList.json().open_entries.map((entry: { journal_entry_id: string }) => entry.journal_entry_id)).not.toContain(entry50);

    // A matched line cannot be voided until it is unmatched.
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${lineId}/void`, payload: { reason: 'Wrong' } })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-line-matches/${matchId}/void`, payload: { reason: '   ' } })).statusCode).toBe(400);
    const unmatched = await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-line-matches/${matchId}/void`, payload: { reason: 'Wrong deposit' } });
    expect(unmatched.statusCode).toBe(201);
    expect(unmatched.json()).toMatchObject({ id: matchId, voided: true, void_reason: 'Wrong deposit' });
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-line-matches/${matchId}/void`, payload: { reason: 'Again' } })).statusCode).toBe(409);

    // Unmatching frees both sides for reuse, and voiding a line blocks later matching.
    const rematched = await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${lineId}/match`, payload: { journal_entry_id: entry50 } });
    expect(rematched.statusCode).toBe(201);
    const voidedLine = await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${secondLineId}/void`, payload: { reason: 'Duplicate' } });
    expect(voidedLine.statusCode).toBe(201);
    expect(voidedLine.json()).toMatchObject({ id: secondLineId, voided: true, void_reason: 'Duplicate' });
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${secondLineId}/match`, payload: { journal_entry_id: entry30 } })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${secondLineId}/void`, payload: { reason: 'Again' } })).statusCode).toBe(409);

    // Direct database guards: records are immutable and bad matches are rejected.
    await expect(sql`UPDATE bank_statement_lines SET description='Changed' WHERE id=${lineId}`.execute(database)).rejects.toThrow();
    await expect(sql`UPDATE bank_statement_line_matches SET matched_by=NULL WHERE id=${matchId}`.execute(database)).rejects.toThrow();
    await expect(sql`INSERT INTO bank_statement_line_matches(organization_id, location_id, line_id, journal_entry_id)
      VALUES (${orgId}, ${location}, ${secondLineId}, ${entry30})`.execute(database)).rejects.toThrow();

    const audit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type IN ('bank_statement_line','bank_statement_line_match') AND location_id=${location} ORDER BY created_at`.execute(database);
    expect(audit.rows.map(row => row.action)).toEqual(expect.arrayContaining([
      'bank_statement_line.create', 'bank_statement_line.match', 'bank_statement_line.unmatch', 'bank_statement_line.void',
    ]));

    // The untouched admin route still works for reads.
    expect((await adminInject({ method: 'GET', url: linesUrl })).statusCode).toBe(200);
  });

  it('converts e-commerce revenue with manual exchange rates and shows missing-rate warnings', async () => {
    if (!app || !db) throw new Error('Accounting completion test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'accounting-admin@example.test', password } });
    const location: string = login.json().active_location_id;
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };
    const managerInject = await loginAs('accounting-manager@example.test');
    const counterInject = await loginAs('accounting-counter@example.test');
    const orgId = (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(database)).rows[0]?.id;
    if (!orgId) throw new Error('Organization missing');

    const makeOrder = async (source: string, externalId: string, currency: string, total: string, shippedAt: string) => {
      await sql`INSERT INTO online_orders(organization_id, location_id, source, external_id, status, customer_name, currency_code, total, received_at, shipped_at)
        VALUES (${orgId}, ${location}, ${source}, ${externalId}, 'shipped', 'Online buyer', ${currency}, ${total}::numeric, ${shippedAt}::timestamptz, ${shippedAt}::timestamptz)`.execute(database);
    };
    await makeOrder('shopstore', 'FX-1', 'EUR', '10.00', '2026-02-01 12:00:00');
    await makeOrder('shopstore', 'FX-2', 'EUR', '20.00', '2026-03-01 12:00:00');
    await makeOrder('shopstore', 'FX-3', 'GBP', '7.00', '2026-02-01 12:00:00');
    await makeOrder('shopstore', 'FX-4', 'USD', '5.00', '2026-02-02 12:00:00');

    const settingsUrl = `/api/v1/reports/currency-settings?location_id=${location}`;
    const ratesUrl = `/api/v1/reports/exchange-rates?location_id=${location}`;
    const initial = await managerInject({ method: 'GET', url: settingsUrl });
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toMatchObject({ location_id: location, base_currency: 'USD' });
    expect((await counterInject({ method: 'PUT', url: settingsUrl, payload: { base_currency: 'EUR' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'PUT', url: settingsUrl, payload: { base_currency: 'usd' } })).statusCode).toBe(400);
    expect((await counterInject({ method: 'POST', url: ratesUrl, payload: { currency_code: 'EUR', rate_to_base: '1.10', effective_date: '2026-01-01' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: ratesUrl, payload: { currency_code: 'USD', rate_to_base: '1.00', effective_date: '2026-01-01' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: ratesUrl, payload: { currency_code: 'EUR', rate_to_base: '0', effective_date: '2026-01-01' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: ratesUrl, payload: { currency_code: 'EUR', rate_to_base: '1.10', effective_date: '2026-02-30' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: ratesUrl, payload: { currency_code: 'EUR', rate_to_base: '1.10', effective_date: '2026-01-01' } })).statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: ratesUrl, payload: { currency_code: 'EUR', rate_to_base: '1.20', effective_date: '2026-02-15' } })).statusCode).toBe(201);
    const listedRates = await managerInject({ method: 'GET', url: ratesUrl });
    expect(listedRates.json().rates.map((rate: { rate_to_base: string }) => rate.rate_to_base)).toEqual(['1.1000000000', '1.2000000000']);

    const reportUrl = `/api/v1/reports/ecommerce-revenue?location_id=${location}&from=2026-02-01&to=2026-03-31`;
    const report = await managerInject({ method: 'GET', url: reportUrl });
    expect(report.statusCode).toBe(200);
    expect(report.json()).toMatchObject({ base_currency: 'USD', converted_net_revenue_base: '40.00', missing_rate_count: 1 });
    expect(report.json().by_currency).toEqual([
      { currency_code: 'EUR', order_count: 2, gross_revenue: '30.00', returned_count: 0, returned_revenue: '0.00', net_revenue: '30.00' },
      { currency_code: 'GBP', order_count: 1, gross_revenue: '7.00', returned_count: 0, returned_revenue: '0.00', net_revenue: '7.00' },
      { currency_code: 'USD', order_count: 1, gross_revenue: '5.00', returned_count: 0, returned_revenue: '0.00', net_revenue: '5.00' },
    ]);
    expect(report.json().converted_by_currency).toEqual([
      { currency_code: 'EUR', converted_order_count: 2, gross_revenue_base: '35.00', converted_returned_count: 0, returned_revenue_base: '0.00', net_revenue_base: '35.00', missing_rate_count: 0 },
      { currency_code: 'GBP', converted_order_count: 0, gross_revenue_base: '0.00', converted_returned_count: 0, returned_revenue_base: '0.00', net_revenue_base: '0.00', missing_rate_count: 1 },
      { currency_code: 'USD', converted_order_count: 1, gross_revenue_base: '5.00', converted_returned_count: 0, returned_revenue_base: '0.00', net_revenue_base: '5.00', missing_rate_count: 0 },
    ]);
    expect(report.json().warnings).toHaveLength(1);
    expect(report.json().warnings[0]).toContain('GBP');
    expect(report.json().warnings[0]).toContain('2026-02-01');

    // Changing the location base currency changes which orders convert.
    const saved = await managerInject({ method: 'PUT', url: settingsUrl, payload: { base_currency: 'EUR' } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ base_currency: 'EUR' });
    const afterSwitch = await managerInject({ method: 'GET', url: reportUrl });
    expect(afterSwitch.json()).toMatchObject({ base_currency: 'EUR', converted_net_revenue_base: '30.00' });
    const converted = afterSwitch.json().converted_by_currency as { currency_code: string; converted_order_count: number; missing_rate_count: number }[];
    expect(converted.find(row => row.currency_code === 'EUR')).toMatchObject({ converted_order_count: 2, missing_rate_count: 0 });
    expect(converted.find(row => row.currency_code === 'USD')).toMatchObject({ converted_order_count: 0, missing_rate_count: 1 });

    // CSV and PDF include converted lines and warnings; rates stay immutable.
    const csv = await managerInject({ method: 'GET', url: `/api/v1/reports/ecommerce-revenue.csv?location_id=${location}&from=2026-02-01&to=2026-03-31` });
    expect(csv.body).toContain('CONVERTED_TOTAL,EUR,,,,,30.00');
    expect(csv.body).toContain('WARNING,');
    const pdf = await managerInject({ method: 'GET', url: `/api/v1/reports/ecommerce-revenue.pdf?location_id=${location}&from=2026-02-01&to=2026-03-31` });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.rawPayload.toString('latin1')).toContain('Converted totals');
    await expect(sql`UPDATE currency_exchange_rates SET rate_to_base=2 WHERE location_id=${location}`.execute(database)).rejects.toThrow();

    const rateAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE location_id=${location} AND entity_type IN ('location_currency_setting','currency_exchange_rate') ORDER BY created_at`.execute(database);
    expect(rateAudit.rows.map(row => row.action)).toEqual(expect.arrayContaining(['currency_setting.update', 'currency_exchange_rate.create']));
  });

  it('saves tax form layouts, renders them in the print packet, and records e-filing submissions', async () => {
    if (!app || !db) throw new Error('Accounting completion test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'accounting-admin@example.test', password } });
    const location: string = login.json().active_location_id;
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };
    const managerInject = await loginAs('accounting-manager@example.test');
    const counterInject = await loginAs('accounting-counter@example.test');
    const orgId = (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(database)).rows[0]?.id;
    if (!orgId) throw new Error('Organization missing');

    // Insert a frozen invoice tax snapshot for May 2026 in the isolated test database.
    const invoice = (await sql<{ id: string }>`INSERT INTO invoices
      (organization_id, location_id, number, customer_name, customer_tax_exempt, location_name, subtotal, tax_total, total, created_at)
      VALUES (${orgId}, ${location}, 7301, 'Tax customer', false, 'Test location', 100, 7, 107,
        timestamp '2026-05-10 12:00:00') RETURNING id`.execute(database)).rows[0];
    if (!invoice) throw new Error('Missing tax invoice');
    await sql`INSERT INTO invoice_tax_lines(organization_id, location_id, invoice_id, jurisdiction_level, jurisdiction_name, rate, taxable_amount, tax_amount)
      VALUES (${orgId}, ${location}, ${invoice.id}, 'state', 'Test State', 0.070000, 100, 7)`.execute(database);

    const period = 'from=2026-05-01&to=2026-05-31';
    const layoutsUrl = `/api/v1/reports/tax-form-layouts?location_id=${location}`;
    const printUrl = `/api/v1/reports/tax-filings/print?location_id=${location}&${period}`;
    const filingsUrl = `/api/v1/reports/tax-filings?location_id=${location}&${period}`;

    // Without a layout, the packet keeps the standard form.
    const standardPacket = await managerInject({ method: 'GET', url: printUrl });
    expect(standardPacket.statusCode).toBe(200);
    expect(standardPacket.body).toContain('SALES TAX FILING FORM');
    expect(standardPacket.body).not.toContain('Custom State Return');
    const filings = await managerInject({ method: 'GET', url: filingsUrl });
    expect(filings.json().forms).toEqual([
      expect.objectContaining({ jurisdiction_level: 'state', jurisdiction_name: 'Test State', rate: '0.070000', tax_collected: '7.00' }),
    ]);
    expect(filings.json().forms[0].layout).toBeUndefined();

    // Layout validation and permissions.
    const layoutBody = {
      jurisdiction_level: 'state', jurisdiction_name: 'Test State', form_title: 'Custom State Return',
      form_number: 'ST-100', account_reference: 'ACCT-9',
      fields: [
        { label: 'Period', source: 'filing_period' },
        { label: 'Taxable sales', source: 'taxable_base' },
        { label: 'Tax due', source: 'tax_collected' },
      ],
      footer_text: 'Custom filing footer',
    };
    expect((await counterInject({ method: 'PUT', url: layoutsUrl, payload: layoutBody })).statusCode).toBe(403);
    expect((await managerInject({ method: 'PUT', url: layoutsUrl, payload: { ...layoutBody, fields: [] } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'PUT', url: layoutsUrl, payload: { ...layoutBody, fields: [{ label: 'A', source: 'not_a_field' }] } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'PUT', url: layoutsUrl, payload: { ...layoutBody, fields: [{ label: 'A', source: 'rate' }, { label: 'B', source: 'rate' }] } })).statusCode).toBe(400);
    const savedLayout = await managerInject({ method: 'PUT', url: layoutsUrl, payload: layoutBody });
    expect(savedLayout.statusCode).toBe(200);
    expect(savedLayout.json()).toMatchObject({ jurisdiction_name: 'Test State', form_title: 'Custom State Return', form_number: 'ST-100', fields: layoutBody.fields });

    const configuredFilings = await managerInject({ method: 'GET', url: filingsUrl });
    expect(configuredFilings.json().forms[0].layout).toMatchObject({ form_title: 'Custom State Return' });
    const customPacket = await managerInject({ method: 'GET', url: printUrl });
    expect(customPacket.statusCode).toBe(200);
    for (const text of ['Custom State Return', 'ST-100', 'ACCT-9', 'Period', '2026-05-01 to 2026-05-31', 'Taxable sales', '100.00', 'Tax due', '7.00', 'Custom filing footer']) {
      expect(customPacket.body).toContain(text);
    }

    const submissionsUrl = `/api/v1/reports/tax-filings/submissions?location_id=${location}`;
    const empty = await managerInject({ method: 'GET', url: submissionsUrl });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ location_id: location, submissions: [] });
    expect(empty.json().notes.join(' ')).toContain('not an official government');

    const submissionBody = { from: '2026-05-01', to: '2026-05-31', jurisdiction_level: 'state', jurisdiction_name: 'Test State', rate: '0.07' };
    expect((await counterInject({ method: 'POST', url: submissionsUrl, payload: submissionBody })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: submissionsUrl, payload: { ...submissionBody, jurisdiction_name: 'Other State' } })).statusCode).toBe(404);
    expect((await managerInject({ method: 'POST', url: submissionsUrl, payload: { ...submissionBody, from: '2026-05-31', to: '2026-05-01' } })).statusCode).toBe(400);
    const created = await managerInject({ method: 'POST', url: submissionsUrl, payload: submissionBody });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({
      location_id: location, jurisdiction_level: 'state', jurisdiction_name: 'Test State', rate: '0.070000',
      filing_from: '2026-05-01', filing_to: '2026-05-31', status: 'draft', reference: null,
    });
    expect(created.json().events).toHaveLength(1);
    expect(created.json().events[0]).toMatchObject({ status: 'draft' });
    const submissionId: string = created.json().id;

    // Export is a plain JSON snapshot with the computed form and disclaimer.
    const exported = await managerInject({ method: 'GET', url: `/api/v1/reports/tax-filings/submissions/${submissionId}/export` });
    expect(exported.statusCode).toBe(200);
    expect(exported.headers['content-type']).toContain('application/json');
    expect(String(exported.headers['content-disposition'])).toContain(`tax-filing-submission-${submissionId}.json`);
    const exportJson = JSON.parse(exported.body);
    expect(exportJson).toMatchObject({ id: submissionId, status: 'draft', export: { kind: 'shopbear_tax_filing_submission', jurisdiction_name: 'Test State', filing_from: '2026-05-01', filing_to: '2026-05-31' } });
    expect(exportJson.export.disclaimer).toContain('not an official government e-filing format');
    expect(exportJson.export.form.tax_collected).toBe('7.00');
    expect(exportJson.export.layout.form_title).toBe('Custom State Return');

    // Status moves only draft -> submitted -> accepted/rejected.
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/tax-filings/submissions/${submissionId}/events`, payload: { status: 'accepted' } })).statusCode).toBe(409);
    expect((await counterInject({ method: 'POST', url: `/api/v1/reports/tax-filings/submissions/${submissionId}/events`, payload: { status: 'submitted' } })).statusCode).toBe(403);
    const submitted = await managerInject({ method: 'POST', url: `/api/v1/reports/tax-filings/submissions/${submissionId}/events`, payload: { status: 'submitted', reference: 'EFILE-1' } });
    expect(submitted.statusCode).toBe(201);
    expect(submitted.json()).toMatchObject({ status: 'submitted', reference: 'EFILE-1' });
    expect(submitted.json().events).toHaveLength(2);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/tax-filings/submissions/${submissionId}/events`, payload: { status: 'submitted' } })).statusCode).toBe(409);
    const accepted = await managerInject({ method: 'POST', url: `/api/v1/reports/tax-filings/submissions/${submissionId}/events`, payload: { status: 'accepted', note: 'Confirmed by authority' } });
    expect(accepted.statusCode).toBe(201);
    expect(accepted.json()).toMatchObject({ status: 'accepted' });
    expect(accepted.json().events).toHaveLength(3);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/tax-filings/submissions/${submissionId}/events`, payload: { status: 'rejected' } })).statusCode).toBe(409);

    const listed = await managerInject({ method: 'GET', url: submissionsUrl });
    expect(listed.json().submissions).toHaveLength(1);
    expect(listed.json().submissions[0]).toMatchObject({ id: submissionId, status: 'accepted' });

    // Direct database guards: submissions and their events are immutable.
    await expect(sql`UPDATE tax_filing_submissions SET payload='{}'::jsonb WHERE id=${submissionId}`.execute(database)).rejects.toThrow();
    await expect(sql`UPDATE tax_filing_submission_events SET note='Changed' WHERE submission_id=${submissionId}`.execute(database)).rejects.toThrow();
    await expect(sql`DELETE FROM tax_filing_submission_events WHERE submission_id=${submissionId}`.execute(database)).rejects.toThrow();

    const audit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE location_id=${location} AND entity_type IN ('tax_form_layout','tax_filing_submission') ORDER BY created_at`.execute(database);
    expect(audit.rows.map(row => row.action)).toEqual(expect.arrayContaining(['tax_form_layout.update', 'tax_filing_submission.create', 'tax_filing_submission.event']));
    expect((await managerInject({ method: 'GET', url: `/api/v1/reports/tax-filings/submissions/00000000-0000-4000-8000-000000000000/export` })).statusCode).toBe(404);
  });
});
