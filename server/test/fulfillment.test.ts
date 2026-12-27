import { createHmac, randomBytes } from 'node:crypto';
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
const databaseName = `fulfillment_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const originalWebhookSecret = process.env.COMMERCE_WEBHOOK_SECRET;

describe('commerce webhook and fulfillment queue', () => {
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
    await createFirstAdmin(db, 'Fulfill Admin', 'fulfill-admin@example.test', 'fulfill-test-password');
    app = await buildApp(db);
  });
  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          for (let i = 0; i < 14; i++) await migrate(db, 'down');
        } finally { await db.destroy(); }
      }
    } finally {
      if (originalWebhookSecret === undefined) delete process.env.COMMERCE_WEBHOOK_SECRET;
      else process.env.COMMERCE_WEBHOOK_SECRET = originalWebhookSecret;
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('verifies signatures, creates orders once, and enforces queue transitions and RBAC', async () => {
    if (!app || !db) throw new Error('Fulfillment test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'fulfill-admin@example.test', password: 'fulfill-test-password' } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password: 'fulfill-test-password' } });
      expect(response.statusCode).toBe(200);
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };
    const location: string = login.json().active_location_id;
    const second = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Other fulfill location', code: 'FUL-OTHER', timezone: 'UTC' } });
    expect(second.statusCode).toBe(201);
    const otherLocation: string = second.json().id;

    expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Fulfill Manager', email: 'fulfill-manager@example.test', password: 'fulfill-test-password', role: 'Manager', location_id: location } })).statusCode).toBe(201);
    expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Fulfill Counter', email: 'fulfill-counter@example.test', password: 'fulfill-test-password', role: 'Counter', location_id: location } })).statusCode).toBe(201);
    expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Fulfill Tech', email: 'fulfill-tech@example.test', password: 'fulfill-test-password', role: 'Tech', location_id: location } })).statusCode).toBe(201);
    const managerInject = await loginAs('fulfill-manager@example.test');
    const counterInject = await loginAs('fulfill-counter@example.test');
    const techInject = await loginAs('fulfill-tech@example.test');

    const product = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'FUL-BELT', name: 'Online belt', product_type: 'part_bulk', default_sale_price: '25.00', default_cost: '5.0000' } });
    expect(product.statusCode).toBe(201);
    const productId: string = product.json().id;
    const bin = await inject({ method: 'POST', url: '/api/v1/inventory/bins', payload: { location_id: location, code: 'FUL-BIN', name: 'Online shelf' } });
    expect(bin.statusCode).toBe(201);
    const binId: string = bin.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/receipts', payload: { location_id: location, product_id: productId, bin_id: binId, quantity: '6', unit_cost: '5.00' } })).statusCode).toBe(201);

    const secret = 'test-only-webhook-secret';
    const sendWebhook = (payload: unknown, options: { signature?: string | null; content?: boolean } = {}) => {
      const body = JSON.stringify(payload);
      const signature = options.signature === undefined
        ? createHmac('sha256', secret).update(body).digest('hex')
        : options.signature;
      return server.inject({
        method: 'POST', url: '/api/v1/webhooks/commerce/shopstore',
        headers: { 'content-type': 'application/json', ...(signature ? { 'x-shopbear-signature': signature } : {}) },
        payload: body,
      });
    };

    const otherSecret = 'test-only-webhook-secret';
    const orderPayload = (eventId: string, externalId: string, overrides: Record<string, unknown> = {}) => ({
      event_id: eventId, location_id: location, external_id: externalId, customer_name: 'Web Buyer', currency: 'USD',
      lines: [{ product_id: productId, quantity: '2', unit_price: '25.00' }], ...overrides,
    });
    const reservationsFor = async (orderId: string) => (await sql<{ id: string; bin_id: string | null; quantity: string; status: string; inventory_unit_id: string | null }>`
      SELECT id, bin_id, quantity::text AS quantity, status, inventory_unit_id FROM stock_reservations
      WHERE reference_type='online_order' AND reference_id=${orderId} ORDER BY created_at, id`.execute(database)).rows;

    // Missing or bad signature is rejected.
    expect((await sendWebhook(orderPayload('evt-0', 'ext-0'), { signature: null })).statusCode).toBe(401);
    expect((await sendWebhook(orderPayload('evt-0', 'ext-0'), { signature: 'a'.repeat(64) })).statusCode).toBe(401);

    // Unset secret returns 503.
    const savedSecret = process.env.COMMERCE_WEBHOOK_SECRET;
    delete process.env.COMMERCE_WEBHOOK_SECRET;
    expect((await sendWebhook(orderPayload('evt-0', 'ext-0'), { signature: otherSecret })).statusCode).toBe(503);
    if (savedSecret === undefined) delete process.env.COMMERCE_WEBHOOK_SECRET;
    else process.env.COMMERCE_WEBHOOK_SECRET = savedSecret;

    // A valid signed webhook creates the order once.
    const created = await sendWebhook(orderPayload('evt-1', 'ext-1'));
    expect(created.statusCode).toBe(201);
    const orderId: string = created.json().id;
    expect(created.json().total).toBe('50.00');
    expect(created.json().status).toBe('new');
    expect(created.json().lines).toHaveLength(1);
    expect(created.json().duplicate).toBe(false);
    // Intake reserves the order quantity in the bin and leaves the rest available.
    const intakeReservations = await reservationsFor(orderId);
    expect(intakeReservations).toMatchObject([{ bin_id: binId, quantity: '2.000', status: 'active' }]);
    const stockAfterIntake = await counterInject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${productId}` });
    expect(stockAfterIntake.statusCode).toBe(200);
    expect(stockAfterIntake.json()[0].quantity_on_hand).toBe('6.000');
    expect(Number(stockAfterIntake.json()[0].reserved)).toBe(2);
    expect(Number(stockAfterIntake.json()[0].available)).toBe(4);

    // Repeat event returns the same order with 200 and does not create a new row.
    const repeatEvent = await sendWebhook(orderPayload('evt-1', 'ext-1'));
    expect(repeatEvent.statusCode).toBe(200);
    expect(repeatEvent.json().id).toBe(orderId);
    expect(repeatEvent.json().duplicate).toBe(true);
    const repeatExternal = await sendWebhook(orderPayload('evt-2', 'ext-1'));
    expect(repeatExternal.statusCode).toBe(200);
    expect(repeatExternal.json().id).toBe(orderId);
    const count = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM online_orders`.execute(database)).rows[0]?.n;
    expect(count).toBe(1);
    // Repeat events did not reserve stock a second time.
    expect(await reservationsFor(orderId)).toHaveLength(1);

    // Unknown product is rejected and creates no order.
    expect((await sendWebhook(orderPayload('evt-3', 'ext-bad', { lines: [{ product_id: '00000000-0000-4000-8000-000000000000', quantity: '1', unit_price: '1.00' }] }))).statusCode).toBe(404);
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM online_orders WHERE external_id='ext-bad'`.execute(database)).rows[0]?.n).toBe(0);

    // RBAC: Tech has no fulfillment permission.
    expect((await techInject({ method: 'GET', url: `/api/v1/fulfillment/orders?location_id=${location}` })).statusCode).toBe(403);
    expect((await techInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${orderId}/advance?location_id=${location}`, payload: { to: 'picking' } })).statusCode).toBe(403);

    // Manager and Counter can read the open queue.
    const queue = await counterInject({ method: 'GET', url: `/api/v1/fulfillment/orders?location_id=${location}` });
    expect(queue.statusCode).toBe(200);
    expect(queue.json().map((row: { id: string }) => row.id)).toEqual([orderId]);

    // Cross-location access is denied for a manager scoped to the first location.
    expect((await managerInject({ method: 'GET', url: `/api/v1/fulfillment/orders?location_id=${otherLocation}` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'GET', url: `/api/v1/fulfillment/orders/${orderId}?location_id=${otherLocation}` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${orderId}/advance?location_id=${otherLocation}`, payload: { to: 'picking' } })).statusCode).toBe(403);

    // Valid transitions: new -> picking -> packed -> shipped.
    const advance = (to: string) => managerInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${orderId}/advance?location_id=${location}`, payload: { to } });
    expect((await advance('packed')).statusCode).toBe(409);
    expect((await advance('shipped')).statusCode).toBe(409);
    const picking = await advance('picking');
    expect(picking.statusCode).toBe(200);
    expect(picking.json().status).toBe('picking');
    expect(picking.json().shipped_at).toBeNull();
    const packed = await advance('packed');
    expect(packed.statusCode).toBe(200);
    expect(packed.json().status).toBe('packed');
    const shipped = await advance('shipped');
    expect(shipped.statusCode).toBe(200);
    expect(shipped.json().status).toBe('shipped');
    expect(shipped.json().shipped_at).not.toBeNull();
    // Shipping deducts the two order units from stock once.
    const stockAfterShip = (await sql<{ quantity_on_hand: string }>`SELECT quantity_on_hand::text FROM stock_levels
      WHERE location_id=${location} AND product_id=${productId} AND bin_id=${binId}`.execute(database)).rows[0];
    expect(stockAfterShip?.quantity_on_hand).toBe('4.000');
    const shipMovements = async () => (await sql<{ n: number }>`SELECT count(*)::int AS n FROM inventory_movements
      WHERE reference_type='online_order' AND reference_id=${orderId} AND movement_type='online_sale'`.execute(database)).rows[0]?.n;
    expect(await shipMovements()).toBe(1);
    // A repeat ship request is rejected and does not deduct stock twice.
    expect((await advance('shipped')).statusCode).toBe(409);
    expect((await advance('cancelled')).statusCode).toBe(409);
    const stockAfterRepeat = (await sql<{ quantity_on_hand: string }>`SELECT quantity_on_hand::text FROM stock_levels
      WHERE location_id=${location} AND product_id=${productId} AND bin_id=${binId}`.execute(database)).rows[0];
    expect(stockAfterRepeat?.quantity_on_hand).toBe('4.000');
    expect(await shipMovements()).toBe(1);

    // Cancel is allowed before shipped and blocks later moves; returns 409 after cancelled.
    const secondOrder = await sendWebhook(orderPayload('evt-4', 'ext-2'));
    expect(secondOrder.statusCode).toBe(201);
    const secondId: string = secondOrder.json().id;
    const cancel = await counterInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${secondId}/advance?location_id=${location}`, payload: { to: 'cancelled' } });
    expect(cancel.statusCode).toBe(200);
    expect(cancel.json().status).toBe('cancelled');
    expect((await managerInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${secondId}/advance?location_id=${location}`, payload: { to: 'picking' } })).statusCode).toBe(409);

    // Detail lists the full status history, and open queue excludes shipped and cancelled orders.
    const detail = await managerInject({ method: 'GET', url: `/api/v1/fulfillment/orders/${orderId}?location_id=${location}` });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().events.map((event: { to_status: string }) => event.to_status)).toEqual(['new', 'picking', 'packed', 'shipped']);
    expect(detail.json().events[0].actor_type).toBe('system');
    const openAfter = await managerInject({ method: 'GET', url: `/api/v1/fulfillment/orders?location_id=${location}` });
    expect(openAfter.statusCode).toBe(200);
    expect(openAfter.json()).toEqual([]);

    // Audit rows exist for the advance actions.
    const audits = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='fulfillment.advance'`.execute(database)).rows[0]?.n;
    expect(audits).toBe(4);
    // The cancelled order did not deduct stock, and shipped stock stays at 4.
    const finalStock = (await sql<{ quantity_on_hand: string }>`SELECT quantity_on_hand::text FROM stock_levels
      WHERE location_id=${location} AND product_id=${productId} AND bin_id=${binId}`.execute(database)).rows[0];
    expect(finalStock?.quantity_on_hand).toBe('4.000');
    expect(await shipMovements()).toBe(1);

    // The cancelled order released its reservation, so all four units are available again.
    const cancelledReservations = await reservationsFor(secondId);
    expect(cancelledReservations).toMatchObject([{ status: 'released' }]);
    const stockAfterCancel = await counterInject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${productId}` });
    expect(stockAfterCancel.statusCode).toBe(200);
    expect(Number(stockAfterCancel.json()[0].reserved)).toBe(0);
    expect(Number(stockAfterCancel.json()[0].available)).toBe(4);

    // An order that needs more stock than is available is rejected and leaves no order or reservation.
    const tooMany = await sendWebhook(orderPayload('evt-5', 'ext-too-many', { lines: [{ product_id: productId, quantity: '5', unit_price: '25.00' }] }));
    expect(tooMany.statusCode).toBe(409);
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM online_orders WHERE external_id='ext-too-many'`.execute(database)).rows[0]?.n).toBe(0);
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM stock_reservations WHERE status='active'`.execute(database)).rows[0]?.n).toBe(0);

    // Service lines need no stock reservation and cancel cleanly.
    const service = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'FUL-SVC', name: 'Online setup service', product_type: 'service', default_sale_price: '40.00' } });
    expect(service.statusCode).toBe(201);
    const serviceOrder = await sendWebhook({ event_id: 'evt-6', location_id: location, external_id: 'ext-svc', customer_name: 'Web Buyer', currency: 'USD', lines: [{ product_id: service.json().id, quantity: '1', unit_price: '40.00' }] });
    expect(serviceOrder.statusCode).toBe(201);
    expect(await reservationsFor(serviceOrder.json().id)).toHaveLength(0);
    expect((await counterInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${serviceOrder.json().id}/advance?location_id=${location}`, payload: { to: 'cancelled' } })).statusCode).toBe(200);

    // A new bulk order holds two units at intake, blocks overselling, and shipping consumes the reservation.
    const thirdOrder = await sendWebhook(orderPayload('evt-7', 'ext-3'));
    expect(thirdOrder.statusCode).toBe(201);
    const thirdId: string = thirdOrder.json().id;
    expect(await reservationsFor(thirdId)).toMatchObject([{ bin_id: binId, quantity: '2.000', status: 'active' }]);
    const stockHeld = await counterInject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${productId}` });
    expect(stockHeld.json()[0].quantity_on_hand).toBe('4.000');
    expect(Number(stockHeld.json()[0].reserved)).toBe(2);
    expect(Number(stockHeld.json()[0].available)).toBe(2);
    expect((await sendWebhook(orderPayload('evt-8', 'ext-held', { lines: [{ product_id: productId, quantity: '3', unit_price: '25.00' }] }))).statusCode).toBe(409);
    const advanceThird = (to: string) => counterInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${thirdId}/advance?location_id=${location}`, payload: { to } });
    expect((await advanceThird('picking')).statusCode).toBe(200);
    expect((await advanceThird('packed')).statusCode).toBe(200);
    expect((await advanceThird('shipped')).statusCode).toBe(200);
    expect(await reservationsFor(thirdId)).toMatchObject([{ status: 'consumed' }]);
    const stockAfterThird = await counterInject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${productId}` });
    expect(stockAfterThird.json()[0].quantity_on_hand).toBe('2.000');
    expect(Number(stockAfterThird.json()[0].reserved)).toBe(0);
    expect(Number(stockAfterThird.json()[0].available)).toBe(2);

    // Serialized products reserve whole units oldest first; ship consumes the unit and cancel returns it.
    const serialProduct = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'FUL-SERIAL', name: 'Online serial unit', product_type: 'part_serialized', default_sale_price: '90.00', default_cost: '40.0000' } });
    expect(serialProduct.statusCode).toBe(201);
    const serialProductId: string = serialProduct.json().id;
    for (const serialNumber of ['SN-A1', 'SN-A2']) {
      expect((await inject({ method: 'POST', url: '/api/v1/inventory/units', payload: { location_id: location, product_id: serialProductId, bin_id: binId, serial_number: serialNumber, unit_cost: '40.00' } })).statusCode).toBe(201);
    }
    const serialPayload = (eventId: string, externalId: string, quantity: string) => ({
      event_id: eventId, location_id: location, external_id: externalId, customer_name: 'Web Buyer', currency: 'USD',
      lines: [{ product_id: serialProductId, quantity, unit_price: '90.00' }],
    });
    const unitStatuses = async () => (await sql<{ serial_number: string; status: string }>`SELECT serial_number, status FROM inventory_units
      WHERE product_id=${serialProductId} ORDER BY serial_number`.execute(database)).rows;
    const serialOrder = await sendWebhook(serialPayload('evt-9', 'ext-serial-1', '1'));
    expect(serialOrder.statusCode).toBe(201);
    const serialOrderId: string = serialOrder.json().id;
    const serialReservation = (await reservationsFor(serialOrderId))[0];
    expect(serialReservation?.status).toBe('active');
    expect(serialReservation?.inventory_unit_id).toBeTruthy();
    expect(await unitStatuses()).toEqual([{ serial_number: 'SN-A1', status: 'reserved' }, { serial_number: 'SN-A2', status: 'in_stock' }]);
    // Only one unit is free, so an order for two units is rejected.
    expect((await sendWebhook(serialPayload('evt-10', 'ext-serial-2', '2'))).statusCode).toBe(409);
    const advanceSerial = (order: string, to: string) => counterInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${order}/advance?location_id=${location}`, payload: { to } });
    for (const to of ['picking', 'packed', 'shipped']) expect((await advanceSerial(serialOrderId, to)).statusCode).toBe(200);
    const serialMovement = (await sql<{ n: number; unit_id: string | null }>`SELECT count(*)::int AS n, max(inventory_unit_id::text) AS unit_id FROM inventory_movements
      WHERE reference_type='online_order' AND reference_id=${serialOrderId} AND movement_type='online_sale'`.execute(database)).rows[0];
    expect(serialMovement).toEqual({ n: 1, unit_id: serialReservation?.inventory_unit_id });
    expect((await reservationsFor(serialOrderId))[0]?.status).toBe('consumed');
    // A new order reserves the remaining unit, and cancelling returns it to in_stock.
    const serialCancel = await sendWebhook(serialPayload('evt-11', 'ext-serial-3', '1'));
    expect(serialCancel.statusCode).toBe(201);
    const serialCancelId: string = serialCancel.json().id;
    expect(await unitStatuses()).toEqual([{ serial_number: 'SN-A1', status: 'sold' }, { serial_number: 'SN-A2', status: 'reserved' }]);
    expect((await advanceSerial(serialCancelId, 'cancelled')).statusCode).toBe(200);
    expect((await reservationsFor(serialCancelId))[0]?.status).toBe('released');
    expect(await unitStatuses()).toEqual([{ serial_number: 'SN-A1', status: 'sold' }, { serial_number: 'SN-A2', status: 'in_stock' }]);

    // The reservations API lists the online order reservation rows.
    const reservationList = await counterInject({ method: 'GET', url: `/api/v1/inventory/reservations?location_id=${location}` });
    expect(reservationList.statusCode).toBe(200);
    expect(reservationList.json().some((row: { reference_type: string; reference_id: string }) => row.reference_type === 'online_order' && row.reference_id === serialOrderId)).toBe(true);

    // Returns: Tech cannot return, cross-location return is denied, and unshipped orders cannot be returned.
    expect((await techInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${orderId}/return?location_id=${location}`, payload: {} })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${thirdId}/return?location_id=${otherLocation}`, payload: {} })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${serialCancelId}/return?location_id=${location}`, payload: {} })).statusCode).toBe(409);
    const returned = await counterInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${orderId}/return?location_id=${location}`, payload: { note: 'Customer changed mind' } });
    expect(returned.statusCode).toBe(200);
    expect(returned.json()).toMatchObject({
      status: 'shipped', returned_at: expect.any(String),
      returns: [{ order_id: orderId, note: 'Customer changed mind', actor_type: 'user', actor_name: 'Fulfill Counter', restocked: true }],
    });
    // The two shipped units return to the original bin at the ship-time cost with one return movement.
    const stockAfterReturn = await counterInject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${productId}` });
    expect(stockAfterReturn.json()[0].quantity_on_hand).toBe('4.000');
    expect(Number(stockAfterReturn.json()[0].available)).toBe(4);
    const returnMovements = (await sql<{ n: number; delta: string; bin_id: string | null; source_cost: string; unit_cost: string }>`SELECT count(*)::int AS n, max(quantity_delta)::text AS delta, max(bin_id::text) AS bin_id,
      max(source_unit_cost)::text AS source_cost, max(unit_cost)::text AS unit_cost FROM inventory_movements
      WHERE reference_type='online_order' AND reference_id=${orderId} AND movement_type='online_return'`.execute(database)).rows[0];
    expect(returnMovements).toEqual({ n: 1, delta: '2.000', bin_id: binId, source_cost: '5.000000', unit_cost: '5.000000' });
    // A returned order cannot be returned a second time.
    const duplicateReturn = await counterInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${orderId}/return?location_id=${location}`, payload: {} });
    expect(duplicateReturn.statusCode).toBe(409);
    expect(duplicateReturn.json().error).toContain('already returned');
    // The shipped list shows the return time only for the returned order.
    const shippedList = await counterInject({ method: 'GET', url: `/api/v1/fulfillment/orders?location_id=${location}&status=shipped` });
    expect(shippedList.statusCode).toBe(200);
    expect(shippedList.json().find((row: { id: string }) => row.id === orderId).returned_at).toBeTruthy();
    expect(shippedList.json().find((row: { id: string }) => row.id === thirdId).returned_at).toBeNull();

    // Returning a shipped serialized order puts the unit back in stock and records a return movement.
    const serialReturned = await counterInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${serialOrderId}/return?location_id=${location}`, payload: {} });
    expect(serialReturned.statusCode).toBe(200);
    expect(serialReturned.json().returns).toHaveLength(1);
    expect(await unitStatuses()).toEqual([{ serial_number: 'SN-A1', status: 'in_stock' }, { serial_number: 'SN-A2', status: 'in_stock' }]);
    const serialReturnMovement = (await sql<{ n: number; delta: string; unit_id: string | null; source_cost: string }>`SELECT count(*)::int AS n, max(quantity_delta)::text AS delta,
      max(inventory_unit_id::text) AS unit_id, max(source_unit_cost)::text AS source_cost FROM inventory_movements
      WHERE reference_type='online_order' AND reference_id=${serialOrderId} AND movement_type='online_return'`.execute(database)).rows[0];
    expect(serialReturnMovement).toEqual({ n: 1, delta: '1.000', unit_id: serialReservation?.inventory_unit_id, source_cost: '40.000000' });
    // An open serialized order cannot be returned; cancelling it releases its reservation.
    const serialOpen = await sendWebhook(serialPayload('evt-12', 'ext-serial-4', '1'));
    expect(serialOpen.statusCode).toBe(201);
    expect((await counterInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${serialOpen.json().id}/return?location_id=${location}`, payload: {} })).statusCode).toBe(409);
    expect((await advanceSerial(serialOpen.json().id, 'cancelled')).statusCode).toBe(200);
    expect(await unitStatuses()).toEqual([{ serial_number: 'SN-A1', status: 'in_stock' }, { serial_number: 'SN-A2', status: 'in_stock' }]);
    // Audit rows exist for the two successful returns.
    const returnAudits = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='fulfillment.return'`.execute(database)).rows[0]?.n;
    expect(returnAudits).toBe(2);
  });
});
