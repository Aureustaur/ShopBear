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
const databaseName = `bank_matching_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'bank-matching-test-password';

describe('partial and automatic bank statement matching', () => {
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
    await createFirstAdmin(db, 'Bank Matching Admin', 'bank-admin@example.test', password);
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

  it('matches statement lines in parts and matches exact remaining amounts automatically', async () => {
    if (!app || !db) throw new Error('Bank matching test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'bank-admin@example.test', password } });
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
    for (const [name, email, role] of [['Bank Matching Manager', 'bank-manager@example.test', 'Manager'], ['Bank Matching Counter', 'bank-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('bank-manager@example.test');
    const counterInject = await loginAs('bank-counter@example.test');
    const orgId = (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(database)).rows[0]?.id;
    if (!orgId) throw new Error('Organization missing');

    const account = await managerInject({ method: 'POST', url: `/api/v1/reports/bank-accounts?location_id=${location}`, payload: { name: 'Checking', account_reference: '1001' } });
    expect(account.statusCode).toBe(201);
    const accountId: string = account.json().id;
    const makeEntry = async (entryDate: string, signedAmount: string, note: string) => {
      const negative = signedAmount.startsWith('-');
      const amount = negative ? signedAmount.slice(1) : signedAmount;
      const entry = await managerInject({ method: 'POST', url: '/api/v1/reports/manual-entries', payload: {
        location_id: location, entry_date: entryDate, note,
        lines: negative
          ? [{ account_code: 'bank', debit: '0', credit: amount }, { account_code: 'owner_equity', debit: amount, credit: '0' }]
          : [{ account_code: 'bank', debit: amount, credit: '0' }, { account_code: 'owner_equity', debit: '0', credit: amount }],
      } });
      expect(entry.statusCode).toBe(201);
      return entry.json().id as string;
    };
    const partEntry = await makeEntry('2026-04-01', '100.00', 'Deposit to match in parts');
    const closeEntry = await makeEntry('2026-04-04', '75.00', 'Closest 75 deposit');
    const farEntry = await makeEntry('2026-04-08', '75.00', 'Later 75 deposit');
    const withdrawalEntry = await makeEntry('2026-04-03', '-60.00', 'Bank withdrawal');

    const linesUrl = `/api/v1/reports/bank-statement-lines?location_id=${location}`;
    const autoUrl = '/api/v1/reports/bank-statement-lines/auto-match';
    const makeLine = async (lineDate: string, signedAmount: string, description: string) => {
      const createdLine = await managerInject({ method: 'POST', url: linesUrl, payload: { account_id: accountId, line_date: lineDate, description, amount: signedAmount } });
      expect(createdLine.statusCode).toBe(201);
      expect(createdLine.json()).toMatchObject({
        matched: false, partially_matched: false, matched_amount: '0.00', remaining_amount: signedAmount.endsWith('.00') ? signedAmount : `${signedAmount}.00`,
      });
      return createdLine.json().id as string;
    };
    const autoPlusLine = await makeLine('2026-04-05', '75.00', 'Deposit 75');
    const autoMinusLine = await makeLine('2026-04-04', '-60.00', 'Withdrawal 60');
    const partLine = await makeLine('2026-04-02', '70.00', 'Deposit 70');

    // Automatic matching takes exact signed remaining amounts and breaks ties by closest date.
    expect((await counterInject({ method: 'POST', url: autoUrl, payload: { location_id: location } })).statusCode).toBe(403);
    const auto = await managerInject({ method: 'POST', url: autoUrl, payload: { location_id: location } });
    expect(auto.statusCode).toBe(200);
    expect(auto.json()).toMatchObject({ location_id: location, matched_count: 2 });
    expect(auto.json().matches).toEqual(expect.arrayContaining([
      expect.objectContaining({ line_id: autoPlusLine, journal_entry_id: closeEntry, amount: '75.00' }),
      expect.objectContaining({ line_id: autoMinusLine, journal_entry_id: withdrawalEntry, amount: '-60.00' }),
    ]));
    const afterAuto = await managerInject({ method: 'GET', url: linesUrl });
    expect(afterAuto.statusCode).toBe(200);
    expect(afterAuto.json().lines.find((line: { id: string }) => line.id === autoPlusLine)).toMatchObject({
      matched: true, partially_matched: false, matched_amount: '75.00', remaining_amount: '0.00',
    });
    expect(afterAuto.json().open_entries.map((entry: { journal_entry_id: string }) => entry.journal_entry_id)).toEqual(expect.arrayContaining([partEntry, farEntry]));
    expect(afterAuto.json().open_entries.map((entry: { journal_entry_id: string }) => entry.journal_entry_id)).not.toContain(closeEntry);
    expect(afterAuto.json().open_entries.map((entry: { journal_entry_id: string }) => entry.journal_entry_id)).not.toContain(withdrawalEntry);
    const autoAgain = await managerInject({ method: 'POST', url: autoUrl, payload: { location_id: location } });
    expect(autoAgain.statusCode).toBe(200);
    expect(autoAgain.json().matched_count).toBe(0);

    // A manager can match part of a line, and the rest stays open.
    expect((await counterInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${partLine}/match`, payload: { journal_entry_id: partEntry, amount: '40.00' } })).statusCode).toBe(403);
    const part = await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${partLine}/match`, payload: { journal_entry_id: partEntry, amount: '40.00' } });
    expect(part.statusCode).toBe(201);
    expect(part.json()).toMatchObject({ line_id: partLine, journal_entry_id: partEntry, amount: '40.00', voided: false });
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${partLine}/void`, payload: { reason: 'Has active match' } })).statusCode).toBe(409);
    const partState = await managerInject({ method: 'GET', url: linesUrl });
    expect(partState.json().lines.find((line: { id: string }) => line.id === partLine)).toMatchObject({
      matched: false, partially_matched: true, matched_amount: '40.00', remaining_amount: '30.00',
      matches: [expect.objectContaining({ journal_entry_id: partEntry, amount: '40.00' })],
    });
    expect(partState.json().open_entries.find((entry: { journal_entry_id: string }) => entry.journal_entry_id === partEntry)).toMatchObject({
      bank_amount: '100.00', matched_amount: '40.00', remaining_amount: '60.00',
    });

    // Over-matching, wrong direction, and zero stay rejected.
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${partLine}/match`, payload: { journal_entry_id: partEntry, amount: '30.01' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${partLine}/match`, payload: { journal_entry_id: partEntry, amount: '-10.00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${partLine}/match`, payload: { journal_entry_id: partEntry, amount: '0.00' } })).statusCode).toBe(400);

    // Finishing the line leaves the remaining part of the entry open for another line.
    const finishPart = await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-lines/${partLine}/match`, payload: { journal_entry_id: partEntry, amount: '30.00' } });
    expect(finishPart.statusCode).toBe(201);
    const afterFinish = await managerInject({ method: 'GET', url: linesUrl });
    expect(afterFinish.json().lines.find((line: { id: string }) => line.id === partLine)).toMatchObject({
      matched: true, partially_matched: false, matched_amount: '70.00', remaining_amount: '0.00',
    });
    expect(afterFinish.json().open_entries.find((entry: { journal_entry_id: string }) => entry.journal_entry_id === partEntry)).toMatchObject({
      matched_amount: '70.00', remaining_amount: '30.00',
    });

    // Automatic matching uses the remaining entry amount, then unmatching frees only that part.
    const remainingLine = await makeLine('2026-04-04', '30.00', 'Deposit 30');
    const autoRemaining = await managerInject({ method: 'POST', url: autoUrl, payload: { location_id: location } });
    expect(autoRemaining.statusCode).toBe(200);
    expect(autoRemaining.json()).toMatchObject({ matched_count: 1 });
    expect(autoRemaining.json().matches[0]).toMatchObject({ line_id: remainingLine, journal_entry_id: partEntry, amount: '30.00' });
    const remainingMatchId: string = autoRemaining.json().matches[0].id;
    const afterRemaining = await managerInject({ method: 'GET', url: linesUrl });
    expect(afterRemaining.json().open_entries.map((entry: { journal_entry_id: string }) => entry.journal_entry_id)).not.toContain(partEntry);
    const unmatchPart = await managerInject({ method: 'POST', url: `/api/v1/reports/bank-statement-line-matches/${remainingMatchId}/void`, payload: { reason: 'Wrong line' } });
    expect(unmatchPart.statusCode).toBe(201);
    expect(unmatchPart.json()).toMatchObject({ id: remainingMatchId, amount: '30.00', voided: true });
    const afterUnmatch = await managerInject({ method: 'GET', url: linesUrl });
    expect(afterUnmatch.json().lines.find((line: { id: string }) => line.id === remainingLine)).toMatchObject({
      matched: false, partially_matched: false, matched_amount: '0.00', remaining_amount: '30.00',
    });
    expect(afterUnmatch.json().open_entries.find((entry: { journal_entry_id: string }) => entry.journal_entry_id === partEntry)).toMatchObject({
      matched_amount: '70.00', remaining_amount: '30.00',
    });

    // Direct database guards reject wrong sign and over-matching too.
    await expect(sql`INSERT INTO bank_statement_line_matches(organization_id, location_id, line_id, journal_entry_id, amount)
      VALUES (${orgId}, ${location}, ${remainingLine}, ${partEntry}, '30.01')`.execute(database)).rejects.toThrow(/remaining/);
    await expect(sql`INSERT INTO bank_statement_line_matches(organization_id, location_id, line_id, journal_entry_id, amount)
      VALUES (${orgId}, ${location}, ${remainingLine}, ${partEntry}, '-30.00')`.execute(database)).rejects.toThrow(/direction/);
    const audit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='bank_statement_line_match' AND location_id=${location} ORDER BY created_at`.execute(database);
    expect(audit.rows.map(row => row.action)).toEqual(expect.arrayContaining([
      'bank_statement_line.match', 'bank_statement_line.auto_match', 'bank_statement_line.unmatch',
    ]));
  });
});
