import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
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
const databaseName = `exchange_rate_feed_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'exchange-rate-feed-test-password';
let server: ReturnType<typeof createServer> | undefined;
let feedUrl = '';
type FeedMode = 'ok' | 'updated' | 'base-eur' | 'base-mismatch' | 'invalid' | 'extra' | 'negative'
  | 'nonjson' | 'status500' | 'slow' | 'large' | 'baseonly' | 'badkey' | 'baddate' | 'redirect';
let mode: FeedMode = 'ok';
const savedFeedUrl = process.env.EXCHANGE_RATE_FEED_URL;
const savedTimeout = process.env.EXCHANGE_RATE_FEED_TIMEOUT_MS;

function feedBody(current: FeedMode): string {
  if (current === 'ok') return JSON.stringify({ base: 'USD', as_of: '2026-04-01', source: 'Manual JSON feed', rates: { EUR: '1.10', GBP: 1.25, USD: '1' } });
  if (current === 'updated') return JSON.stringify({ base: 'USD', as_of: '2026-04-01', source: 'Manual JSON feed', rates: { EUR: '1.15', GBP: 1.25, USD: '1' } });
  if (current === 'base-eur') return JSON.stringify({ base: 'EUR', as_of: '2026-04-02', source: 'Euro manual feed', rates: { USD: '0.90', GBP: '0.86' } });
  if (current === 'base-mismatch') return JSON.stringify({ base: 'EUR', as_of: '2026-04-01', source: 'Wrong base', rates: { GBP: '0.86' } });
  if (current === 'invalid') return JSON.stringify({ base: 'USD', as_of: '2026-04-01', source: 'Bad', rates: { EUR: '-1' } });
  if (current === 'negative') return JSON.stringify({ base: 'USD', as_of: '2026-04-01', source: 'Bad', rates: { EUR: '0' } });
  if (current === 'extra') return JSON.stringify({ base: 'USD', as_of: '2026-04-01', source: 'Extra', rates: { EUR: '1.10' }, extra: true });
  if (current === 'baseonly') return JSON.stringify({ base: 'USD', as_of: '2026-04-01', source: 'Base only', rates: { USD: '1' } });
  if (current === 'badkey') return JSON.stringify({ base: 'USD', as_of: '2026-04-01', source: 'Bad key', rates: { eur: '1.10' } });
  if (current === 'baddate') return JSON.stringify({ base: 'USD', as_of: '2026-02-30', source: 'Bad date', rates: { EUR: '1.10' } });
  return '';
}

describe('optional exchange-rate feed importer', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: testUrl });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
    } finally { await admin.end(); }
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    process.env.EXCHANGE_RATE_FEED_TIMEOUT_MS = '250';
    delete process.env.EXCHANGE_RATE_FEED_URL;
    server = createServer((_request: IncomingMessage, response: ServerResponse) => {
      if (mode === 'slow') {
        setTimeout(() => { if (!response.destroyed) { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(feedBody('ok')); } }, 800);
        return;
      }
      if (mode === 'redirect') { response.writeHead(302, { Location: '/other' }); response.end(); return; }
      if (mode === 'status500') { response.writeHead(500, { 'Content-Type': 'application/json' }); response.end('{"error":"down"}'); return; }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      if (mode === 'nonjson') { response.end('not json'); return; }
      if (mode === 'large') { response.end(JSON.stringify({ base: 'USD', pad: 'x'.repeat(100001) })); return; }
      response.end(feedBody(mode));
    });
    await new Promise<void>(resolve => { server?.listen(0, '127.0.0.1', () => resolve()); });
    const address = server.address() as AddressInfo;
    feedUrl = `http://127.0.0.1:${address.port}/rates`;
    db = createDatabase(isolatedUrl.toString());
    await migrate(db, 'up');
    await seed(db);
    await createFirstAdmin(db, 'Feed Admin', 'feed-admin@example.test', password);
    app = await buildApp(db);
  });
  afterAll(async () => {
    try {
      if (app) await app.close();
      if (server) {
        server.closeAllConnections();
        await new Promise<void>(resolve => { server?.close(() => resolve()); });
      }
      if (db) await db.destroy();
    } finally {
      if (savedFeedUrl === undefined) delete process.env.EXCHANGE_RATE_FEED_URL;
      else process.env.EXCHANGE_RATE_FEED_URL = savedFeedUrl;
      if (savedTimeout === undefined) delete process.env.EXCHANGE_RATE_FEED_TIMEOUT_MS;
      else process.env.EXCHANGE_RATE_FEED_TIMEOUT_MS = savedTimeout;
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('imports feed rates beside manual rates, handles failures, and enforces access', async () => {
    if (!app || !db) throw new Error('Exchange-rate feed test setup failed');
    const appServer = app;
    const database = db;
    const login = await appServer.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'feed-admin@example.test', password } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => appServer.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const loginAs = async (email: string) => {
      const response = await appServer.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => appServer.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };
    const location: string = login.json().active_location_id;
    const second = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Other feed location', code: 'FXR-OTHER', timezone: 'UTC' } });
    expect(second.statusCode).toBe(201);
    const otherLocation: string = second.json().id;
    for (const [name, email, role] of [['Feed Manager', 'feed-manager@example.test', 'Manager'], ['Feed Counter', 'feed-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('feed-manager@example.test');
    const counterInject = await loginAs('feed-counter@example.test');
    const orgId = (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(database)).rows[0]?.id;
    if (!orgId) throw new Error('Organization missing');

    const feedStatusUrl = (loc: string) => `/api/v1/reports/exchange-rate-feed?location_id=${loc}`;
    const importUrl = (loc: string) => `/api/v1/reports/exchange-rate-feed/import?location_id=${loc}`;
    const ratesUrl = (loc: string) => `/api/v1/reports/exchange-rates?location_id=${loc}`;

    // Feed status is read-only and optional; no URL is exposed.
    expect((await appServer.inject({ method: 'GET', url: feedStatusUrl(location) })).statusCode).toBe(401);
    expect((await appServer.inject({ method: 'POST', url: importUrl(location), headers: { origin: 'http://localhost:80' } })).statusCode).toBe(401);
    const unconfiguredStatus = await managerInject({ method: 'GET', url: feedStatusUrl(location) });
    expect(unconfiguredStatus.statusCode).toBe(200);
    expect(unconfiguredStatus.json()).toMatchObject({ location_id: location, base_currency: 'USD', configured: false });
    expect(unconfiguredStatus.json().notes.length).toBeGreaterThan(0);
    expect(JSON.stringify(unconfiguredStatus.json())).not.toContain('http://');
    expect((await managerInject({ method: 'POST', url: importUrl(location) })).statusCode).toBe(409);
    expect((await managerInject({ method: 'GET', url: feedStatusUrl(otherLocation) })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: importUrl(location) })).statusCode).toBe(403);

    process.env.EXCHANGE_RATE_FEED_URL = 'ftp://example.test/rates';
    expect((await managerInject({ method: 'GET', url: feedStatusUrl(location) })).json().configured).toBe(false);
    const badProtocol = await managerInject({ method: 'POST', url: importUrl(location) });
    expect(badProtocol.statusCode).toBe(409);
    expect(badProtocol.json().error).toContain('http or https');

    process.env.EXCHANGE_RATE_FEED_URL = feedUrl;
    const configuredStatus = await managerInject({ method: 'GET', url: feedStatusUrl(location) });
    expect(configuredStatus.json()).toMatchObject({ configured: true, base_currency: 'USD' });
    expect(JSON.stringify(configuredStatus.json())).not.toContain('127.0.0.1');
    expect(JSON.stringify(configuredStatus.json())).not.toContain(feedUrl);
    expect((await managerInject({ method: 'GET', url: feedStatusUrl(otherLocation) })).statusCode).toBe(403);

    // A manual rate and the optional feed live in the same append-only table.
    const manual = await managerInject({ method: 'POST', url: ratesUrl(location), payload: { currency_code: 'EUR', rate_to_base: '1.05', effective_date: '2026-03-01' } });
    expect(manual.statusCode).toBe(201);
    expect(manual.json()).toMatchObject({ source: 'manual', source_name: null, rate_to_base: '1.0500000000' });

    const makeOrder = async (externalId: string, currency: string, total: string, shippedAt: string) => {
      await sql`INSERT INTO online_orders(organization_id, location_id, source, external_id, status, customer_name, currency_code, total, received_at, shipped_at)
        VALUES (${orgId}, ${location}, 'shopstore', ${externalId}, 'shipped', 'Online buyer', ${currency}, ${total}::numeric, ${shippedAt}::timestamptz, ${shippedAt}::timestamptz)`.execute(database);
    };
    await makeOrder('FXR-1', 'EUR', '10.00', '2026-03-15 12:00:00');
    await makeOrder('FXR-2', 'EUR', '10.00', '2026-04-05 12:00:00');
    const reportUrl = `/api/v1/reports/ecommerce-revenue?location_id=${location}&from=2026-03-01&to=2026-04-30`;

    mode = 'ok';
    const firstImport = await managerInject({ method: 'POST', url: importUrl(location) });
    expect(firstImport.statusCode).toBe(201);
    expect(firstImport.json()).toMatchObject({
      location_id: location, base_currency: 'USD', source_name: 'Manual JSON feed', effective_date: '2026-04-01',
      imported_count: 2, skipped_count: 1,
    });
    expect(firstImport.json().imported.map((row: { currency_code: string }) => row.currency_code)).toEqual(['EUR', 'GBP']);
    expect(firstImport.json().imported[0]).toMatchObject({ source: 'feed', source_name: 'Manual JSON feed', rate_to_base: '1.1000000000', effective_date: '2026-04-01' });
    expect(firstImport.json().skipped).toEqual([{ currency_code: 'USD', reason: 'Base currency does not need a rate' }]);

    const listed = await managerInject({ method: 'GET', url: ratesUrl(location) });
    expect(listed.json().rates).toHaveLength(3);
    expect(listed.json().rates.map((row: { source: string; source_name: string | null }) => [row.source, row.source_name])).toEqual([
      ['manual', null], ['feed', 'Manual JSON feed'], ['feed', 'Manual JSON feed'],
    ]);
    const beforeRepeat = await managerInject({ method: 'GET', url: reportUrl });
    expect(beforeRepeat.statusCode).toBe(200);
    expect(beforeRepeat.json()).toMatchObject({ base_currency: 'USD', converted_net_revenue_base: '21.50', missing_rate_count: 0 });

    // Re-importing the same feed rows is idempotent.
    const repeatImport = await managerInject({ method: 'POST', url: importUrl(location) });
    expect(repeatImport.statusCode).toBe(201);
    expect(repeatImport.json()).toMatchObject({ imported_count: 0, skipped_count: 3 });
    expect((await managerInject({ method: 'GET', url: ratesUrl(location) })).json().rates).toHaveLength(3);

    // A changed rate on the same date adds a new row and changes later conversions.
    mode = 'updated';
    const updatedImport = await managerInject({ method: 'POST', url: importUrl(location) });
    expect(updatedImport.statusCode).toBe(201);
    expect(updatedImport.json()).toMatchObject({ imported_count: 1, skipped_count: 2 });
    expect(updatedImport.json().imported[0]).toMatchObject({ currency_code: 'EUR', rate_to_base: '1.1500000000' });
    const afterUpdate = await managerInject({ method: 'GET', url: reportUrl });
    expect(afterUpdate.json()).toMatchObject({ converted_net_revenue_base: '22.00', missing_rate_count: 0 });
    expect((await managerInject({ method: 'GET', url: ratesUrl(location) })).json().rates.filter((row: { currency_code: string }) => row.currency_code === 'EUR')).toHaveLength(3);

    // Imported rows have the same append-only guard as manual rows.
    const importedId: string = updatedImport.json().imported[0].id;
    await expect(sql`UPDATE currency_exchange_rates SET rate_to_base=2 WHERE id=${importedId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM currency_exchange_rates WHERE id=${importedId}`.execute(database)).rejects.toThrow(/immutable/);

    const rateCount = async () => (await sql<{ n: string }>`SELECT count(*)::text AS n FROM currency_exchange_rates WHERE location_id=${location}`.execute(database)).rows[0]?.n;
    const auditCount = async () => (await sql<{ n: string }>`SELECT count(*)::text AS n FROM audit_logs WHERE location_id=${location} AND entity_type='currency_exchange_rate'`.execute(database)).rows[0]?.n;
    const rowsBeforeFailures = await rateCount();
    const auditsBeforeFailures = await auditCount();
    expect(rowsBeforeFailures).toBe('4');
    expect(auditsBeforeFailures).toBe('4');

    // Feed failures save nothing and return clean errors without leaking the URL.
    for (const [failureMode, status, expectedText] of [
      ['base-mismatch', 409, 'base currency does not match'],
      ['invalid', 502, 'does not match the JSON contract'],
      ['negative', 502, 'does not match the JSON contract'],
      ['extra', 502, 'does not match the JSON contract'],
      ['badkey', 502, 'does not match the JSON contract'],
      ['baddate', 502, 'does not match the JSON contract'],
      ['baseonly', 502, 'does not include any rates'],
      ['nonjson', 502, 'not valid JSON'],
      ['status500', 502, 'status 500'],
      ['slow', 502, 'timed out'],
      ['large', 502, 'too large'],
      ['redirect', 502, 'request failed'],
    ] as const) {
      mode = failureMode;
      const failed = await managerInject({ method: 'POST', url: importUrl(location) });
      expect(failed.statusCode, failureMode).toBe(status);
      expect(failed.json().error, failureMode).toContain(expectedText);
      expect(failed.json().error, failureMode).not.toContain('127.0.0.1');
    }
    expect(await rateCount()).toBe(rowsBeforeFailures);
    expect(await auditCount()).toBe(auditsBeforeFailures);

    // The feed must match a changed location base currency; a matching feed imports.
    expect((await managerInject({ method: 'PUT', url: `/api/v1/reports/currency-settings?location_id=${location}`, payload: { base_currency: 'EUR' } })).statusCode).toBe(200);
    mode = 'ok';
    expect((await managerInject({ method: 'POST', url: importUrl(location) })).statusCode).toBe(409);
    mode = 'base-eur';
    const euroImport = await managerInject({ method: 'POST', url: importUrl(location) });
    expect(euroImport.statusCode).toBe(201);
    expect(euroImport.json()).toMatchObject({ base_currency: 'EUR', source_name: 'Euro manual feed', imported_count: 2, skipped_count: 0 });

    const actions = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE location_id=${location} AND entity_type='currency_exchange_rate'`.execute(database);
    expect(actions.rows.map(row => row.action).sort()).toEqual([
      'currency_exchange_rate.create', 'currency_exchange_rate.import', 'currency_exchange_rate.import',
      'currency_exchange_rate.import', 'currency_exchange_rate.import', 'currency_exchange_rate.import',
    ].sort());

    delete process.env.EXCHANGE_RATE_FEED_URL;
    mode = 'ok';
    const afterDisable = await managerInject({ method: 'POST', url: importUrl(location) });
    expect(afterDisable.statusCode).toBe(409);
    expect(afterDisable.json().error).toContain('not configured');
    expect((await managerInject({ method: 'GET', url: feedStatusUrl(location) })).json()).toMatchObject({ base_currency: 'EUR', configured: false });
  });
});
