import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InjectOptions } from 'light-my-request';
import pg from 'pg';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../src/app.js';
import { processAllDueCommerceSync } from '../src/commerce-sync.js';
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
const databaseName = `store_connectors_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
const password = 'store-connectors-password';
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

type Received = { method: string; path: string; query: URLSearchParams; headers: IncomingMessage['headers']; body: string };
const received: Received[] = [];
let store: Server | undefined;
let storeBase = '';
let failWooStockUpdate = false;

describe('store platform connectors and automatic stock sync', () => {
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
    await createFirstAdmin(db, 'Store Connector Admin', 'store-connector-admin@example.test', password);
    app = await buildApp(db);

    store = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const url = new URL(request.url ?? '/', 'http://127.0.0.1');
        const body = Buffer.concat(chunks).toString('utf8');
        received.push({ method: request.method ?? '', path: url.pathname, query: url.searchParams, headers: request.headers, body });
        const json = (status: number, value: unknown) => {
          response.writeHead(status, { 'content-type': 'application/json' });
          response.end(JSON.stringify(value));
        };
        if (request.method === 'GET' && url.pathname === '/woo/wp-json/wc/v3/products') {
          const sku = url.searchParams.get('sku');
          json(200, sku === 'WOO-1' ? [{ id: 501, sku }] : []);
          return;
        }
        if (request.method === 'PUT' && url.pathname === '/woo/wp-json/wc/v3/products/501') {
          if (failWooStockUpdate) {
            response.writeHead(500, { 'content-type': 'text/plain' });
            response.end('woo stock write failed');
            return;
          }
          json(200, { id: 501 });
          return;
        }
        if (request.method === 'POST' && url.pathname === '/shopify/admin/api/2024-10/graphql.json') {
          let query = '';
          try { query = String((JSON.parse(body) as { variables?: { query?: string } }).variables?.query ?? ''); } catch { /* Handled below. */ }
          json(200, {
            data: { productVariants: { nodes: query.includes('SHOP-1')
              ? [{ id: 'gid://shopify/ProductVariant/111', inventoryItem: { id: 'gid://shopify/InventoryItem/222' } }]
              : [] } },
          });
          return;
        }
        if (request.method === 'POST' && url.pathname === '/shopify/admin/api/2024-10/inventory_levels/set.json') {
          json(200, { inventory_level: { available: 4 } });
          return;
        }
        if (request.method === 'POST' && url.pathname === '/webhook') {
          response.writeHead(200, { 'content-type': 'text/plain' });
          response.end('ok');
          return;
        }
        response.writeHead(404, { 'content-type': 'text/plain' });
        response.end('not found');
      });
    });
    await new Promise<void>(resolve => { store?.listen(0, '127.0.0.1', () => resolve()); });
    const address = store.address() as AddressInfo;
    storeBase = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    try {
      if (store) {
        store.closeAllConnections();
        await new Promise<void>(resolve => { store?.close(() => resolve()); });
      }
      if (app) await app.close();
      if (db) await db.destroy();
    } finally {
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try {
          await admin.connect();
          await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${databaseName}' AND pid<>pg_backend_pid()`);
          await admin.query(`DROP DATABASE "${databaseName}"`);
        } finally { await admin.end(); }
      }
    }
  });

  it('uses WooCommerce and Shopify store APIs for stock snapshots and queues changes automatically', async () => {
    if (!app || !db) throw new Error('Store connector test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: {
      email: 'store-connector-admin@example.test', password,
    } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const location: string = login.json().active_location_id;
    expect((await inject({ method: 'POST', url: '/api/v1/users', payload: {
      display_name: 'Store Connector Manager', email: 'store-connector-manager@example.test', password, role: 'Manager', location_id: location,
    } })).statusCode).toBe(201);
    const managerLogin = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: {
      email: 'store-connector-manager@example.test', password,
    } });
    expect(managerLogin.statusCode).toBe(200);
    const managerCookie = String(managerLogin.headers['set-cookie']).split(';')[0];
    const managerInject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: managerCookie, origin: 'http://localhost:80' } });
    const secondLocation = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Shopify branch', code: 'SHOP-B', timezone: 'UTC' } });
    expect(secondLocation.statusCode).toBe(201);
    const shopifyLocation: string = secondLocation.json().id;

    const makeProduct = async (sku: string, name: string, initialStock: string, stockLocation: string) => {
      const product = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: {
        sku, name, product_type: 'part_bulk', default_sale_price: '20.00', default_cost: '4.0000',
      } });
      expect(product.statusCode).toBe(201);
      const productId: string = product.json().id;
      expect((await inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: {
        location_id: stockLocation, product_id: productId, quantity: initialStock, unit_cost: '4.0000', reason: 'opening',
      } })).statusCode).toBe(201);
      return productId;
    };
    const wooProductId = await makeProduct('WOO-1', 'Woo widget', '7', location);
    await makeProduct('SHOP-1', 'Shopify widget', '4', shopifyLocation);

    const connectorUrl = '/api/v1/commerce/connector';
    const wooBase = {
      location_id: location, platform: 'woocommerce', webhook_url: `${storeBase}/webhook`, api_url: `${storeBase}/woo`,
      api_key: 'ck_test', secret: 'cs_secret_123', enabled: true, auto_stock_sync: false,
    };
    // Store API validation: WooCommerce needs a consumer key, and Shopify needs a numeric location ID.
    expect((await managerInject({ method: 'PUT', url: connectorUrl, payload: { ...wooBase, api_key: undefined } })).statusCode).toBe(400);
    expect((await inject({ method: 'PUT', url: connectorUrl, payload: {
      location_id: shopifyLocation, platform: 'shopify', webhook_url: `${storeBase}/webhook`, api_url: `${storeBase}/shopify`,
      secret: 'shpat_test_token_123', enabled: true, auto_stock_sync: true,
    } })).statusCode).toBe(400);
    expect((await inject({ method: 'PUT', url: connectorUrl, payload: {
      location_id: shopifyLocation, platform: 'shopify', webhook_url: `${storeBase}/webhook`, api_url: `${storeBase}/shopify`,
      secret: 'shpat_test_token_123', external_location_id: 'not-a-number', enabled: true, auto_stock_sync: true,
    } })).statusCode).toBe(400);

    const savedWoo = await managerInject({ method: 'PUT', url: connectorUrl, payload: wooBase });
    expect(savedWoo.statusCode).toBe(200);
    expect(savedWoo.json().connector).toMatchObject({
      platform: 'woocommerce', api_url: `${storeBase}/woo`, api_key_configured: true, secret_configured: true,
      auto_stock_sync: false, enabled: true,
    });
    expect(JSON.stringify(savedWoo.json())).not.toContain('ck_test');
    expect(JSON.stringify(savedWoo.json())).not.toContain('cs_secret_123');

    // Automatic sync is off: a stock change queues nothing.
    const bin = await inject({ method: 'POST', url: '/api/v1/inventory/bins', payload: { location_id: location, code: 'SC-BIN', name: 'Store shelf' } });
    expect(bin.statusCode).toBe(201);
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/receipts', payload: {
      location_id: location, product_id: wooProductId, bin_id: bin.json().id, quantity: '1', unit_cost: '4.00',
    } })).statusCode).toBe(201);
    expect(await processAllDueCommerceSync(database)).toEqual({ location_count: 0, processed: 0, sent: 0, failed: 0 });
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM commerce_sync_jobs WHERE location_id=${location}`.execute(database)).rows[0]?.n).toBe(0);

    // Turn on automatic stock sync without resending credentials; the next run queues and sends available stock 8.
    expect((await managerInject({ method: 'PUT', url: connectorUrl, payload: {
      location_id: location, platform: 'woocommerce', webhook_url: `${storeBase}/webhook`, api_url: `${storeBase}/woo`,
      enabled: true, auto_stock_sync: true,
    } })).statusCode).toBe(200);
    received.length = 0;
    expect(await processAllDueCommerceSync(database)).toEqual({ location_count: 1, processed: 1, sent: 1, failed: 0 });
    expect(received.map(item => `${item.method} ${item.path}`)).toEqual([
      'GET /woo/wp-json/wc/v3/products',
      'PUT /woo/wp-json/wc/v3/products/501',
    ]);
    expect(received[0]?.query.get('sku')).toBe('WOO-1');
    expect(received[0]?.headers.authorization).toBe(`Basic ${Buffer.from('ck_test:cs_secret_123').toString('base64')}`);
    expect(JSON.parse(received[1]?.body ?? '{}')).toEqual({ manage_stock: true, stock_quantity: 8 });
    const firstJobs = (await sql<{ id: string; status: string; created_by: string | null; payload: { items: { sku: string; available: string }[] } }>`
      SELECT id, status, created_by, payload FROM commerce_sync_jobs WHERE location_id=${location} ORDER BY created_at`.execute(database)).rows;
    expect(firstJobs).toHaveLength(1);
    expect(firstJobs[0]).toMatchObject({ status: 'sent', created_by: null });
    expect(firstJobs[0]?.payload.items).toContainEqual(expect.objectContaining({ sku: 'WOO-1', available: '8.000' }));

    // Unchanged stock queues no job on the next scheduler run.
    received.length = 0;
    expect(await processAllDueCommerceSync(database)).toEqual({ location_count: 0, processed: 0, sent: 0, failed: 0 });
    expect(received).toHaveLength(0);

    // A stock change queues and sends the new quantity.
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/receipts', payload: {
      location_id: location, product_id: wooProductId, bin_id: bin.json().id, quantity: '2', unit_cost: '4.00',
    } })).statusCode).toBe(201);
    received.length = 0;
    expect(await processAllDueCommerceSync(database)).toEqual({ location_count: 1, processed: 1, sent: 1, failed: 0 });
    expect(JSON.parse(received[1]?.body ?? '{}')).toEqual({ manage_stock: true, stock_quantity: 10 });

    // A failed store write stays pending; a further stock change while it is pending does not pile up jobs.
    failWooStockUpdate = true;
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/receipts', payload: {
      location_id: location, product_id: wooProductId, bin_id: bin.json().id, quantity: '1', unit_cost: '4.00',
    } })).statusCode).toBe(201);
    const failed = await processAllDueCommerceSync(database);
    expect(failed).toEqual({ location_count: 1, processed: 1, sent: 0, failed: 0 });
    const pendingAfterFail = (await sql<{ id: string; status: string; attempts: number; last_error: string | null }>`
      SELECT id, status, attempts, last_error FROM commerce_sync_jobs WHERE location_id=${location} ORDER BY created_at DESC LIMIT 1`.execute(database)).rows[0];
    expect(pendingAfterFail).toMatchObject({ status: 'pending', attempts: 1 });
    expect(pendingAfterFail?.last_error).toContain('WooCommerce stock update failed with status 500');
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/receipts', payload: {
      location_id: location, product_id: wooProductId, bin_id: bin.json().id, quantity: '1', unit_cost: '4.00',
    } })).statusCode).toBe(201);
    expect(await processAllDueCommerceSync(database)).toEqual({ location_count: 0, processed: 0, sent: 0, failed: 0 });
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM commerce_sync_jobs WHERE location_id=${location} AND status='pending'`.execute(database)).rows[0]?.n).toBe(1);
    failWooStockUpdate = false;

    // Configure Shopify: resolve the SKU through Admin GraphQL, then set the inventory level at the saved location.
    const savedShopify = await inject({ method: 'PUT', url: connectorUrl, payload: {
      location_id: shopifyLocation, platform: 'shopify', webhook_url: `${storeBase}/webhook`, api_url: `${storeBase}/shopify`,
      external_location_id: '9001', secret: 'shpat_test_token_123', enabled: true, auto_stock_sync: true,
    } });
    expect(savedShopify.statusCode).toBe(200);
    expect(savedShopify.json().connector).toMatchObject({
      platform: 'shopify', api_url: `${storeBase}/shopify`, external_location_id: '9001',
      api_key_configured: false, secret_configured: true, auto_stock_sync: true,
    });
    received.length = 0;
    expect(await processAllDueCommerceSync(database)).toEqual({ location_count: 1, processed: 1, sent: 1, failed: 0 });
    expect(received.map(item => `${item.method} ${item.path}`)).toEqual([
      'POST /shopify/admin/api/2024-10/graphql.json',
      'POST /shopify/admin/api/2024-10/inventory_levels/set.json',
    ]);
    expect(received[0]?.headers['x-shopify-access-token']).toBe('shpat_test_token_123');
    expect(JSON.parse(received[0]?.body ?? '{}')).toMatchObject({ variables: { query: 'sku:"SHOP-1"' } });
    expect(received[1]?.headers['x-shopify-access-token']).toBe('shpat_test_token_123');
    expect(JSON.parse(received[1]?.body ?? '{}')).toEqual({ location_id: 9001, inventory_item_id: 222, available: 4 });
    const shopifyJobs = (await sql<{ status: string; created_by: string | null }>`SELECT status, created_by FROM commerce_sync_jobs
      WHERE location_id=${shopifyLocation} ORDER BY created_at`.execute(database)).rows;
    expect(shopifyJobs).toEqual([{ status: 'sent', created_by: null }]);

    // Clear the earlier failed WooCommerce job, then sell out all stock. The snapshot must still include
    // WOO-1 at zero so the store receives stock_quantity 0.
    await sql`UPDATE commerce_sync_jobs SET next_attempt_at=now() - interval '1 second'
      WHERE location_id=${location} AND status='pending'`.execute(database);
    received.length = 0;
    expect(await processAllDueCommerceSync(database)).toEqual({ location_count: 1, processed: 1, sent: 1, failed: 0 });
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: {
      location_id: location, product_id: wooProductId, quantity: '-7', reason: 'sellout',
    } })).statusCode).toBe(201);
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: {
      location_id: location, product_id: wooProductId, bin_id: bin.json().id, quantity: '-5', reason: 'sellout',
    } })).statusCode).toBe(201);
    received.length = 0;
    expect(await processAllDueCommerceSync(database)).toEqual({ location_count: 1, processed: 1, sent: 1, failed: 0 });
    expect(received.map(item => `${item.method} ${item.path}`)).toEqual([
      'GET /woo/wp-json/wc/v3/products',
      'PUT /woo/wp-json/wc/v3/products/501',
    ]);
    expect(received[0]?.query.get('sku')).toBe('WOO-1');
    expect(JSON.parse(received[1]?.body ?? '{}')).toEqual({ manage_stock: true, stock_quantity: 0 });
    const selloutJob = (await sql<{ status: string; payload: { items: { sku: string; quantity_on_hand: string; available: string }[] } }>`
      SELECT status, payload FROM commerce_sync_jobs WHERE location_id=${location} ORDER BY created_at DESC LIMIT 1`.execute(database)).rows[0];
    expect(selloutJob?.status).toBe('sent');
    expect(selloutJob?.payload.items).toContainEqual(expect.objectContaining({
      sku: 'WOO-1', quantity_on_hand: '0.000', available: '0.000',
    }));

    // A terminal failure clears the saved hash, so unchanged stock is queued and sent on the next run.
    failWooStockUpdate = true;
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: {
      location_id: location, product_id: wooProductId, quantity: '1', reason: 'terminal retry',
    } })).statusCode).toBe(201);
    expect(await processAllDueCommerceSync(database)).toEqual({ location_count: 1, processed: 1, sent: 0, failed: 0 });
    await sql`UPDATE commerce_sync_jobs SET attempts=max_attempts-1, next_attempt_at=now() - interval '1 second'
      WHERE location_id=${location} AND status='pending'`.execute(database);
    expect(await processAllDueCommerceSync(database)).toEqual({ location_count: 1, processed: 1, sent: 0, failed: 1 });
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM commerce_stock_sync_state WHERE location_id=${location}`.execute(database)).rows[0]?.n).toBe(0);
    const terminalJob = (await sql<{ status: string; attempts: number }>`SELECT status, attempts FROM commerce_sync_jobs
      WHERE location_id=${location} ORDER BY created_at DESC LIMIT 1`.execute(database)).rows[0];
    expect(terminalJob).toMatchObject({ status: 'failed', attempts: 5 });
    failWooStockUpdate = false;
    received.length = 0;
    expect(await processAllDueCommerceSync(database)).toEqual({ location_count: 1, processed: 1, sent: 1, failed: 0 });
    expect(received.map(item => `${item.method} ${item.path}`)).toEqual([
      'GET /woo/wp-json/wc/v3/products',
      'PUT /woo/wp-json/wc/v3/products/501',
    ]);
    expect(JSON.parse(received[1]?.body ?? '{}')).toEqual({ manage_stock: true, stock_quantity: 1 });
    const retriedJob = (await sql<{ status: string; attempts: number }>`SELECT status, attempts FROM commerce_sync_jobs
      WHERE location_id=${location} ORDER BY created_at DESC LIMIT 1`.execute(database)).rows[0];
    expect(retriedJob).toMatchObject({ status: 'sent', attempts: 1 });
  });
});
