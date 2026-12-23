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
const databaseName = `workorders_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

describe('work orders integration', () => {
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
    await createFirstAdmin(db, 'Work Admin', 'work-admin@example.test', 'work-test-password');
    app = await buildApp(db);
  });
  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          // A failed setup can leave fewer migrations applied; each down is safe when none remain.
          for (let i = 0; i < 10; i++) await migrate(db, 'down');
        } finally { await db.destroy(); }
      }
    } finally {
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('runs the work order lifecycle, quotes, tasks, parts, and location access', async () => {
    if (!app || !db) throw new Error('Work order test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'work-admin@example.test', password: 'work-test-password' } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password: 'work-test-password' } });
      expect(response.statusCode).toBe(200);
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };
    const location: string = login.json().active_location_id;
    const second = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Other work location', code: 'WORK-OTHER', timezone: 'UTC' } });
    expect(second.statusCode).toBe(201);
    const otherLocation: string = second.json().id;

    const manager = await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Work Manager', email: 'work-manager@example.test', password: 'work-test-password', role: 'Manager', location_id: location } });
    expect(manager.statusCode).toBe(201);
    expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Work Tech', email: 'work-tech@example.test', password: 'work-test-password', role: 'Tech', location_id: location } })).statusCode).toBe(201);
    expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Work Counter', email: 'work-counter@example.test', password: 'work-test-password', role: 'Counter', location_id: location } })).statusCode).toBe(201);
    const managerInject = await loginAs('work-manager@example.test');
    const techInject = await loginAs('work-tech@example.test');
    const counterInject = await loginAs('work-counter@example.test');

    const customer = await inject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: location, type: 'individual', display_name: 'Work Customer' } });
    expect(customer.statusCode).toBe(201);
    const customerId: string = customer.json().id;
    const otherCustomer = await inject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: otherLocation, type: 'individual', display_name: 'Other Work Customer' } });
    expect(otherCustomer.statusCode).toBe(201);
    const otherCustomerId: string = otherCustomer.json().id;
    const asset = await inject({ method: 'POST', url: `/api/v1/customers/${customerId}/assets`, payload: { asset_type: 'Machine', make: 'Acme', serial_number: 'M-100' } });
    expect(asset.statusCode).toBe(201);
    const assetId: string = asset.json().id;

    const product = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'WORK-BELT', name: 'Drive belt', product_type: 'part_bulk', default_sale_price: '25.00', default_cost: '5.0000' } });
    expect(product.statusCode).toBe(201);
    const productId: string = product.json().id;
    const bin = await inject({ method: 'POST', url: '/api/v1/inventory/bins', payload: { location_id: location, code: 'W-BIN', name: 'Work shelf' } });
    expect(bin.statusCode).toBe(201);
    const binId: string = bin.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/receipts', payload: { location_id: location, product_id: productId, bin_id: binId, quantity: '5', unit_cost: '5.00' } })).statusCode).toBe(201);

    const stages = await managerInject({ method: 'GET', url: '/api/v1/work-orders/stages' });
    expect(stages.statusCode).toBe(200);
    expect(stages.json()).toMatchObject([
      { code: 'estimate', label: 'Estimate' }, { code: 'intake', label: 'Intake' }, { code: 'diagnosis', label: 'Diagnosis' },
      { code: 'waiting_on_parts', label: 'Waiting on Parts' }, { code: 'in_progress', label: 'In Progress' },
      { code: 'quality_check', label: 'Quality Check' }, { code: 'ready', label: 'Ready' }, { code: 'invoiced_closed', label: 'Invoiced/Closed' },
    ]);

    // Lifecycle: forward moves and Diagnosis/Waiting on Parts loops write an immutable event each time.
    const created = await managerInject({ method: 'POST', url: '/api/v1/work-orders', payload: { location_id: location, customer_id: customerId, equipment_id: assetId } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ stage: 'estimate', customer_id: customerId, equipment_id: assetId, number: expect.stringMatching(/^WO-\d{6}$/) });
    const workOrderId: string = created.json().id;
    expect(created.json().stage_events).toEqual([expect.objectContaining({ from_stage: null, to_stage: 'estimate' })]);
    const move = (id: string, stage: string, as = managerInject) => as({ method: 'POST', url: `/api/v1/work-orders/${id}/stage`, payload: { stage } });
    expect((await move(workOrderId, 'intake')).statusCode).toBe(200);
    expect((await move(workOrderId, 'diagnosis')).statusCode).toBe(200);
    expect((await move(workOrderId, 'in_progress')).statusCode).toBe(200);
    expect((await move(workOrderId, 'intake')).statusCode).toBe(409);
    expect((await move(workOrderId, 'waiting_on_parts')).statusCode).toBe(200);
    expect((await move(workOrderId, 'diagnosis')).statusCode).toBe(200);
    expect((await move(workOrderId, 'quality_check')).statusCode).toBe(200);
    expect((await move(workOrderId, 'ready')).statusCode).toBe(200);
    const closed = await move(workOrderId, 'invoiced_closed');
    expect(closed.statusCode).toBe(200);
    expect(closed.json()).toMatchObject({ stage: 'invoiced_closed' });
    expect(closed.json().invoiced_closed_at).toBeTruthy();
    expect((await move(workOrderId, 'in_progress')).statusCode).toBe(409);
    const events = closed.json().stage_events as { from_stage: string | null; to_stage: string; actor_user_id: string | null; created_at: string }[];
    expect(events.map(event => event.to_stage)).toEqual(['estimate', 'intake', 'diagnosis', 'in_progress', 'waiting_on_parts', 'diagnosis', 'quality_check', 'ready', 'invoiced_closed']);
    expect(events[1]).toMatchObject({ from_stage: 'estimate', to_stage: 'intake', actor_user_id: manager.json().id });
    expect(events[1]?.created_at).toBeTruthy();
    await expect(sql`UPDATE work_order_stage_events SET to_stage='ready' WHERE work_order_id=${workOrderId}`.execute(database)).rejects.toThrow();

    // A second order at this location for Technician, parts, and task tests.
    const secondOrder = await managerInject({ method: 'POST', url: '/api/v1/work-orders', payload: { location_id: location, customer_id: customerId } });
    expect(secondOrder.statusCode).toBe(201);
    const secondOrderId: string = secondOrder.json().id;
    expect((await managerInject({ method: 'GET', url: `/api/v1/work-orders?location_id=${location}&stage=estimate` })).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: secondOrderId })]));
    expect((await techInject({ method: 'POST', url: `/api/v1/work-orders/${secondOrderId}/stage`, payload: { stage: 'intake' } })).statusCode).toBe(200);
    expect((await techInject({ method: 'POST', url: '/api/v1/work-orders', payload: { location_id: location, customer_id: customerId } })).statusCode).toBe(403);
    const note = await techInject({ method: 'POST', url: `/api/v1/work-orders/${secondOrderId}/notes`, payload: { body: 'Checked the drive belt.' } });
    expect(note.statusCode).toBe(201);
    expect((await managerInject({ method: 'GET', url: `/api/v1/work-orders/${secondOrderId}` })).json().notes).toEqual(expect.arrayContaining([expect.objectContaining({ body: 'Checked the drive belt.', author_name: 'Work Tech' })]));

    // Location access denial: work orders are bound to their location.
    const otherOrder = await inject({ method: 'POST', url: '/api/v1/work-orders', payload: { location_id: otherLocation, customer_id: otherCustomerId } });
    expect(otherOrder.statusCode).toBe(201);
    const otherOrderId: string = otherOrder.json().id;
    expect((await managerInject({ method: 'GET', url: `/api/v1/work-orders/${otherOrderId}` })).statusCode).toBe(403);
    expect((await techInject({ method: 'GET', url: `/api/v1/work-orders/${otherOrderId}` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'GET', url: `/api/v1/work-orders?location_id=${otherLocation}` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: '/api/v1/work-orders', payload: { location_id: otherLocation, customer_id: otherCustomerId } })).statusCode).toBe(403);
    expect((await move(otherOrderId, 'intake')).statusCode).toBe(403);
    expect((await inject({ method: 'GET', url: `/api/v1/work-orders/${otherOrderId}` })).statusCode).toBe(200);

    // Quotes: Counter creates and edits, Manager approves? Counter approves; only Manager/SuperAdmin can convert.
    const quote = await counterInject({ method: 'POST', url: '/api/v1/quotes', payload: { location_id: location, customer_id: customerId, notes: 'Estimate', lines: [
      { description: 'Diagnostic', quantity: '1', unit_price: '50.00' },
      { description: 'Drive belt', quantity: '2', unit_price: '25.00', product_id: productId },
    ] } });
    expect(quote.statusCode).toBe(201);
    expect(quote.json()).toMatchObject({ status: 'draft', customer_id: customerId });
    expect(quote.json().lines).toHaveLength(2);
    const quoteId: string = quote.json().id;
    const edited = await counterInject({ method: 'PUT', url: `/api/v1/quotes/${quoteId}`, payload: { notes: 'Revised estimate', lines: [
      { description: 'Diagnostic', quantity: '1', unit_price: '60.00' }, { description: 'Drive belt', quantity: '2', unit_price: '25.00', product_id: productId },
    ] } });
    expect(edited.statusCode).toBe(200);
    expect(edited.json().lines).toHaveLength(2);
    expect((await counterInject({ method: 'POST', url: '/api/v1/work-orders', payload: { location_id: location, customer_id: customerId } })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: `/api/v1/work-orders/${secondOrderId}/stage`, payload: { stage: 'diagnosis' } })).statusCode).toBe(403);
    const otherQuote = await inject({ method: 'POST', url: '/api/v1/quotes', payload: { location_id: otherLocation, customer_id: otherCustomerId, lines: [{ description: 'Other work', quantity: '1', unit_price: '10.00' }] } });
    expect(otherQuote.statusCode).toBe(201);
    const otherQuoteId: string = otherQuote.json().id;
    expect((await managerInject({ method: 'GET', url: `/api/v1/quotes/${otherQuoteId}` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'PUT', url: `/api/v1/quotes/${otherQuoteId}`, payload: { notes: 'Denied' } })).statusCode).toBe(403);
    expect((await counterInject({ method: 'GET', url: `/api/v1/quotes?location_id=${otherLocation}` })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: `/api/v1/quotes/${quoteId}/send` })).statusCode).toBe(200);
    expect((await counterInject({ method: 'POST', url: `/api/v1/quotes/${quoteId}/approve` })).statusCode).toBe(200);
    expect((await counterInject({ method: 'POST', url: `/api/v1/quotes/${quoteId}/convert` })).statusCode).toBe(403);
    const converted = await managerInject({ method: 'POST', url: `/api/v1/quotes/${quoteId}/convert` });
    expect(converted.statusCode).toBe(200);
    expect(converted.json()).toMatchObject({ stage: 'intake', customer_id: customerId });
    const convertedOrderId: string = converted.json().id;
    expect(converted.json().lines).toHaveLength(2);
    expect(converted.json().stage_events[0]).toMatchObject({ from_stage: null, to_stage: 'intake' });
    const convertedQuote = await managerInject({ method: 'GET', url: `/api/v1/quotes/${quoteId}` });
    expect(convertedQuote.json()).toMatchObject({ status: 'converted', work_order_id: convertedOrderId });
    expect((await counterInject({ method: 'PUT', url: `/api/v1/quotes/${quoteId}`, payload: { notes: 'Changed after conversion' } })).statusCode).toBe(409);
    expect((await counterInject({ method: 'POST', url: `/api/v1/quotes/${quoteId}/decline` })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: `/api/v1/quotes/${quoteId}/convert` })).statusCode).toBe(409);
    const declined = await counterInject({ method: 'POST', url: '/api/v1/quotes', payload: { location_id: location, customer_id: customerId, lines: [{ description: 'Call-out', quantity: '1', unit_price: '30.00' }] } });
    expect(declined.statusCode).toBe(201);
    expect((await counterInject({ method: 'POST', url: `/api/v1/quotes/${declined.json().id}/decline` })).statusCode).toBe(200);
    expect((await managerInject({ method: 'POST', url: `/api/v1/quotes/${declined.json().id}/convert` })).statusCode).toBe(409);

    // Part lines reserve stock through the inventory service; service lines do not touch stock.
    const partLine = await managerInject({ method: 'POST', url: `/api/v1/work-orders/${secondOrderId}/lines`, payload: { product_id: productId, quantity: '2', bin_id: binId } });
    expect(partLine.statusCode).toBe(201);
    expect(partLine.json()).toMatchObject({ description: 'Drive belt', quantity: '2.000', unit_price: '25.00' });
    const reservationId: string = partLine.json().reservation_id;
    expect(reservationId).toBeTruthy();
    const stockAfter = (await managerInject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${productId}` })).json()[0];
    expect(Number(stockAfter.quantity_on_hand)).toBe(5);
    expect(Number(stockAfter.reserved)).toBe(2);
    expect(Number(stockAfter.available)).toBe(3);
    const reservation = await sql<{ reference_type: string; reference_id: string; quantity: string; status: string }>`
      SELECT reference_type,reference_id,quantity::text,status FROM stock_reservations WHERE id=${reservationId}`.execute(database);
    expect(reservation.rows[0]).toEqual({ reference_type: 'work_order', reference_id: secondOrderId, quantity: '2.000', status: 'active' });
    const laborLine = await managerInject({ method: 'POST', url: `/api/v1/work-orders/${secondOrderId}/lines`, payload: { description: 'Labor', quantity: '1.5', unit_price: '80.00' } });
    expect(laborLine.statusCode).toBe(201);
    expect(laborLine.json().reservation_id).toBeNull();
    expect((await techInject({ method: 'POST', url: `/api/v1/work-orders/${secondOrderId}/lines`, payload: { description: 'Denied labor', quantity: '1', unit_price: '1.00' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: `/api/v1/work-orders/${secondOrderId}/lines`, payload: { product_id: productId, quantity: '50', bin_id: binId } })).statusCode).toBe(409);
    const orderDetail = await managerInject({ method: 'GET', url: `/api/v1/work-orders/${secondOrderId}` });
    expect(orderDetail.json().lines).toHaveLength(2);

    // Sales tasks: open tasks list overdue first; completing removes a task from the open list.
    const past = new Date(Date.now() - 3600000).toISOString();
    const future = new Date(Date.now() + 3600000).toISOString();
    const overdueTask = await counterInject({ method: 'POST', url: '/api/v1/sales-tasks', payload: { location_id: location, title: 'Call about parts', due_at: past, customer_id: customerId, work_order_id: secondOrderId } });
    expect(overdueTask.statusCode).toBe(201);
    expect(overdueTask.json().overdue).toBe(true);
    const futureTask = await counterInject({ method: 'POST', url: '/api/v1/sales-tasks', payload: { location_id: location, title: 'Follow up on quote', due_at: future, quote_id: quoteId } });
    expect(futureTask.statusCode).toBe(201);
    expect(futureTask.json().overdue).toBe(false);
    expect((await techInject({ method: 'GET', url: `/api/v1/sales-tasks?location_id=${location}` })).statusCode).toBe(200);
    const openTasks = (await managerInject({ method: 'GET', url: `/api/v1/sales-tasks?location_id=${location}` })).json() as { id: string; overdue: boolean }[];
    expect(openTasks[0]).toMatchObject({ id: overdueTask.json().id, overdue: true });
    expect(openTasks.findIndex(task => task.id === overdueTask.json().id)).toBeLessThan(openTasks.findIndex(task => task.id === futureTask.json().id));
    expect((await techInject({ method: 'POST', url: '/api/v1/sales-tasks', payload: { location_id: location, title: 'Denied task', due_at: future } })).statusCode).toBe(403);
    const completed = await counterInject({ method: 'POST', url: `/api/v1/sales-tasks/${overdueTask.json().id}/complete` });
    expect(completed.statusCode).toBe(200);
    expect(completed.json()).toMatchObject({ status: 'done', overdue: false });
    expect((await counterInject({ method: 'POST', url: `/api/v1/sales-tasks/${overdueTask.json().id}/complete` })).statusCode).toBe(409);
    const afterTasks = (await managerInject({ method: 'GET', url: `/api/v1/sales-tasks?location_id=${location}` })).json() as { id: string }[];
    expect(afterTasks.some(task => task.id === overdueTask.json().id)).toBe(false);
    const otherTask = await inject({ method: 'POST', url: '/api/v1/sales-tasks', payload: { location_id: otherLocation, title: 'Other task', due_at: future } });
    expect(otherTask.statusCode).toBe(201);
    expect((await counterInject({ method: 'GET', url: `/api/v1/sales-tasks?location_id=${otherLocation}` })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: `/api/v1/sales-tasks/${otherTask.json().id}/complete` })).statusCode).toBe(403);
    expect((await inject({ method: 'POST', url: '/api/v1/sales-tasks', payload: { location_id: otherLocation, title: 'Cross link', due_at: future, work_order_id: secondOrderId } })).statusCode).toBe(400);

    const openapi = await server.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    expect(openapi.statusCode).toBe(200);
    for (const path of ['/api/v1/work-orders', '/api/v1/work-orders/stages', '/api/v1/work-orders/{id}', '/api/v1/work-orders/{id}/stage', '/api/v1/work-orders/{id}/notes', '/api/v1/work-orders/{id}/lines', '/api/v1/quotes', '/api/v1/quotes/{id}', '/api/v1/quotes/{id}/send', '/api/v1/quotes/{id}/approve', '/api/v1/quotes/{id}/decline', '/api/v1/quotes/{id}/convert', '/api/v1/sales-tasks', '/api/v1/sales-tasks/{id}/complete']) {
      expect(openapi.json().paths).toHaveProperty(path);
    }
  }, 30000);
});
