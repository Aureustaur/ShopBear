import { createHmac, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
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
const databaseName = `commerce_sync_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const originalWebhookSecret = process.env.COMMERCE_WEBHOOK_SECRET;

type Received = { method: string; url: string; headers: IncomingMessage['headers']; body: string };
const received: Received[] = [];
let store: Server | undefined;
let storeStatus = 200;
let storeUrl = '';

describe('commerce outbound sync, store connector, and shipping labels', () => {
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
    await createFirstAdmin(db, 'Sync Admin', 'sync-admin@example.test', 'sync-test-password');
    app = await buildApp(db);

    store = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({
          method: request.method ?? '', url: request.url ?? '', headers: request.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        response.statusCode = storeStatus;
        response.end(storeStatus === 200 ? 'ok' : 'store failed');
      });
    });
    await new Promise<void>(resolve => store?.listen(0, '127.0.0.1', () => resolve()));
    const address = store.address();
    if (!address || typeof address === 'string') throw new Error('Test store server did not start');
    storeUrl = `http://127.0.0.1:${address.port}/shopbear/sync`;
  });

  afterAll(async () => {
    try {
      if (store) await new Promise<void>(resolve => store?.close(() => resolve()));
      if (app) await app.close();
      if (db) await db.destroy();
    } finally {
      if (originalWebhookSecret === undefined) delete process.env.COMMERCE_WEBHOOK_SECRET;
      else process.env.COMMERCE_WEBHOOK_SECRET = originalWebhookSecret;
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

  it('saves connector settings, queues and retries outbound jobs with signatures, and records shipments with labels', async () => {
    if (!app || !db) throw new Error('Commerce sync test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'sync-admin@example.test', password: 'sync-test-password' } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password: 'sync-test-password' } });
      expect(response.statusCode).toBe(200);
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };
    const location: string = login.json().active_location_id;
    expect((await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Second sync location', code: 'SYNC-2', timezone: 'UTC' } })).statusCode).toBe(201);
    for (const [name, email, role] of [['Sync Manager', 'sync-manager@example.test', 'Manager'], ['Sync Counter', 'sync-counter@example.test', 'Counter'], ['Sync Tech', 'sync-tech@example.test', 'Tech']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password: 'sync-test-password', role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('sync-manager@example.test');
    const counterInject = await loginAs('sync-counter@example.test');
    const techInject = await loginAs('sync-tech@example.test');

    const product = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'SYNC-BELT', name: 'Sync belt', product_type: 'part_bulk', default_sale_price: '25.00', default_cost: '5.0000' } });
    expect(product.statusCode).toBe(201);
    const productId: string = product.json().id;
    const bin = await inject({ method: 'POST', url: '/api/v1/inventory/bins', payload: { location_id: location, code: 'SYNC-BIN', name: 'Sync shelf' } });
    expect(bin.statusCode).toBe(201);
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/receipts', payload: { location_id: location, product_id: productId, bin_id: bin.json().id, quantity: '6', unit_cost: '5.00' } })).statusCode).toBe(201);

    const connectorUrl = (loc: string) => `/api/v1/commerce/connector?location_id=${loc}`;
    const emptyConnector = await counterInject({ method: 'GET', url: connectorUrl(location) });
    expect(emptyConnector.statusCode).toBe(200);
    expect(emptyConnector.json()).toMatchObject({ location_id: location, connector: null });
    expect(emptyConnector.json().notes.length).toBeGreaterThan(0);
    expect((await techInject({ method: 'GET', url: connectorUrl(location) })).statusCode).toBe(403);
    expect((await counterInject({ method: 'GET', url: `/api/v1/commerce/sync/jobs?location_id=${location}` })).statusCode).toBe(200);

    // Queueing stock without an enabled connector creates no job.
    const beforeConnector = await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/stock', payload: { location_id: location } });
    expect(beforeConnector.statusCode).toBe(201);
    expect(beforeConnector.json()).toMatchObject({ queued: false, job: null });
    expect(beforeConnector.json().reason).toContain('not configured');

    // Connector validation and RBAC.
    const connectorPayload = { location_id: location, platform: 'woocommerce', webhook_url: storeUrl, secret: 'sync-secret-123', enabled: true };
    expect((await techInject({ method: 'PUT', url: '/api/v1/commerce/connector', payload: connectorPayload })).statusCode).toBe(403);
    expect((await managerInject({ method: 'PUT', url: '/api/v1/commerce/connector', payload: { ...connectorPayload, webhook_url: 'ftp://store.example.test' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'PUT', url: '/api/v1/commerce/connector', payload: { ...connectorPayload, secret: 'short' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'PUT', url: '/api/v1/commerce/connector', payload: { ...connectorPayload, secret: undefined } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'PUT', url: '/api/v1/commerce/connector', payload: connectorPayload })).statusCode).toBe(200);
    const savedConnector = await counterInject({ method: 'GET', url: connectorUrl(location) });
    expect(savedConnector.statusCode).toBe(200);
    expect(savedConnector.json().connector).toMatchObject({ platform: 'woocommerce', webhook_url: storeUrl, enabled: true, secret_configured: true });
    expect(savedConnector.json().connector.secret).toBeUndefined();
    expect(JSON.stringify(savedConnector.json())).not.toContain('sync-secret-123');

    // Saving without a new secret keeps the saved secret.
    expect((await managerInject({ method: 'PUT', url: '/api/v1/commerce/connector', payload: { ...connectorPayload, secret: undefined, platform: 'custom' } })).statusCode).toBe(200);
    const storedSecret = (await sql<{ secret: string }>`SELECT secret FROM commerce_connectors WHERE location_id=${location}`.execute(database)).rows[0]?.secret;
    expect(storedSecret).toBe('sync-secret-123');
    const connectorAudits = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='commerce_connector.update' AND location_id=${location}`.execute(database)).rows[0]?.n;
    expect(connectorAudits).toBe(2);

    // Stock snapshot queue: payload lists on-hand and available after reservations.
    expect((await techInject({ method: 'POST', url: '/api/v1/commerce/sync/stock', payload: { location_id: location } })).statusCode).toBe(403);
    const queued = await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/stock', payload: { location_id: location } });
    expect(queued.statusCode).toBe(201);
    expect(queued.json().queued).toBe(true);
    const stockJob = queued.json().job;
    expect(stockJob).toMatchObject({ job_type: 'stock_snapshot', status: 'pending', attempts: 0, max_attempts: 5 });
    expect(stockJob.payload).toMatchObject({ event: 'stock.update', location_id: location });
    expect(stockJob.payload.items).toContainEqual(expect.objectContaining({ product_id: productId, sku: 'SYNC-BELT', quantity_on_hand: '6.000', available: '6.000' }));
    // The job payload is immutable.
    await expect(sql`UPDATE commerce_sync_jobs SET payload='{}'::jsonb WHERE id=${stockJob.id}`.execute(database)).rejects.toThrow(/payload cannot change/i);

    // Process the job: it sends one signed POST with the exact payload body.
    received.length = 0;
    storeStatus = 200;
    const run = await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/run', payload: { location_id: location } });
    expect(run.statusCode).toBe(200);
    expect(run.json()).toMatchObject({ processed: 1, sent: 1, failed: 0 });
    expect(received).toHaveLength(1);
    expect(received[0]?.method).toBe('POST');
    expect(received[0]?.url).toBe('/shopbear/sync');
    const signature = createHmac('sha256', 'sync-secret-123').update(received[0]?.body ?? '').digest('hex');
    expect(received[0]?.headers['x-shopbear-signature']).toBe(signature);
    expect(received[0]?.headers['x-shopbear-event']).toBe('stock_snapshot');
    expect(JSON.parse(received[0]?.body ?? '{}')).toMatchObject({ event: 'stock.update', location_id: location });
    const sentJob = (await sql<{ status: string; attempts: number; sent_at: string | null; last_error: string | null }>`SELECT status, attempts, sent_at::text AS sent_at, last_error FROM commerce_sync_jobs WHERE id=${stockJob.id}`.execute(database)).rows[0];
    expect(sentJob).toMatchObject({ status: 'sent', attempts: 1, last_error: null });
    expect(sentJob?.sent_at).toBeTruthy();
    const sendAudits = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='commerce_sync.send' AND location_id=${location}`.execute(database)).rows[0]?.n;
    expect(sendAudits).toBe(1);

    // Failure and retry backoff: a job stays pending with an error and a future next attempt time.
    storeStatus = 500;
    received.length = 0;
    const retryQueued = await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/stock', payload: { location_id: location } });
    const retryJobId: string = retryQueued.json().job.id;
    const firstFail = await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/run', payload: { location_id: location } });
    expect(firstFail.statusCode).toBe(200);
    expect(firstFail.json()).toMatchObject({ processed: 1, sent: 0, failed: 0 });
    const afterFail = (await sql<{ status: string; attempts: number; last_error: string | null; next_attempt_at: string | null }>`SELECT status, attempts, last_error, next_attempt_at::text AS next_attempt_at FROM commerce_sync_jobs WHERE id=${retryJobId}`.execute(database)).rows[0];
    expect(afterFail).toMatchObject({ status: 'pending', attempts: 1 });
    expect(afterFail?.last_error).toContain('500');
    expect(afterFail?.next_attempt_at).toBeTruthy();
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM admin_alerts WHERE organization_id=(SELECT organization_id FROM commerce_sync_jobs WHERE id=${retryJobId}) AND kind='commerce_sync_failed'`.execute(database)).rows[0]?.n).toBe(0);
    // A second run right away does not send again because the backoff has not elapsed.
    const immediate = await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/run', payload: { location_id: location } });
    expect(immediate.json()).toMatchObject({ processed: 0 });
    // Advance the clock for each retry until the job is marked failed after five attempts.
    for (let attempt = 2; attempt <= 5; attempt++) {
      await sql`UPDATE commerce_sync_jobs SET next_attempt_at=now() - interval '1 second' WHERE id=${retryJobId}`.execute(database);
      const retried = await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/run', payload: { location_id: location } });
      expect(retried.statusCode).toBe(200);
      expect(retried.json().processed).toBe(1);
    }
    const failedJob = (await sql<{ status: string; attempts: number; last_error: string | null; next_attempt_at: string | null }>`SELECT status, attempts, last_error, next_attempt_at::text AS next_attempt_at FROM commerce_sync_jobs WHERE id=${retryJobId}`.execute(database)).rows[0];
    expect(failedJob).toMatchObject({ status: 'failed', attempts: 5 });
    expect(failedJob?.last_error).toContain('500');
    expect(failedJob?.next_attempt_at).toBeNull();
    const exhaustedAlerts = (await sql<{ id: string; message: string }>`SELECT id, message FROM admin_alerts
      WHERE organization_id=(SELECT organization_id FROM commerce_sync_jobs WHERE id=${retryJobId}) AND kind='commerce_sync_failed'`.execute(database)).rows;
    expect(exhaustedAlerts).toHaveLength(1);
    expect(exhaustedAlerts[0]?.message).toContain(retryJobId);
    expect(exhaustedAlerts[0]?.message).toContain('500');
    await sql`UPDATE commerce_sync_jobs SET next_attempt_at=now() - interval '1 second' WHERE id=${retryJobId}`.execute(database);
    const afterExhausted = await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/run', payload: { location_id: location } });
    expect(afterExhausted.json()).toMatchObject({ processed: 0 });

    // Shipping: carrier and tracking must be sent together, only when shipping.
    const sendWebhook = (payload: unknown) => {
      const body = JSON.stringify(payload);
      const webhookSignature = createHmac('sha256', 'test-only-webhook-secret').update(body).digest('hex');
      return server.inject({
        method: 'POST', url: '/api/v1/webhooks/commerce/shopstore',
        headers: { 'content-type': 'application/json', 'x-shopbear-signature': webhookSignature }, payload: body,
      });
    };
    const order = await sendWebhook({
      event_id: 'sync-evt-1', location_id: location, external_id: 'SYNC-ORDER-1',
      customer_name: 'Buyer <b>& "Co"', currency: 'USD',
      lines: [{ product_id: productId, quantity: '2', unit_price: '25.00' }],
    });
    expect(order.statusCode).toBe(201);
    const orderId: string = order.json().id;
    const advanceUrl = `/api/v1/fulfillment/orders/${orderId}/advance?location_id=${location}`;
    expect((await managerInject({ method: 'POST', url: advanceUrl, payload: { to: 'picking', carrier: 'UPS', tracking_number: '1Z' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: advanceUrl, payload: { to: 'picking' } })).statusCode).toBe(200);
    expect((await managerInject({ method: 'POST', url: advanceUrl, payload: { to: 'packed' } })).statusCode).toBe(200);
    expect((await managerInject({ method: 'POST', url: advanceUrl, payload: { to: 'shipped', carrier: 'UPS' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: advanceUrl, payload: { to: 'shipped', carrier: 'UPS', tracking_number: '1Z999', note: 'Front desk' } })).statusCode).toBe(200);
    const shippedOrder = await managerInject({ method: 'GET', url: `/api/v1/fulfillment/orders/${orderId}?location_id=${location}` });
    expect(shippedOrder.statusCode).toBe(200);
    expect(shippedOrder.json()).toMatchObject({ status: 'shipped', carrier: 'UPS', tracking_number: '1Z999', shipment_note: 'Front desk' });
    // The shipment row exists, is immutable, and queued a tracking job in the same transaction.
    const shipmentRows = (await sql<{ id: string; carrier: string; tracking_number: string }>`SELECT id, carrier, tracking_number FROM online_order_shipments WHERE order_id=${orderId}`.execute(database)).rows;
    expect(shipmentRows).toHaveLength(1);
    await expect(sql`UPDATE online_order_shipments SET carrier='DHL' WHERE order_id=${orderId}`.execute(database)).rejects.toThrow(/immutable/i);
    const trackingJobs = (await sql<{ id: string; job_type: string; payload: Record<string, unknown>; status: string }>`SELECT id, job_type, payload, status FROM commerce_sync_jobs
      WHERE location_id=${location} AND job_type='tracking_update' ORDER BY created_at DESC`.execute(database)).rows;
    expect(trackingJobs).toHaveLength(1);
    expect(trackingJobs[0]?.payload).toMatchObject({
      event: 'order.tracking', order_id: orderId, external_id: 'SYNC-ORDER-1', carrier: 'UPS', tracking_number: '1Z999', location_id: location,
    });
    expect((trackingJobs[0]?.payload.lines as unknown[])).toHaveLength(1);
    const shipmentAudit = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='fulfillment.shipment.create' AND location_id=${location}`.execute(database)).rows[0]?.n;
    expect(shipmentAudit).toBe(1);

    // Shipping label: technician gets 403, wrong location 403, shipped order returns escaped printable HTML.
    const labelUrl = (loc: string) => `/api/v1/fulfillment/orders/${orderId}/shipping-label?location_id=${loc}`;
    expect((await techInject({ method: 'GET', url: labelUrl(location) })).statusCode).toBe(403);
    const otherLocation: string = (await sql<{ id: string }>`SELECT id FROM locations WHERE organization_id=(SELECT organization_id FROM online_orders WHERE id=${orderId}) AND id<>${location} LIMIT 1`.execute(database)).rows[0]?.id ?? '';
    expect((await managerInject({ method: 'GET', url: labelUrl(otherLocation) })).statusCode).toBe(403);
    expect((await server.inject({ method: 'GET', url: labelUrl(location) })).statusCode).toBe(401);
    const label = await counterInject({ method: 'GET', url: labelUrl(location) });
    expect(label.statusCode).toBe(200);
    expect(label.headers['content-type']).toContain('text/html');
    expect(String(label.headers['content-security-policy'])).toContain("default-src 'none'");
    expect(label.body).toContain('Print label');
    expect(label.body).toContain('UPS');
    expect(label.body).toContain('1Z999');
    expect(label.body).toContain('Buyer &lt;b&gt;&amp; &quot;Co&quot;');
    expect(label.body).not.toContain('Buyer <b>');

    // Process the tracking job and verify the signed outbound payload.
    received.length = 0;
    storeStatus = 200;
    await sql`UPDATE commerce_sync_jobs SET next_attempt_at=NULL WHERE id=${trackingJobs[0]?.id}`.execute(database);
    const runTracking = await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/run', payload: { location_id: location } });
    expect(runTracking.statusCode).toBe(200);
    expect(runTracking.json()).toMatchObject({ processed: 1, sent: 1, failed: 0 });
    expect(received).toHaveLength(1);
    expect(received[0]?.headers['x-shopbear-event']).toBe('tracking_update');
    expect(JSON.parse(received[0]?.body ?? '{}')).toMatchObject({ event: 'order.tracking', tracking_number: '1Z999', carrier: 'UPS' });

    // An order shipped without carrier details has no label, and an unshipped order returns 409.
    const secondOrder = await sendWebhook({
      event_id: 'sync-evt-2', location_id: location, external_id: 'SYNC-ORDER-2', customer_name: 'Second Buyer', currency: 'USD',
      lines: [{ product_id: productId, quantity: '1', unit_price: '25.00' }],
    });
    expect(secondOrder.statusCode).toBe(201);
    const secondId: string = secondOrder.json().id;
    expect((await managerInject({ method: 'GET', url: `/api/v1/fulfillment/orders/${secondId}/shipping-label?location_id=${location}` })).statusCode).toBe(409);
    for (const to of ['picking', 'packed', 'shipped']) {
      expect((await managerInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${secondId}/advance?location_id=${location}`, payload: { to } })).statusCode).toBe(200);
    }
    const noShipment = await managerInject({ method: 'GET', url: `/api/v1/fulfillment/orders/${secondId}/shipping-label?location_id=${location}` });
    expect(noShipment.statusCode).toBe(409);
    expect(noShipment.json().error).toContain('carrier and tracking');
    // Clear the second order's tracking job, then disable the connector with a pending job.
    received.length = 0;
    storeStatus = 200;
    await sql`UPDATE commerce_sync_jobs SET next_attempt_at=now() - interval '1 second' WHERE location_id=${location} AND status='pending'`.execute(database);
    expect((await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/run', payload: { location_id: location } })).statusCode).toBe(200);
    expect((await managerInject({ method: 'PUT', url: '/api/v1/commerce/connector', payload: connectorPayload })).statusCode).toBe(200);
    const pendingQueued = await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/stock', payload: { location_id: location } });
    expect(pendingQueued.statusCode).toBe(201);
    const disabledJobId: string = pendingQueued.json().job.id;
    expect((await managerInject({ method: 'PUT', url: '/api/v1/commerce/connector', payload: { ...connectorPayload, enabled: false } })).statusCode).toBe(200);
    const disabledRun = await counterInject({ method: 'POST', url: '/api/v1/commerce/sync/run', payload: { location_id: location } });
    expect(disabledRun.statusCode).toBe(200);
    expect(disabledRun.json()).toMatchObject({ processed: 1, sent: 0, failed: 1 });
    const disabledAlerts = (await sql<{ message: string }>`SELECT message FROM admin_alerts
      WHERE organization_id=(SELECT organization_id FROM commerce_sync_jobs WHERE id=${disabledJobId})
        AND kind='commerce_sync_failed' AND message LIKE ${`%${disabledJobId}%`}`.execute(database)).rows;
    expect(disabledAlerts).toHaveLength(1);
    expect(disabledAlerts[0]?.message).toContain(disabledJobId);
    expect(disabledAlerts[0]?.message).toContain('disabled');

    // Jobs list endpoint returns both job types with the notes.
    const jobsList = await counterInject({ method: 'GET', url: `/api/v1/commerce/sync/jobs?location_id=${location}` });
    expect(jobsList.statusCode).toBe(200);
    expect(jobsList.json().jobs.length).toBeGreaterThanOrEqual(3);
    expect(jobsList.json().notes.length).toBeGreaterThan(0);
  });
});
