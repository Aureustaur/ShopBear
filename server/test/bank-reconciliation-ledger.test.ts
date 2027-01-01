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
const databaseName = `bank_reconciliation_ledger_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
const password = 'bank-reconciliation-ledger-password';
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

describe('automatic ledger postings for bank reconciliations', () => {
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
    await createFirstAdmin(db, 'Bank Ledger Admin', 'bank-ledger-admin@example.test', password);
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

  it('adjusts ledger bank to statement balances without adding them on top of card sales and corrects voids', async () => {
    if (!app || !db) throw new Error('Bank reconciliation ledger test setup failed');
    const server = app;
    const database = db;
    const login = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const cookie = String(response.headers['set-cookie']).split(';')[0];
      return { response, inject: (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } }) };
    };
    const admin = await login('bank-ledger-admin@example.test');
    const location: string = admin.response.json().active_location_id;
    expect((await admin.inject({ method: 'POST', url: '/api/v1/users', payload: {
      display_name: 'Bank Ledger Manager', email: 'bank-ledger-manager@example.test', password, role: 'Manager', location_id: location,
    } })).statusCode).toBe(201);
    const manager = await login('bank-ledger-manager@example.test');
    const today = (await sql<{ d: string }>`SELECT CURRENT_DATE::text AS d`.execute(database)).rows[0]?.d;
    if (!today) throw new Error('Current date missing');
    const addDays = (date: string, days: number) => {
      const value = new Date(`${date}T00:00:00Z`);
      value.setUTCDate(value.getUTCDate() + days);
      return value.toISOString().slice(0, 10);
    };
    const firstRecDate = addDays(today, -2);

    // One checking account and a POS card sale that posts 30.00 to ledger bank today.
    const accountsUrl = `/api/v1/reports/bank-accounts?location_id=${location}`;
    const reconciliationsUrl = `/api/v1/reports/bank-reconciliations?location_id=${location}`;
    const checking = await manager.inject({ method: 'POST', url: accountsUrl, payload: { name: 'Checking' } });
    expect(checking.statusCode).toBe(201);
    const addReconciliation = async (accountId: string, date: string, balance: string) => {
      const response = await manager.inject({ method: 'POST', url: reconciliationsUrl, payload: {
        account_id: accountId, reconciliation_date: date, statement_balance: balance,
      } });
      expect(response.statusCode).toBe(201);
      return response.json().id as string;
    };
    const firstRec = await addReconciliation(checking.json().id, firstRecDate, '100.00');
    const secondRec = await addReconciliation(checking.json().id, today, '150.00');

    const product = await admin.inject({ method: 'POST', url: '/api/v1/inventory/products', payload: {
      sku: 'BANK-LEDGER-1', name: 'Bank ledger widget', product_type: 'part_bulk', default_sale_price: '30.00', default_cost: '5.0000',
    } });
    expect(product.statusCode).toBe(201);
    const productId: string = product.json().id;
    expect((await admin.inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: {
      location_id: location, product_id: productId, quantity: '5', unit_cost: '5.0000', reason: 'opening',
    } })).statusCode).toBe(201);
    const register = await admin.inject({ method: 'POST', url: '/api/v1/pos/registers', payload: { location_id: location, code: 'BL1', name: 'Bank ledger register' } });
    expect(register.statusCode).toBe(201);
    const session = await admin.inject({ method: 'POST', url: '/api/v1/pos/sessions', payload: {
      location_id: location, register_id: register.json().id, opening_cash: '0.00',
    } });
    expect(session.statusCode).toBe(201);
    const sale = await admin.inject({ method: 'POST', url: '/api/v1/pos/sales', payload: {
      session_id: session.json().id,
      lines: [{ product_id: productId, quantity: '1', unit_price: '30.00' }],
      tenders: [{ type: 'card', amount: '30.00', card_reference: 'CARD-LEDGER-1' }],
    } });
    expect(sale.statusCode).toBe(201);
    const saleId: string = sale.json().id;

    const postingsUrl = '/api/v1/reports/ledger/postings';
    const firstRun = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: today } });
    expect(firstRun.statusCode).toBe(200);
    const firstEntries = firstRun.json().entries as { source_type: string; source_id: string; entry_date: string }[];
    expect(firstEntries.map(entry => `${entry.source_type}:${entry.source_id}`).sort())
      .toEqual([`bank_reconciliation:${firstRec}`, `bank_reconciliation:${secondRec}`, `pos_sale:${saleId}`].sort());
    const recEntry = (id: string) => firstEntries.find(entry => entry.source_type === 'bank_reconciliation' && entry.source_id === id);
    expect(recEntry(firstRec)?.entry_date).toBe(firstRecDate);
    expect(recEntry(secondRec)?.entry_date).toBe(today);

    const org = (await sql<{ organization_id: string }>`SELECT organization_id FROM locations WHERE id=${location}`.execute(database)).rows[0]?.organization_id;
    if (!org) throw new Error('Organization missing');
    const entryLines = async (sourceType: string, sourceId: string) => (await sql<{ account_code: string; debit: string; credit: string }>`
      SELECT l.account_code, l.debit::text AS debit, l.credit::text AS credit
      FROM journal_entries e JOIN journal_lines l ON l.entry_id=e.id AND l.location_id=e.location_id
      WHERE e.organization_id=${org} AND e.location_id=${location} AND e.source_type=${sourceType} AND e.source_id=${sourceId}
      ORDER BY l.account_code`.execute(database)).rows;
    expect(await entryLines('pos_sale', saleId)).toEqual([
      { account_code: 'bank', debit: '30.00', credit: '0.00' },
      { account_code: 'expenses', debit: '5.00', credit: '0.00' },
      { account_code: 'income', debit: '0.00', credit: '30.00' },
      { account_code: 'inventory', debit: '0.00', credit: '5.00' },
    ]);
    // First statement sets bank to 100.00; second statement adds only the 20.00 gap after the 100.00
    // adjustment and the 30.00 card sale already in ledger bank. It does not add 150.00 on top of them.
    expect(await entryLines('bank_reconciliation', firstRec)).toEqual([
      { account_code: 'bank', debit: '100.00', credit: '0.00' },
      { account_code: 'owner_equity', debit: '0.00', credit: '100.00' },
    ]);
    expect(await entryLines('bank_reconciliation', secondRec)).toEqual([
      { account_code: 'bank', debit: '20.00', credit: '0.00' },
      { account_code: 'owner_equity', debit: '0.00', credit: '20.00' },
    ]);

    const trialBalance = (trial: { accounts: { code: string; balance: string }[] }, code: string) =>
      trial.accounts.find(account => account.code === code)?.balance;
    const firstTrial = await manager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}&as_of=${today}` });
    expect(firstTrial.statusCode).toBe(200);
    expect(firstTrial.json()).toMatchObject({ balanced: true });
    expect(trialBalance(firstTrial.json(), 'bank')).toBe('150.00');
    expect(trialBalance(firstTrial.json(), 'owner_equity')).toBe('120.00');

    // Re-running is idempotent, and balance adjustments are not offered as open statement lines.
    const rerun = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: today } });
    expect(rerun.statusCode).toBe(200);
    expect(rerun.json().posted_count).toBe(0);
    const statementLines = await manager.inject({ method: 'GET', url: `/api/v1/reports/bank-statement-lines?location_id=${location}` });
    expect(statementLines.statusCode).toBe(200);
    expect(statementLines.json().open_entries).toEqual([
      expect.objectContaining({ bank_amount: '30.00', entry_date: today, note: 'POS sale' }),
    ]);

    // Voiding the latest statement removes its effect but keeps the 30.00 card sale in ledger bank.
    const voided = await manager.inject({ method: 'POST', url: `/api/v1/reports/bank-reconciliations/${secondRec}/void`,
      payload: { reason: 'Wrong statement amount' } });
    expect(voided.statusCode).toBe(201);
    const voidDate = (await sql<{ d: string }>`SELECT created_at::date::text AS d FROM bank_reconciliation_voids
      WHERE reconciliation_id=${secondRec}`.execute(database)).rows[0]?.d;
    if (!voidDate) throw new Error('Bank reconciliation void missing');
    const voidRun = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: voidDate } });
    expect(voidRun.statusCode).toBe(200);
    const voidEntries = voidRun.json().entries as { source_type: string; source_id: string }[];
    expect(voidEntries.map(entry => entry.source_type)).toEqual(['bank_reconciliation_void']);
    const voidLines = await entryLines('bank_reconciliation_void', voidEntries[0]?.source_id ?? '');
    expect(voidLines).toEqual([
      { account_code: 'bank', debit: '0.00', credit: '20.00' },
      { account_code: 'owner_equity', debit: '20.00', credit: '0.00' },
    ]);
    const finalTrial = await manager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}&as_of=${voidDate}` });
    expect(finalTrial.json()).toMatchObject({ balanced: true });
    // Latest active statement is 100.00, plus the 30.00 card sale dated after it.
    expect(trialBalance(finalTrial.json(), 'bank')).toBe('130.00');
    expect(trialBalance(finalTrial.json(), 'owner_equity')).toBe('100.00');
    const rerunVoid = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: voidDate } });
    expect(rerunVoid.statusCode).toBe(200);
    expect(rerunVoid.json().posted_count).toBe(0);

    // An older statement added after posting does not replace the latest posted statement.
    await addReconciliation(checking.json().id, addDays(firstRecDate, -2), '90.00');
    const backdatedRun = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: voidDate } });
    expect(backdatedRun.statusCode).toBe(200);
    expect(backdatedRun.json().posted_count).toBe(0);
  });
});
