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
const databaseName = `store_credit_ledger_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
const password = 'store-credit-ledger-password';
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

describe('automatic ledger postings for POS store credit', () => {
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
    await createFirstAdmin(db, 'Store Credit Ledger Admin', 'store-credit-ledger-admin@example.test', password);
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

  it('posts store credit issues and redemptions through the existing POS sale and refund entries', async () => {
    if (!app || !db) throw new Error('Store credit ledger test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: {
      email: 'store-credit-ledger-admin@example.test', password,
    } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const location: string = login.json().active_location_id;

    const product = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: {
      sku: 'SC-LEDGER-1', name: 'Store credit widget', product_type: 'part_bulk', default_sale_price: '30.00', default_cost: '5.0000',
    } });
    expect(product.statusCode).toBe(201);
    const productId: string = product.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: {
      location_id: location, product_id: productId, quantity: '5', unit_cost: '5.0000', reason: 'opening',
    } })).statusCode).toBe(201);
    const register = await inject({ method: 'POST', url: '/api/v1/pos/registers', payload: { location_id: location, code: 'SC1', name: 'Store credit register' } });
    expect(register.statusCode).toBe(201);
    const session = await inject({ method: 'POST', url: '/api/v1/pos/sessions', payload: {
      location_id: location, register_id: register.json().id, opening_cash: '0.00',
    } });
    expect(session.statusCode).toBe(201);
    const sessionId: string = session.json().id;

    // Sale 1 paid in cash, then refunded to store credit.
    const sale1 = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: {
      session_id: sessionId, lines: [{ product_id: productId, quantity: '1', unit_price: '30.00' }], tenders: [{ type: 'cash', amount: '30.00' }],
    } });
    expect(sale1.statusCode).toBe(201);
    const refund = await inject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds`, payload: {
      session_id: sessionId,
      lines: [{ sale_line_id: sale1.json().lines[0].id, quantity: '1', disposition: 'restock', amount: '30.00' }],
      tender: { type: 'store_credit', amount: '30.00' },
    } });
    expect(refund.statusCode).toBe(201);
    const creditCode: string = refund.json().store_credit_code;

    // Sale 2 redeems part of the store credit with cash for the rest.
    const sale2 = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: {
      session_id: sessionId, lines: [{ product_id: productId, quantity: '1', unit_price: '30.00' }],
      tenders: [{ type: 'store_credit', amount: '20.00', store_credit_code: creditCode }, { type: 'cash', amount: '10.00' }],
    } });
    expect(sale2.statusCode).toBe(201);

    const postings = await inject({ method: 'POST', url: '/api/v1/reports/ledger/postings', payload: { location_id: location } });
    expect(postings.statusCode).toBe(200);
    const throughDate = postings.json().through_date as string;
    const entries = postings.json().entries as { source_type: string; source_id: string }[];
    expect(entries.map(entry => `${entry.source_type}:${entry.source_id}`).sort()).toEqual([
      `pos_sale:${sale1.json().id}`,
      `pos_sale:${sale2.json().id}`,
      `pos_refund:${refund.json().id}`,
    ].sort());
    expect(entries.some(entry => entry.source_type.includes('store_credit'))).toBe(false);

    const org = (await sql<{ organization_id: string }>`SELECT organization_id FROM locations WHERE id=${location}`.execute(database)).rows[0]?.organization_id;
    if (!org) throw new Error('Organization missing');
    const entryLines = async (sourceType: string, sourceId: string) => (await sql<{ account_code: string; debit: string; credit: string }>`
      SELECT l.account_code, l.debit::text AS debit, l.credit::text AS credit
      FROM journal_entries e JOIN journal_lines l ON l.entry_id=e.id AND l.location_id=e.location_id
      WHERE e.organization_id=${org} AND e.location_id=${location} AND e.source_type=${sourceType} AND e.source_id=${sourceId}
      ORDER BY l.account_code`.execute(database)).rows;

    expect(await entryLines('pos_refund', refund.json().id)).toEqual([
      { account_code: 'expenses', debit: '0.00', credit: '5.00' },
      { account_code: 'income', debit: '30.00', credit: '0.00' },
      { account_code: 'inventory', debit: '5.00', credit: '0.00' },
      { account_code: 'store_credit', debit: '0.00', credit: '30.00' },
    ]);
    expect(await entryLines('pos_sale', sale2.json().id)).toEqual([
      { account_code: 'cash', debit: '10.00', credit: '0.00' },
      { account_code: 'expenses', debit: '5.00', credit: '0.00' },
      { account_code: 'income', debit: '0.00', credit: '30.00' },
      { account_code: 'inventory', debit: '0.00', credit: '5.00' },
      { account_code: 'store_credit', debit: '20.00', credit: '0.00' },
    ]);

    const trial = await inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}&as_of=${throughDate}` });
    expect(trial.statusCode).toBe(200);
    expect(trial.json()).toMatchObject({ balanced: true });
    const storeCredit = (trial.json().accounts as { code: string; balance: string }[]).find(account => account.code === 'store_credit');
    expect(storeCredit?.balance).toBe('10.00');
    const creditBalance = (await sql<{ balance: string }>`SELECT balance::text FROM store_credits
      WHERE organization_id=${org} AND location_id=${location} AND code=${creditCode}`.execute(database)).rows[0]?.balance;
    expect(creditBalance).toBe('10.00');
  });
});
