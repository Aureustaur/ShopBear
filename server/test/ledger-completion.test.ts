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
const databaseName = `ledger_completion_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
const password = 'ledger-completion-test-password';
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

describe('automatic ledger postings for fixed assets, online orders, and expense edits', () => {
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
    await createFirstAdmin(db, 'Ledger Completion Admin', 'ledger-completion-admin@example.test', password);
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

  it('posts fixed assets, online orders, and expense edits without double counting', async () => {
    if (!app || !db) throw new Error('Ledger completion test setup failed');
    const server = app;
    const database = db;
    const login = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const cookie = String(response.headers['set-cookie']).split(';')[0];
      return { response, inject: (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } }) };
    };
    const admin = await login('ledger-completion-admin@example.test');
    const location: string = admin.response.json().active_location_id;
    const adminId = (await sql<{ id: string }>`SELECT id FROM users WHERE email='ledger-completion-admin@example.test'`.execute(database)).rows[0]?.id;
    const org = (await sql<{ organization_id: string }>`SELECT organization_id FROM locations WHERE id=${location}`.execute(database)).rows[0]?.organization_id;
    if (!adminId || !org) throw new Error('Missing seeded admin or organization');
    expect((await admin.inject({ method: 'POST', url: '/api/v1/users', payload: {
      display_name: 'Ledger Completion Manager', email: 'ledger-completion-manager@example.test', password, role: 'Manager', location_id: location,
    } })).statusCode).toBe(201);
    const manager = await login('ledger-completion-manager@example.test');

    const assetsUrl = `/api/v1/reports/fixed-assets?location_id=${location}`;
    const van = await manager.inject({ method: 'POST', url: assetsUrl, payload: {
      acquired_date: '2026-01-15', name: 'Delivery van', cost: '1200.00', salvage_value: '0.00', useful_life_months: 12,
    } });
    expect(van.statusCode).toBe(201);
    const vanId: string = van.json().id;
    expect((await manager.inject({ method: 'POST', url: `/api/v1/reports/fixed-assets/${vanId}/dispose`, payload: {
      disposal_date: '2026-03-20', proceeds: '100.00', reason: 'Sold to staff',
    } })).statusCode).toBe(201);
    const lift = await manager.inject({ method: 'POST', url: assetsUrl, payload: {
      acquired_date: '2026-02-01', name: 'Lift', cost: '500.00', useful_life_months: 10,
    } });
    expect(lift.statusCode).toBe(201);

    const product = (await sql<{ id: string }>`INSERT INTO products(organization_id, sku, name, product_type, default_sale_price, default_cost)
      VALUES (${org}, 'LGC-1', 'Online widget', 'part_bulk', 50, 40) RETURNING id`.execute(database)).rows[0];
    if (!product) throw new Error('Product missing');
    const makeOrder = async (externalId: string, total: string, shippedAt: string) => {
      const order = (await sql<{ id: string }>`INSERT INTO online_orders(organization_id, location_id, source, external_id, status, customer_name,
          currency_code, total, received_at, shipped_at, created_at, updated_at)
        VALUES (${org}, ${location}, 'web', ${externalId}, 'shipped', 'Online Customer', 'USD', ${total}::numeric,
          ${shippedAt}::timestamptz, ${shippedAt}::timestamptz, ${shippedAt}::timestamptz, ${shippedAt}::timestamptz) RETURNING id`.execute(database)).rows[0];
      if (!order) throw new Error('Online order missing');
      await sql`INSERT INTO online_order_lines(organization_id, location_id, order_id, line_no, product_id, product_name, product_sku,
          quantity, unit_price, line_total, created_at)
        VALUES (${org}, ${location}, ${order.id}, 1, ${product.id}, 'Online widget', 'LGC-1', 1, ${total}::numeric, ${total}::numeric, ${shippedAt}::timestamptz)`.execute(database);
      return order.id;
    };
    const returnedOrderId = await makeOrder('LGC-ORDER-1', '150.00', '2026-03-10 12:00:00+00');
    await sql`INSERT INTO inventory_movements(organization_id, location_id, product_id, movement_type, quantity_delta, unit_cost,
        reference_type, reference_id, created_at)
      VALUES (${org}, ${location}, ${product.id}, 'online_sale', -3, 40.00, 'online_order', ${returnedOrderId}, '2026-03-10 12:00:00+00')`.execute(database);
    const returnRow = (await sql<{ id: string }>`INSERT INTO online_order_returns(organization_id, location_id, order_id, note, restocked, actor_type, created_at)
      VALUES (${org}, ${location}, ${returnedOrderId}, 'Customer return', true, 'user', '2026-03-25 12:00:00+00') RETURNING id`.execute(database)).rows[0];
    if (!returnRow) throw new Error('Online order return missing');
    await sql`INSERT INTO inventory_movements(organization_id, location_id, product_id, movement_type, quantity_delta, unit_cost,
        source_unit_cost, reference_type, reference_id, created_at)
      VALUES (${org}, ${location}, ${product.id}, 'online_return', 3, 40.00, 40.00, 'online_order', ${returnedOrderId}, '2026-03-25 12:00:00+00')`.execute(database);
    const keptOrderId = await makeOrder('LGC-ORDER-2', '80.00', '2026-03-12 12:00:00+00');
    await sql`INSERT INTO inventory_movements(organization_id, location_id, product_id, movement_type, quantity_delta, unit_cost,
        reference_type, reference_id, created_at)
      VALUES (${org}, ${location}, ${product.id}, 'online_sale', -1, 20.00, 'online_order', ${keptOrderId}, '2026-03-12 12:00:00+00')`.execute(database);

    const postedExpense = (await sql<{ id: string }>`INSERT INTO expenses(organization_id, location_id, expense_date, category, description, amount, created_by)
      VALUES (${org}, ${location}, '2026-03-05', 'supplies', 'Posted supplies', 25.00, ${adminId}) RETURNING id`.execute(database)).rows[0];
    const editedBeforePosting = (await sql<{ id: string }>`INSERT INTO expenses(organization_id, location_id, expense_date, category, description, amount, created_by)
      VALUES (${org}, ${location}, '2026-03-06', 'supplies', 'Edited before posting', 10.00, ${adminId}) RETURNING id`.execute(database)).rows[0];
    if (!postedExpense || !editedBeforePosting) throw new Error('Expense missing');
    await sql`UPDATE expenses SET amount=14.00 WHERE organization_id=${org} AND id=${editedBeforePosting.id}`.execute(database);

    const postingsUrl = '/api/v1/reports/ledger/postings';
    const firstRun = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: '2026-03-31' } });
    expect(firstRun.statusCode).toBe(200);
    const firstEntries = firstRun.json().entries as { source_type: string; source_id: string; entry_date: string }[];
    const postedSources = firstEntries.map(entry => `${entry.source_type}:${entry.source_id}`);
    expect(postedSources).toContain(`fixed_asset:${vanId}`);
    expect(postedSources).toContain(`fixed_asset:${lift.json().id}`);
    expect(postedSources).toContain(`fixed_asset_depreciation:${vanId}:1`);
    expect(postedSources).toContain(`fixed_asset_depreciation:${vanId}:2`);
    expect(postedSources).toContain(`fixed_asset_depreciation:${lift.json().id}:1`);
    expect(postedSources).toContain(`online_order_sale:${returnedOrderId}`);
    expect(postedSources).toContain(`online_order_sale:${keptOrderId}`);
    expect(postedSources).toContain(`online_order_return:${returnRow.id}`);
    expect(postedSources).toContain(`expense:${postedExpense.id}`);
    expect(postedSources).toContain(`expense:${editedBeforePosting.id}`);
    expect(postedSources.some(source => source.startsWith('expense_edit:'))).toBe(false);
    expect(firstEntries.find(entry => entry.source_type === 'fixed_asset_depreciation' && entry.source_id === `${vanId}:1`)?.entry_date).toBe('2026-02-01');
    expect(firstEntries.find(entry => entry.source_type === 'fixed_asset_depreciation' && entry.source_id === `${vanId}:2`)?.entry_date).toBe('2026-03-01');

    const firstTrial = await manager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}&as_of=2026-03-31` });
    expect(firstTrial.statusCode).toBe(200);
    expect(firstTrial.json()).toMatchObject({ balanced: true });
    const balance = (trial: { accounts: { code: string; balance: string }[] }, code: string) => trial.accounts.find(account => account.code === code)?.balance;
    expect(balance(firstTrial.json(), 'fixed_assets')).toBe('450.00');
    expect(balance(firstTrial.json(), 'owner_equity')).toBe('1700.00');
    expect(balance(firstTrial.json(), 'income')).toBe('80.00');
    expect(balance(firstTrial.json(), 'expenses')).toBe('1209.00');
    expect(balance(firstTrial.json(), 'bank')).toBe('80.00');
    expect(balance(firstTrial.json(), 'cash')).toBe('61.00');

    // A later posting run posts the amount change after the base expense entry.
    await sql`UPDATE expenses SET amount=30.00 WHERE organization_id=${org} AND id=${postedExpense.id}`.execute(database);
    const editedAt = (await sql<{ d: string }>`SELECT recorded_at::date::text AS d FROM expense_history
      WHERE expense_id=${postedExpense.id} AND event_type='updated' ORDER BY sequence DESC LIMIT 1`.execute(database)).rows[0]?.d;
    if (!editedAt) throw new Error('Expense edit history missing');

    // A fixed asset acquired, posted, and then voided is reversed by the next run.
    const assetToVoid = await manager.inject({ method: 'POST', url: assetsUrl, payload: {
      acquired_date: '2026-03-01', name: 'Temporary tool', cost: '300.00', useful_life_months: 6,
    } });
    expect(assetToVoid.statusCode).toBe(201);
    const assetToVoidId: string = assetToVoid.json().id;
    const secondRun = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: '2026-03-31' } });
    expect(secondRun.statusCode).toBe(200);
    expect((secondRun.json().entries as { source_type: string; source_id: string }[]).map(entry => `${entry.source_type}:${entry.source_id}`))
      .toContain(`fixed_asset:${assetToVoidId}`);
    expect((await manager.inject({ method: 'POST', url: `/api/v1/reports/fixed-assets/${assetToVoidId}/void`, payload: { reason: 'Returned to supplier' } })).statusCode).toBe(201);
    const voidId = (await sql<{ id: string }>`SELECT id FROM fixed_asset_voids WHERE asset_id=${assetToVoidId}`.execute(database)).rows[0]?.id;
    if (!voidId) throw new Error('Fixed asset void missing');

    const thirdRun = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: editedAt } });
    expect(thirdRun.statusCode).toBe(200);
    const thirdEntries = thirdRun.json().entries as { source_type: string; source_id: string }[];
    const editEntry = thirdEntries.find(entry => entry.source_type === 'expense_edit');
    expect(editEntry?.source_id).toBeTruthy();
    expect(thirdEntries.map(entry => `${entry.source_type}:${entry.source_id}`)).toContain(`fixed_asset_void:${voidId}`);
    const editLines = (await sql<{ account_code: string; debit: string; credit: string }>`SELECT l.account_code, l.debit::text AS debit, l.credit::text AS credit
      FROM journal_entries e JOIN journal_lines l ON l.entry_id=e.id AND l.location_id=e.location_id
      WHERE e.organization_id=${org} AND e.location_id=${location} AND e.source_type='expense_edit' AND e.source_id=${editEntry?.source_id ?? ''}
      ORDER BY l.id`.execute(database)).rows;
    expect(editLines).toHaveLength(2);
    expect(editLines).toEqual(expect.arrayContaining([
      { account_code: 'expenses', debit: '5.00', credit: '0.00' },
      { account_code: 'cash', debit: '0.00', credit: '5.00' },
    ]));
    const voidLines = (await sql<{ account_code: string; debit: string; credit: string }>`SELECT l.account_code, l.debit::text AS debit, l.credit::text AS credit
      FROM journal_entries e JOIN journal_lines l ON l.entry_id=e.id AND l.location_id=e.location_id
      WHERE e.organization_id=${org} AND e.location_id=${location} AND e.source_type='fixed_asset_void' AND e.source_id=${voidId}
      ORDER BY l.id`.execute(database)).rows;
    expect(voidLines).toEqual(expect.arrayContaining([
      expect.objectContaining({ account_code: 'owner_equity', debit: '300.00', credit: '0.00' }),
      expect.objectContaining({ account_code: 'fixed_assets', debit: '0.00', credit: '300.00' }),
    ]));

    // Re-running the third date is idempotent and the trial balance stays balanced.
    const rerun = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: editedAt } });
    expect(rerun.statusCode).toBe(200);
    expect(rerun.json().posted_count).toBe(0);
    const finalTrial = await manager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}&as_of=${editedAt}` });
    expect(finalTrial.statusCode).toBe(200);
    expect(finalTrial.json()).toMatchObject({ balanced: true });
    expect(finalTrial.json().total_debits).toBe(finalTrial.json().total_credits);
    expect(balance(finalTrial.json(), 'fixed_assets')).toBe('0.00');
  });
});
