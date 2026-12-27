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
const databaseName = `manual_accounting_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
const password = 'manual-accounting-test-password';
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

describe('manual accounting entries', () => {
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

  it('records balanced entries, reverses them, and keeps other reports separate', async () => {
    if (!app || !db) throw new Error('Manual accounting test setup failed');
    const server = app;
    const database = db;
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const cookie = String(response.headers['set-cookie']).split(';')[0];
      return { response, inject: (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } }) };
    };
    const admin = await loginAs('accounting-admin@example.test');
    const location: string = admin.response.json().active_location_id;
    const branchResponse = await admin.inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Accounting branch', code: 'ACC' } });
    expect(branchResponse.statusCode).toBe(201);
    const branch: string = branchResponse.json().id;
    for (const [email, role, home] of [
      ['accounting-manager@example.test', 'Manager', location],
      ['accounting-counter@example.test', 'Counter', location],
      ['accounting-branch@example.test', 'Manager', branch],
    ] as const) {
      expect((await admin.inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: email, email, password, role, location_id: home } })).statusCode).toBe(201);
    }
    const manager = await loginAs('accounting-manager@example.test');
    const counter = await loginAs('accounting-counter@example.test');
    const branchManager = await loginAs('accounting-branch@example.test');
    const managerId = (await sql<{ id: string }>`SELECT id FROM users WHERE email='accounting-manager@example.test'`.execute(database)).rows[0]?.id;
    const entriesUrl = `/api/v1/reports/manual-entries?location_id=${location}`;
    const accountsUrl = (asOf: string, loc = location) => `/api/v1/reports/manual-accounts?location_id=${loc}&as_of=${asOf}`;
    const sheetUrl = `/api/v1/reports/balance-sheet?location_id=${location}&as_of=2026-12-31`;
    const pnlUrl = `/api/v1/reports/accrual-pnl?location_id=${location}&from=2026-01-01&to=2026-12-31`;
    const baselineSheet = await manager.inject({ method: 'GET', url: sheetUrl });
    const baselinePnl = await manager.inject({ method: 'GET', url: pnlUrl });
    expect(baselineSheet.statusCode).toBe(200);
    expect(baselinePnl.statusCode).toBe(200);

    const emptyEntries = await manager.inject({ method: 'GET', url: entriesUrl });
    expect(emptyEntries.statusCode).toBe(200);
    expect(emptyEntries.json()).toMatchObject({ location_id: location, entries: [], notes: expect.any(Array) });
    const emptyAccounts = await manager.inject({ method: 'GET', url: accountsUrl('2026-12-31') });
    expect(emptyAccounts.statusCode).toBe(200);
    expect(emptyAccounts.json()).toMatchObject({ location_id: location, as_of: '2026-12-31', notes: expect.any(Array) });
    const codes = ['cash', 'bank', 'invoice_receivables', 'inventory', 'fixed_assets', 'accounts_payable', 'sales_tax_owed', 'customer_deposits', 'store_credit', 'owner_equity', 'income', 'expenses'];
    expect(emptyAccounts.json().accounts.map((row: { code: string }) => row.code).sort()).toEqual([...codes].sort());
    for (const account of emptyAccounts.json().accounts) {
      expect(account).toMatchObject({ name: expect.any(String), type: expect.any(String), debits: '0.00', credits: '0.00', balance: '0.00' });
    }
    expect((await server.inject({ method: 'GET', url: entriesUrl })).statusCode).toBe(401);
    expect((await counter.inject({ method: 'GET', url: entriesUrl })).statusCode).toBe(403);
    expect((await counter.inject({ method: 'GET', url: accountsUrl('2026-12-31') })).statusCode).toBe(403);
    expect((await branchManager.inject({ method: 'GET', url: entriesUrl })).statusCode).toBe(403);
    expect((await branchManager.inject({ method: 'GET', url: accountsUrl('2026-12-31') })).statusCode).toBe(403);
    expect((await manager.inject({ method: 'GET', url: accountsUrl('2026-02-30') })).statusCode).toBe(400);
    expect((await manager.inject({ method: 'GET', url: accountsUrl('0000-01-01') })).statusCode).toBe(400);

    const payload = { location_id: location, entry_date: '2026-04-10', note: 'Owner adds cash', lines: [
      { account_code: 'cash', debit: '100.00' }, { account_code: 'owner_equity', credit: '100.00' },
    ] };
    const addUrl = '/api/v1/reports/manual-entries';
    expect((await counter.inject({ method: 'POST', url: addUrl, payload })).statusCode).toBe(403);
    expect((await branchManager.inject({ method: 'POST', url: addUrl, payload })).statusCode).toBe(403);
    const invalid = [
      { ...payload, entry_date: '2026-02-30' },
      { ...payload, entry_date: '0000-01-01' },
      { ...payload, lines: [] },
      { ...payload, lines: [{ account_code: 'cash', debit: '100.00' }] },
      { ...payload, lines: [{ account_code: 'cash', debit: '100.00' }, { account_code: 'owner_equity', credit: '99.99' }] },
      { ...payload, lines: [{ account_code: 'missing', debit: '100.00' }, { account_code: 'owner_equity', credit: '100.00' }] },
      { ...payload, lines: [{ account_code: 'cash', debit: '-100.00' }, { account_code: 'owner_equity', credit: '100.00' }] },
      { ...payload, lines: [{ account_code: 'cash', debit: '100.001' }, { account_code: 'owner_equity', credit: '100.00' }] },
      { ...payload, lines: [{ account_code: 'cash', debit: '100.00', credit: '1.00' }, { account_code: 'owner_equity', credit: '99.00' }] },
      { ...payload, lines: [{ account_code: 'cash', debit: '0.00' }, { account_code: 'owner_equity', credit: '0.00' }] },
    ];
    for (const bad of invalid) expect((await manager.inject({ method: 'POST', url: addUrl, payload: bad })).statusCode).toBe(400);
    expect((await manager.inject({ method: 'GET', url: entriesUrl })).json().entries).toEqual([]);

    const added = await manager.inject({ method: 'POST', url: addUrl, payload });
    expect(added.statusCode).toBe(201);
    expect(added.json()).toMatchObject({ location_id: location, entry_date: '2026-04-10', note: 'Owner adds cash', entered_by: managerId,
      entered_at: expect.any(String), reversal_of: null, reversal_reason: null });
    const id: string = added.json().id;
    expect(id).toEqual(expect.any(String));
    expect(added.json().lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ account_code: 'cash', debit: '100.00', credit: '0.00' }),
      expect.objectContaining({ account_code: 'owner_equity', debit: '0.00', credit: '100.00' }),
    ]));
    const listed = await manager.inject({ method: 'GET', url: entriesUrl });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().entries).toEqual([expect.objectContaining({ id, lines: expect.any(Array) })]);
    const before = await manager.inject({ method: 'GET', url: accountsUrl('2026-04-09') });
    const after = await manager.inject({ method: 'GET', url: accountsUrl('2026-04-10') });
    expect(before.statusCode).toBe(200);
    expect(after.statusCode).toBe(200);
    expect(before.json().accounts.find((a: { code: string }) => a.code === 'cash')).toMatchObject({ debits: '0.00', credits: '0.00', balance: '0.00' });
    expect(after.json().accounts.find((a: { code: string }) => a.code === 'cash')).toMatchObject({ debits: '100.00', credits: '0.00', balance: '100.00' });
    expect(after.json().accounts.find((a: { code: string }) => a.code === 'owner_equity')).toMatchObject({ debits: '0.00', credits: '100.00' });
    const otherAccounts = await admin.inject({ method: 'GET', url: accountsUrl('2026-12-31', branch) });
    expect(otherAccounts.statusCode).toBe(200);
    expect(otherAccounts.json().accounts.find((a: { code: string }) => a.code === 'cash')).toMatchObject({ debits: '0.00', credits: '0.00', balance: '0.00' });
    expect((await manager.inject({ method: 'GET', url: sheetUrl })).json()).toEqual(baselineSheet.json());
    expect((await manager.inject({ method: 'GET', url: pnlUrl })).json()).toEqual(baselinePnl.json());

    const reverseUrl = `/api/v1/reports/manual-entries/${id}/reverse`;
    const reversal = { reversal_date: '2026-05-01', reason: 'Wrong entry' };
    expect((await counter.inject({ method: 'POST', url: reverseUrl, payload: reversal })).statusCode).toBe(403);
    expect((await branchManager.inject({ method: 'POST', url: reverseUrl, payload: reversal })).statusCode).toBe(403);
    expect((await manager.inject({ method: 'POST', url: reverseUrl, payload: { ...reversal, reason: ' ' } })).statusCode).toBe(400);
    expect((await manager.inject({ method: 'POST', url: reverseUrl, payload: { ...reversal, reversal_date: '2026-04-09' } })).statusCode).toBe(409);
    expect((await manager.inject({ method: 'POST', url: reverseUrl, payload: { ...reversal, reversal_date: '2026-02-30' } })).statusCode).toBe(400);
    expect((await manager.inject({ method: 'POST', url: reverseUrl, payload: { ...reversal, reversal_date: '0000-01-01' } })).statusCode).toBe(400);
    const reversed = await manager.inject({ method: 'POST', url: reverseUrl, payload: reversal });
    expect(reversed.statusCode).toBe(201);
    expect(reversed.json()).toMatchObject({ location_id: location, entry_date: '2026-05-01', reversal_of: id, reversal_reason: 'Wrong entry' });
    expect(reversed.json().lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ account_code: 'cash', debit: '0.00', credit: '100.00' }),
      expect.objectContaining({ account_code: 'owner_equity', debit: '100.00', credit: '0.00' }),
    ]));
    expect((await manager.inject({ method: 'POST', url: reverseUrl, payload: reversal })).statusCode).toBe(409);
    expect((await manager.inject({ method: 'POST', url: `/api/v1/reports/manual-entries/${reversed.json().id}/reverse`, payload: reversal })).statusCode).toBe(409);
    const audit = await sql<{ action: string; entity_id: string }>`SELECT action, entity_id FROM audit_logs
      WHERE entity_type='journal_entry' AND location_id=${location} ORDER BY action`.execute(database);
    expect(audit.rows).toEqual([
      { action: 'manual_entry.create', entity_id: id },
      { action: 'manual_entry.reverse', entity_id: reversed.json().id },
    ]);
    const beforeReversal = await manager.inject({ method: 'GET', url: accountsUrl('2026-04-30') });
    const afterReversal = await manager.inject({ method: 'GET', url: accountsUrl('2026-05-01') });
    expect(beforeReversal.json().accounts.find((a: { code: string }) => a.code === 'cash')).toMatchObject({ debits: '100.00', credits: '0.00', balance: '100.00' });
    expect(afterReversal.json().accounts.find((a: { code: string }) => a.code === 'cash')).toMatchObject({ debits: '100.00', credits: '100.00', balance: '0.00' });
    expect((await manager.inject({ method: 'GET', url: entriesUrl })).json().entries).toHaveLength(2);

    // Neither the entry nor its reversal changes the existing reports.
    expect((await manager.inject({ method: 'GET', url: sheetUrl })).json()).toEqual(baselineSheet.json());
    expect((await manager.inject({ method: 'GET', url: pnlUrl })).json()).toEqual(baselinePnl.json());

    // Records must also be protected against direct database edits and deletes.
    const tables = await sql<{ entries: string | null; lines: string | null }>`SELECT to_regclass('journal_entries')::text AS entries,
      to_regclass('journal_lines')::text AS lines`.execute(database);
    expect(tables.rows[0]).toEqual({ entries: 'journal_entries', lines: 'journal_lines' });
    await expect(sql`UPDATE journal_entries SET note='Changed' WHERE id=${id}`.execute(database)).rejects.toThrow();
    await expect(sql`DELETE FROM journal_entries WHERE id=${id}`.execute(database)).rejects.toThrow();
    await expect(sql`UPDATE journal_lines SET debit=1 WHERE entry_id=${id}`.execute(database)).rejects.toThrow();
    await expect(sql`DELETE FROM journal_lines WHERE entry_id=${id}`.execute(database)).rejects.toThrow();

    const orgId = (await sql<{ organization_id: string }>`SELECT organization_id FROM locations WHERE id=${location}`.execute(database)).rows[0]?.organization_id;
    if (!orgId) throw new Error('Missing organization');
    await expect(sql`INSERT INTO journal_entries(organization_id, location_id, entry_date)
      VALUES (${orgId}, ${location}, '2026-06-01')`.execute(database)).rejects.toThrow(/at least two lines and equal debits and credits/);
    await expect(database.transaction().execute(async trx => {
      const row = (await sql<{ id: string }>`INSERT INTO journal_entries(organization_id, location_id, entry_date)
        VALUES (${orgId}, ${location}, '2026-06-01') RETURNING id`.execute(trx)).rows[0];
      if (!row) throw new Error('Missing entry');
      await sql`INSERT INTO journal_lines(organization_id, location_id, entry_id, account_code, debit, credit)
        VALUES (${orgId}, ${location}, ${row.id}, 'cash', 100, 0), (${orgId}, ${location}, ${row.id}, 'income', 0, 99)`.execute(trx);
    })).rejects.toThrow(/at least two lines and equal debits and credits/);
    await expect(sql`INSERT INTO journal_lines(organization_id, location_id, entry_id, account_code, debit, credit)
      VALUES (${orgId}, ${location}, ${id}, 'cash', 1, 0)`.execute(database)).rejects.toThrow(/must be inserted with their entry/);
  });

  it('closes entries safely across savepoints, concurrent sessions, and migration upgrades', async () => {
    if (!db) throw new Error('Manual accounting test setup failed');
    const database = db;
    // Upgrade an existing 0040 database, including saved entries.
    await migrate(database, 'down');
    await migrate(database, 'up');
    const entry = (await sql<{ id: string; organization_id: string; location_id: string }>`
      SELECT id, organization_id, location_id FROM journal_entries WHERE reversal_of IS NULL LIMIT 1`.execute(database)).rows[0];
    if (!entry) throw new Error('Missing existing entry');
    const { organization_id: org, location_id: location } = entry;
    const client = new pg.Client({ connectionString: isolatedUrl.toString() });
    const other = new pg.Client({ connectionString: isolatedUrl.toString() });
    await client.connect();
    await other.connect();
    const insertLine = `INSERT INTO journal_lines(organization_id,location_id,entry_id,account_code,debit,credit)
      VALUES ($1,$2,$3,$4,$5,$6)`;
    try {
      await expect(other.query(insertLine, [org, location, entry.id, 'cash', 1, 0])).rejects.toThrow(/must be inserted with their entry/);

      await client.query('BEGIN');
      await client.query('SAVEPOINT entry_scope');
      const inserted = await client.query<{ id: string }>(`INSERT INTO journal_entries(organization_id,location_id,entry_date)
        VALUES ($1,$2,'2026-06-01') RETURNING id`, [org, location]);
      const newId = inserted.rows[0]?.id;
      if (!newId) throw new Error('Missing entry');
      await client.query('SAVEPOINT discarded_line');
      await client.query(insertLine, [org, location, newId, 'cash', 999, 0]);
      await client.query('ROLLBACK TO SAVEPOINT discarded_line');
      await client.query(insertLine, [org, location, newId, 'cash', 5, 0]);
      await client.query('RELEASE SAVEPOINT entry_scope');
      await client.query(insertLine, [org, location, newId, 'income', 0, 5]);
      // An explicit immediate check closes the entry before the transaction ends.
      await client.query('SAVEPOINT check_scope');
      await client.query('SET CONSTRAINTS journal_entry_balanced IMMEDIATE');
      await client.query('SAVEPOINT rejected_line');
      await expect(client.query(insertLine, [org, location, newId, 'cash', 1, 0])).rejects.toThrow(/must be inserted with their entry/);
      await client.query('ROLLBACK TO SAVEPOINT rejected_line');
      // Rolling back the check also rolls back closure; a later deferred check
      // must still reject an unbalanced entry.
      await client.query('ROLLBACK TO SAVEPOINT check_scope');
      await client.query(insertLine, [org, location, newId, 'cash', 1, 0]);
      await expect(client.query('COMMIT')).rejects.toThrow(/at least two lines and equal debits and credits/);

      await client.query('BEGIN');
      await client.query('SAVEPOINT create_scope');
      const good = await client.query<{ id: string }>(`INSERT INTO journal_entries(organization_id,location_id,entry_date)
        VALUES ($1,$2,'2026-06-01') RETURNING id`, [org, location]);
      const goodId = good.rows[0]?.id;
      if (!goodId) throw new Error('Missing entry');
      await client.query(insertLine, [org, location, goodId, 'cash', 5, 0]);
      await client.query('RELEASE SAVEPOINT create_scope');
      await client.query(insertLine, [org, location, goodId, 'income', 0, 5]);
      // The concurrent insert waits on the entry lock, then sees it is closed.
      const concurrent = other.query(insertLine, [org, location, goodId, 'cash', 1, 0]);
      const rejected = expect(concurrent).rejects.toThrow(/must be inserted with their entry/);
      await client.query('COMMIT');
      await rejected;
      await expect(other.query('DELETE FROM journal_closed_entries WHERE entry_id=$1', [goodId])).rejects.toThrow(/immutable/);

      const tryReversal = async (date: string, badLines: boolean) => {
        await client.query('BEGIN');
        const row = await client.query<{ id: string }>(`INSERT INTO journal_entries(organization_id,location_id,entry_date,reversal_of,reversal_reason)
          VALUES ($1,$2,$3,$4,'Test') RETURNING id`, [org, location, date, goodId]);
        const reverseId = row.rows[0]?.id;
        await client.query(insertLine, [org, location, reverseId, 'cash', 0, 5]);
        await client.query(insertLine, [org, location, reverseId, badLines ? 'bank' : 'income', 5, 0]);
        await client.query('COMMIT');
      };
      await expect(tryReversal('2026-05-31', false)).rejects.toThrow(/Reversal date cannot be before/);
      await expect(tryReversal('2026-06-01', true)).rejects.toThrow(/Reversal lines must swap/);
      await tryReversal('2026-06-01', false);
      await expect(tryReversal('2026-06-01', false)).rejects.toThrow(/duplicate key/);
      await client.query('ROLLBACK');

      const reversal = (await sql<{ id: string }>`SELECT id FROM journal_entries WHERE reversal_of=${entry.id}`.execute(database)).rows[0];
      if (!reversal) throw new Error('Missing reversal');
      await client.query('BEGIN');
      const reverseAgain = await client.query<{ id: string }>(`INSERT INTO journal_entries(organization_id,location_id,entry_date,reversal_of,reversal_reason)
        VALUES ($1,$2,'2026-06-01',$3,'Not allowed') RETURNING id`, [org, location, reversal.id]);
      const reverseAgainId = reverseAgain.rows[0]?.id;
      await client.query(`INSERT INTO journal_lines(organization_id,location_id,entry_id,account_code,debit,credit)
        SELECT organization_id,location_id,$1,account_code,credit,debit FROM journal_lines WHERE entry_id=$2`, [reverseAgainId, reversal.id]);
      await expect(client.query('COMMIT')).rejects.toThrow(/reversal cannot be reversed/);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
      await other.end();
    }
  });
});
