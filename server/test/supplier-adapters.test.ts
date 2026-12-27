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
const databaseName = `supplier_adapters_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'supplier-adapter-test-password';
let server: ReturnType<typeof createServer> | undefined;
let endpointUrl = '';
let mode: 'ok' | 'minimal' | 'bad' | 'nonjson' | 'status500' | 'slow' | 'extra' = 'ok';
let lastRequestBody: Record<string, unknown> | null = null;
const savedTimeout = process.env.SUPPLIER_ADAPTER_TIMEOUT_MS;

describe('supplier price and stock adapters', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: testUrl });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
    } finally { await admin.end(); }
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    process.env.SUPPLIER_ADAPTER_TIMEOUT_MS = '250';
    server = createServer((request: IncomingMessage, response: ServerResponse) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        try { lastRequestBody = JSON.parse(body) as Record<string, unknown>; } catch { lastRequestBody = null; }
        if (mode === 'slow') {
          setTimeout(() => { if (!response.destroyed) { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end('{"unit_cost":"1.00"}'); } }, 800);
          return;
        }
        if (mode === 'status500') { response.writeHead(500, { 'Content-Type': 'application/json' }); response.end('{"error":"down"}'); return; }
        response.writeHead(200, { 'Content-Type': 'application/json' });
        if (mode === 'nonjson') { response.end('not json'); return; }
        if (mode === 'bad') { response.end(JSON.stringify({ unit_cost: '-1.00' })); return; }
        if (mode === 'extra') { response.end(JSON.stringify({ unit_cost: '4.25', extra_field: true })); return; }
        if (mode === 'minimal') { response.end(JSON.stringify({ unit_cost: 3.5 })); return; }
        response.end(JSON.stringify({ unit_cost: '4.25', available_quantity: 12.5, currency: 'USD' }));
      });
    });
    await new Promise<void>(resolve => { server?.listen(0, '127.0.0.1', () => resolve()); });
    const address = server.address() as AddressInfo;
    endpointUrl = `http://127.0.0.1:${address.port}/quote`;
    db = createDatabase(isolatedUrl.toString());
    await migrate(db, 'up');
    await seed(db);
    await createFirstAdmin(db, 'Adapter Admin', 'adapter-admin@example.test', password);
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
      if (savedTimeout === undefined) delete process.env.SUPPLIER_ADAPTER_TIMEOUT_MS;
      else process.env.SUPPLIER_ADAPTER_TIMEOUT_MS = savedTimeout;
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('saves adapter settings, fetches quotes, handles failures, and enforces access', async () => {
    if (!app || !db) throw new Error('Supplier adapter test setup failed');
    const appServer = app;
    const database = db;
    const login = await appServer.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'adapter-admin@example.test', password } });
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
    const second = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Other adapter location', code: 'AD-OTHER', timezone: 'UTC' } });
    expect(second.statusCode).toBe(201);
    const otherLocation: string = second.json().id;
    for (const [name, email, role] of [['Adapter Manager', 'adapter-manager@example.test', 'Manager'], ['Adapter Tech', 'adapter-tech@example.test', 'Tech'], ['Adapter Counter', 'adapter-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('adapter-manager@example.test');
    const techInject = await loginAs('adapter-tech@example.test');
    const counterInject = await loginAs('adapter-counter@example.test');

    const product = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'AD-BELT', name: 'Adapter belt', product_type: 'part_bulk', default_cost: '4.0000' } });
    expect(product.statusCode).toBe(201);
    const productId: string = product.json().id;
    const unlinked = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'AD-OIL', name: 'Unlinked oil', product_type: 'part_bulk', default_cost: '3.0000' } });
    expect(unlinked.statusCode).toBe(201);
    const vendor = await inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'Adapter Supply' } });
    expect(vendor.statusCode).toBe(201);
    const vendorId: string = vendor.json().id;
    const archivedVendor = await inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'Archived Adapter Supply' } });
    expect(archivedVendor.statusCode).toBe(201);
    const archivedVendorId: string = archivedVendor.json().id;
    expect((await inject({ method: 'DELETE', url: `/api/v1/procurement/vendors/${archivedVendorId}` })).statusCode).toBe(200);
    const link = await inject({ method: 'POST', url: `/api/v1/procurement/vendors/${vendorId}/products`, payload: { location_id: location, product_id: productId, vendor_sku: 'AD-V-001', unit_cost: '4.00' } });
    expect(link.statusCode).toBe(201);

    const adapterUrl = (id: string, loc: string) => `/api/v1/procurement/vendors/${id}/supplier-adapter?location_id=${loc}`;
    const refreshUrl = (id: string) => `/api/v1/procurement/vendors/${id}/supplier-quotes/refresh`;
    const quotesUrl = (loc: string) => `/api/v1/procurement/supplier-quotes?location_id=${loc}`;

    // No adapter yet; reads are open to procurement readers at the location.
    expect((await appServer.inject({ method: 'GET', url: adapterUrl(vendorId, location) })).statusCode).toBe(401);
    const empty = await inject({ method: 'GET', url: adapterUrl(vendorId, location) });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ location_id: location, vendor_id: vendorId, adapter: null });
    expect(empty.json().notes.length).toBeGreaterThan(0);
    for (const readInject of [managerInject, techInject, counterInject]) {
      expect((await readInject({ method: 'GET', url: adapterUrl(vendorId, location) })).statusCode).toBe(200);
      expect((await readInject({ method: 'GET', url: quotesUrl(location) })).statusCode).toBe(200);
    }
    expect((await managerInject({ method: 'GET', url: adapterUrl(vendorId, otherLocation) })).statusCode).toBe(403);

    // Only a global session can change the adapter (same rule as vendor records).
    const adapterBody = { location_id: location, endpoint_url: endpointUrl, is_enabled: true, note: 'Test feed' };
    expect((await appServer.inject({ method: 'PUT', url: `/api/v1/procurement/vendors/${vendorId}/supplier-adapter`, headers: { origin: 'http://localhost:80' }, payload: adapterBody })).statusCode).toBe(401);
    expect((await managerInject({ method: 'PUT', url: `/api/v1/procurement/vendors/${vendorId}/supplier-adapter`, payload: adapterBody })).statusCode).toBe(403);
    expect((await techInject({ method: 'PUT', url: `/api/v1/procurement/vendors/${vendorId}/supplier-adapter`, payload: adapterBody })).statusCode).toBe(403);
    expect((await inject({ method: 'PUT', url: `/api/v1/procurement/vendors/${vendorId}/supplier-adapter`, payload: { ...adapterBody, endpoint_url: 'ftp://example.test/quote' } })).statusCode).toBe(400);
    expect((await inject({ method: 'PUT', url: `/api/v1/procurement/vendors/${vendorId}/supplier-adapter`, payload: { location_id: location } })).statusCode).toBe(400);
    expect((await inject({ method: 'PUT', url: `/api/v1/procurement/vendors/00000000-0000-4000-8000-000000000000/supplier-adapter`, payload: adapterBody })).statusCode).toBe(404);
    expect((await inject({ method: 'PUT', url: `/api/v1/procurement/vendors/${archivedVendorId}/supplier-adapter`, payload: adapterBody })).statusCode).toBe(409);
    const savedAdapter = await inject({ method: 'PUT', url: `/api/v1/procurement/vendors/${vendorId}/supplier-adapter`, payload: adapterBody });
    expect(savedAdapter.statusCode).toBe(200);
    expect(savedAdapter.json()).toMatchObject({
      organization_id: expect.any(String), vendor_id: vendorId, adapter_type: 'json_http', endpoint_url: endpointUrl, is_enabled: true, note: 'Test feed',
    });
    const adapterId: string = savedAdapter.json().id;
    expect((await inject({ method: 'GET', url: adapterUrl(vendorId, location) })).json()).toMatchObject({ adapter: { id: adapterId, endpoint_url: endpointUrl } });
    const adapterAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='supplier_adapter'`.execute(database);
    expect(adapterAudit.rows.map(row => row.action)).toEqual(['procurement.supplier_adapter.update']);

    // Refreshing fetches a live quote and saves one immutable snapshot.
    expect((await managerInject({ method: 'POST', url: refreshUrl(vendorId), payload: { location_id: location, product_id: productId } })).statusCode).toBe(403);
    expect((await inject({ method: 'POST', url: refreshUrl(vendorId), payload: { location_id: location, product_id: '00000000-0000-4000-8000-000000000000' } })).statusCode).toBe(404);
    expect((await inject({ method: 'POST', url: refreshUrl(vendorId), payload: { location_id: location, product_id: unlinked.json().id } })).statusCode).toBe(404);
    const firstQuote = await inject({ method: 'POST', url: refreshUrl(vendorId), payload: { location_id: location, product_id: productId } });
    expect(firstQuote.statusCode).toBe(201);
    expect(firstQuote.json()).toMatchObject({
      vendor_id: vendorId, product_id: productId, adapter_id: adapterId, unit_cost: '4.2500', available_quantity: '12.500',
      currency: 'USD', source: endpointUrl, product_sku: 'AD-BELT', product_name: 'Adapter belt',
    });
    expect(lastRequestBody).toMatchObject({ sku: 'AD-V-001', vendor_sku: 'AD-V-001', product_sku: 'AD-BELT', product_id: productId, vendor_id: vendorId });

    // Quote snapshots are listed with filters for readers and blocked at other locations.
    const quotes = await managerInject({ method: 'GET', url: `${quotesUrl(location)}&vendor_id=${vendorId}&product_id=${productId}` });
    expect(quotes.statusCode).toBe(200);
    expect(quotes.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: firstQuote.json().id, unit_cost: '4.2500', product_sku: 'AD-BELT' })]));
    expect(quotes.json().filter((row: { vendor_id: string }) => row.vendor_id === vendorId)).toHaveLength(1);
    expect((await managerInject({ method: 'GET', url: quotesUrl(otherLocation) })).statusCode).toBe(403);
    expect((await appServer.inject({ method: 'GET', url: quotesUrl(location) })).statusCode).toBe(401);

    // Provider failures never save a quote and return a clean 502 error.
    const countQuotes = async () => (await sql<{ n: string }>`SELECT count(*)::text AS n FROM supplier_quotes`.execute(database)).rows[0]?.n;
    expect(await countQuotes()).toBe('1');
    for (const [failureMode, expectedText] of [
      ['bad', 'does not match the JSON contract'],
      ['extra', 'does not match the JSON contract'],
      ['nonjson', 'not valid JSON'],
      ['status500', 'status 500'],
      ['slow', 'timed out'],
    ] as const) {
      mode = failureMode;
      const failed = await inject({ method: 'POST', url: refreshUrl(vendorId), payload: { location_id: location, product_id: productId } });
      expect(failed.statusCode, failureMode).toBe(502);
      expect(failed.json().error, failureMode).toContain(expectedText);
    }
    expect(await countQuotes()).toBe('1');

    // A disabled adapter rejects refreshes; a minimal valid response saves null optionals.
    const disabled = await inject({ method: 'PUT', url: `/api/v1/procurement/vendors/${vendorId}/supplier-adapter`, payload: { ...adapterBody, is_enabled: false } });
    expect(disabled.statusCode).toBe(200);
    expect((await inject({ method: 'POST', url: refreshUrl(vendorId), payload: { location_id: location, product_id: productId } })).statusCode).toBe(409);
    await inject({ method: 'PUT', url: `/api/v1/procurement/vendors/${vendorId}/supplier-adapter`, payload: adapterBody });
    mode = 'minimal';
    const minimal = await inject({ method: 'POST', url: refreshUrl(vendorId), payload: { location_id: location, product_id: productId } });
    expect(minimal.statusCode).toBe(201);
    expect(minimal.json()).toMatchObject({ unit_cost: '3.5000', available_quantity: null, currency: null });
    mode = 'ok';
    expect(await countQuotes()).toBe('2');
    const quoteAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_type='supplier_quote'`.execute(database);
    expect(quoteAudit.rows.map(row => row.action)).toEqual(['procurement.supplier_quote.fetch', 'procurement.supplier_quote.fetch']);

    // Quote snapshots cannot be changed or deleted.
    await expect(sql`UPDATE supplier_quotes SET unit_cost=0 WHERE id=${firstQuote.json().id}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM supplier_quotes WHERE id=${firstQuote.json().id}`.execute(database)).rejects.toThrow(/immutable/);
  });
});
