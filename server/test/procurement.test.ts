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
const databaseName = `procurement_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'proc-test-password';

describe('procurement integration', () => {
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
    await createFirstAdmin(db, 'Proc Admin', 'proc-admin@example.test', password);
    app = await buildApp(db);
  });
  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          // A failed setup can leave fewer migrations applied; each down is safe when none remain.
          for (let i = 0; i < 12; i++) await migrate(db, 'down');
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

  it('runs vendors, reorder queue, purchase order lifecycle, receiving, and access rules', async () => {
    if (!app || !db) throw new Error('Procurement test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'proc-admin@example.test', password } });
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
    const second = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Other procurement location', code: 'PROC-OTHER', timezone: 'UTC' } });
    expect(second.statusCode).toBe(201);
    const otherLocation: string = second.json().id;
    for (const [name, email, role] of [['Proc Manager', 'proc-manager@example.test', 'Manager'], ['Proc Tech', 'proc-tech@example.test', 'Tech'], ['Proc Counter', 'proc-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('proc-manager@example.test');
    const techInject = await loginAs('proc-tech@example.test');
    const counterInject = await loginAs('proc-counter@example.test');

    // Products and bins. A and B are bulk; S is serialized; SERVICE does not track stock.
    const createProduct = async (sku: string, name: string, product_type: string, default_cost: string) => {
      const response = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku, name, product_type, default_sale_price: '20.00', default_cost } });
      expect(response.statusCode).toBe(201);
      return String(response.json().id);
    };
    const productA = await createProduct('PROC-BELT', 'Procurement belt', 'part_bulk', '5.0000');
    const productB = await createProduct('PROC-OIL', 'Procurement oil', 'part_bulk', '4.0000');
    const productS = await createProduct('PROC-PUMP', 'Procurement pump', 'part_serialized', '100.0000');
    const productService = await createProduct('PROC-SERVICE', 'Procurement labour', 'service', '0.0000');
    expect((await inject({ method: 'POST', url: `/api/v1/inventory/products/${productA}/barcodes`, payload: { barcode: 'BC-PROC-BELT' } })).statusCode).toBe(201);
    expect((await inject({ method: 'POST', url: `/api/v1/inventory/products/${productB}/barcodes`, payload: { barcode: 'BC-PROC-OIL' } })).statusCode).toBe(201);
    const createBin = async (loc: string, code: string, name: string) => {
      const response = await inject({ method: 'POST', url: '/api/v1/inventory/bins', payload: { location_id: loc, code, name } });
      expect(response.statusCode).toBe(201);
      return String(response.json().id);
    };
    const mainBin = await createBin(location, 'P-A', 'Main receiving shelf');
    const secondBin = await createBin(location, 'P-B', 'Second receiving shelf');
    const otherBin = await createBin(otherLocation, 'P-O', 'Other location shelf');

    // Vendors are shared by the organization and can only be changed by a global session.
    const acme = await inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'Acme Supply', contact_name: 'Ann', email: 'ann@acme.test', phone: '555-0100', notes: 'Primary vendor' } });
    expect(acme.statusCode).toBe(201);
    expect(acme.json()).toMatchObject({ name: 'Acme Supply', contact_name: 'Ann', email: 'ann@acme.test', phone: '555-0100', notes: 'Primary vendor' });
    const acmeId: string = acme.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'acme supply' } })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'Denied Vendor' } })).statusCode).toBe(403);
    expect((await techInject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'Denied Vendor' } })).statusCode).toBe(403);
    const beta = await inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'Beta Parts' } });
    expect(beta.statusCode).toBe(201);
    const betaId: string = beta.json().id;
    expect((await inject({ method: 'PUT', url: `/api/v1/procurement/vendors/${acmeId}`, payload: { phone: '555-0101', notes: null } })).json()).toMatchObject({ phone: '555-0101', notes: null });
    expect((await inject({ method: 'PUT', url: `/api/v1/procurement/vendors/${acmeId}`, payload: { name: 'Beta Parts' } })).statusCode).toBe(409);
    expect((await managerInject({ method: 'PUT', url: `/api/v1/procurement/vendors/${acmeId}`, payload: { phone: 'x' } })).statusCode).toBe(403);
    for (const readInject of [managerInject, techInject, counterInject]) {
      const vendors = await readInject({ method: 'GET', url: `/api/v1/procurement/vendors?location_id=${location}` });
      expect(vendors.statusCode).toBe(200);
      expect(vendors.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: acmeId, name: 'Acme Supply' }), expect.objectContaining({ id: betaId, name: 'Beta Parts' })]));
    }
    expect((await managerInject({ method: 'GET', url: `/api/v1/procurement/vendors?location_id=${otherLocation}` })).statusCode).toBe(403);

    // Vendor products: one preferred link per product, stocked products only.
    const linkA1 = await inject({ method: 'POST', url: `/api/v1/procurement/vendors/${acmeId}/products`, payload: { location_id: location, product_id: productA, vendor_sku: 'AC-BELT', unit_cost: '4.00', lead_time_days: 3, min_qty: '5', max_qty: '20', is_preferred: true } });
    expect(linkA1.statusCode).toBe(201);
    const linkA1Id: string = linkA1.json().id;
    const linkA2 = await inject({ method: 'POST', url: `/api/v1/procurement/vendors/${betaId}/products`, payload: { location_id: location, product_id: productA, vendor_sku: 'BE-BELT', unit_cost: '4.50', lead_time_days: 5, min_qty: '4', max_qty: '15', is_preferred: true } });
    expect(linkA2.statusCode).toBe(201);
    const linkA2Id: string = linkA2.json().id;
    expect((await sql<{ id: string; is_preferred: boolean }>`SELECT id,is_preferred FROM vendor_products WHERE organization_id=(SELECT organization_id FROM vendors WHERE id=${acmeId}) AND product_id=${productA} ORDER BY unit_cost`.execute(database)).rows).toEqual([{ id: linkA1Id, is_preferred: false }, { id: linkA2Id, is_preferred: true }]);
    expect((await inject({ method: 'PUT', url: `/api/v1/procurement/vendor-products/${linkA1Id}`, payload: { is_preferred: true } })).json()).toMatchObject({ is_preferred: true });
    expect((await sql<{ is_preferred: boolean }>`SELECT is_preferred FROM vendor_products WHERE id=${linkA2Id}`.execute(database)).rows[0]?.is_preferred).toBe(false);
    expect((await inject({ method: 'PUT', url: `/api/v1/procurement/vendor-products/${linkA2Id}`, payload: { min_qty: '10', max_qty: '5' } })).statusCode).toBe(400);
    expect((await inject({ method: 'PUT', url: `/api/v1/procurement/vendor-products/${linkA2Id}`, payload: { unit_cost: '4.75', min_qty: '4', max_qty: '15' } })).json()).toMatchObject({ unit_cost: '4.7500', min_qty: '4.000', max_qty: '15.000' });
    expect((await inject({ method: 'POST', url: `/api/v1/procurement/vendors/${acmeId}/products`, payload: { location_id: location, product_id: productA, unit_cost: '4.00' } })).statusCode).toBe(409);
    expect((await inject({ method: 'POST', url: `/api/v1/procurement/vendors/${acmeId}/products`, payload: { location_id: location, product_id: productService, unit_cost: '1.00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/vendors/${acmeId}/products`, payload: { location_id: location, product_id: productB, unit_cost: '3.00' } })).statusCode).toBe(403);
    const linkB = await inject({ method: 'POST', url: `/api/v1/procurement/vendors/${acmeId}/products`, payload: { location_id: location, product_id: productB, vendor_sku: 'AC-OIL', unit_cost: '3.50', min_qty: '2', max_qty: '10' } });
    expect(linkB.statusCode).toBe(201);
    const linkS = await inject({ method: 'POST', url: `/api/v1/procurement/vendors/${acmeId}/products`, payload: { location_id: location, product_id: productS, vendor_sku: 'AC-PUMP', unit_cost: '90.00', lead_time_days: 7, min_qty: '0', max_qty: '3', is_preferred: true } });
    expect(linkS.statusCode).toBe(201);
    const tempLink = await inject({ method: 'POST', url: `/api/v1/procurement/vendors/${betaId}/products`, payload: { location_id: location, product_id: productS, unit_cost: '95.00' } });
    expect(tempLink.statusCode).toBe(201);
    expect((await managerInject({ method: 'DELETE', url: `/api/v1/procurement/vendor-products/${tempLink.json().id}` })).statusCode).toBe(403);
    expect((await inject({ method: 'DELETE', url: `/api/v1/procurement/vendor-products/${tempLink.json().id}` })).statusCode).toBe(200);
    const vendorProducts = await managerInject({ method: 'GET', url: `/api/v1/procurement/vendors/${acmeId}/products?location_id=${location}` });
    expect(vendorProducts.statusCode).toBe(200);
    expect(vendorProducts.json()).toEqual(expect.arrayContaining([expect.objectContaining({ product_id: productA, product_sku: 'PROC-BELT', product_name: 'Procurement belt', vendor_sku: 'AC-BELT' }), expect.objectContaining({ product_id: productS, vendor_sku: 'AC-PUMP' })]));
    expect(vendorProducts.json()).toHaveLength(3);

    // Reorder queue: preferred vendor wins; suggestion is max_qty - on_hand.
    const queue = await techInject({ method: 'GET', url: `/api/v1/procurement/reorder?location_id=${location}` });
    expect(queue.statusCode).toBe(200);
    const queueItems = queue.json() as { product_id: string; vendor_id: string; suggested_quantity: string; on_hand: string; max_qty: string }[];
    expect(queueItems).toHaveLength(3);
    expect(queueItems).toEqual(expect.arrayContaining([
      expect.objectContaining({ product_id: productA, vendor_id: acmeId, on_hand: '0.000', max_qty: '20.000', suggested_quantity: '20.000' }),
      expect.objectContaining({ product_id: productB, vendor_id: acmeId, on_hand: '0.000', max_qty: '10.000', suggested_quantity: '10.000' }),
      expect.objectContaining({ product_id: productS, vendor_id: acmeId, on_hand: '0.000', max_qty: '3.000', suggested_quantity: '3.000' }),
    ]));
    expect((await managerInject({ method: 'GET', url: `/api/v1/procurement/reorder?location_id=${otherLocation}` })).statusCode).toBe(403);
    expect((await inject({ method: 'GET', url: `/api/v1/procurement/reorder?location_id=${otherLocation}` })).json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ product_id: productA, on_hand: '0.000', suggested_quantity: '20.000' }),
    ]));

    // Grouped draft purchase orders from reorder items: one draft per vendor.
    expect((await techInject({ method: 'POST', url: '/api/v1/procurement/reorder/purchase-orders', payload: { location_id: location, items: [{ product_id: productA, vendor_id: acmeId, quantity: '20' }] } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: '/api/v1/procurement/reorder/purchase-orders', payload: { location_id: otherLocation, items: [{ product_id: productA, vendor_id: acmeId, quantity: '1' }] } })).statusCode).toBe(403);
    const grouped = await managerInject({ method: 'POST', url: '/api/v1/procurement/reorder/purchase-orders', payload: { location_id: location, items: [
      { product_id: productA, vendor_id: acmeId, quantity: '20' }, { product_id: productB, vendor_id: acmeId, quantity: '10' }, { product_id: productA, vendor_id: betaId, quantity: '5' },
    ] } });
    expect(grouped.statusCode).toBe(201);
    expect(grouped.json()).toHaveLength(2);
    const acmeReorder = (grouped.json() as { id: string; vendor_id: string; status: string; total: string; lines: { vendor_sku: string }[]; number: string }[]).find(po => po.vendor_id === acmeId);
    const betaReorder = (grouped.json() as { id: string; vendor_id: string; status: string; total: string; lines: { vendor_sku: string }[]; number: string }[]).find(po => po.vendor_id === betaId);
    expect(acmeReorder).toMatchObject({ status: 'draft', total: '115.00', line_count: 2 });
    expect(acmeReorder?.number).toMatch(/^PO-\d{6}$/);
    expect(acmeReorder?.lines).toEqual(expect.arrayContaining([expect.objectContaining({ vendor_sku: 'AC-BELT' }), expect.objectContaining({ vendor_sku: 'AC-OIL' })]));
    expect(betaReorder).toMatchObject({ status: 'draft', total: '23.75' });
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${betaReorder?.id}/order` })).statusCode).toBe(200);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${acmeReorder?.id}/cancel` })).json()).toMatchObject({ status: 'cancelled' });
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${acmeReorder?.id}/cancel` })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${acmeReorder?.id}/order` })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${betaReorder?.id}/cancel` })).json()).toMatchObject({ status: 'cancelled' });
    expect((await inject({ method: 'GET', url: `/api/v1/procurement/purchase-orders?location_id=${location}&status=cancelled` })).json()).toHaveLength(2);

    // Manual purchase order: draft edits, order, cross-location denial.
    expect((await techInject({ method: 'POST', url: '/api/v1/procurement/purchase-orders', payload: { location_id: location, vendor_id: acmeId, lines: [{ product_id: productA, quantity: '1' }] } })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: '/api/v1/procurement/purchase-orders', payload: { location_id: location, vendor_id: acmeId, lines: [{ product_id: productA, quantity: '1' }] } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: '/api/v1/procurement/purchase-orders', payload: { location_id: location, vendor_id: acmeId, lines: [{ product_id: productService, quantity: '1' }] } })).statusCode).toBe(400);
    const createdPo = await managerInject({ method: 'POST', url: '/api/v1/procurement/purchase-orders', payload: {
      location_id: location, vendor_id: acmeId, notes: 'Weekly restock', expected_at: '2027-01-05T12:00:00.000Z',
      lines: [{ product_id: productA, quantity: '10', bin_id: mainBin }, { product_id: productB, quantity: '6', unit_cost: '3.00' }, { product_id: productS, quantity: '2', unit_cost: '90.00' }],
    } });
    expect(createdPo.statusCode).toBe(201);
    expect(createdPo.json()).toMatchObject({ status: 'draft', vendor_name: 'Acme Supply', notes: 'Weekly restock', line_count: 3, subtotal: '238.00', total: '238.00' });
    const poId: string = createdPo.json().id;
    const lineA: string = createdPo.json().lines.find((line: { product_id: string }) => line.product_id === productA).id;
    expect(createdPo.json().lines.find((line: { product_id: string }) => line.product_id === productA)).toMatchObject({ description: 'Procurement belt', vendor_sku: 'AC-BELT', unit_cost: '4.0000', bin_id: mainBin, quantity_ordered: '10.000', quantity_open: '10.000' });
    const patched = await managerInject({ method: 'PATCH', url: `/api/v1/procurement/purchase-orders/${poId}`, payload: { notes: 'Revised restock', lines: [
      { product_id: productA, quantity: '10', bin_id: mainBin }, { product_id: productB, quantity: '4', unit_cost: '3.00' }, { product_id: productS, quantity: '2', unit_cost: '90.00' },
    ] } });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({ notes: 'Revised restock', subtotal: '232.00', total: '232.00' });
    expect((await techInject({ method: 'PATCH', url: `/api/v1/procurement/purchase-orders/${poId}`, payload: { notes: 'Denied' } })).statusCode).toBe(403);
    expect((await techInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${poId}/order` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${poId}/receive`, payload: { lines: [{ po_line_id: lineA, disposition: 'good', quantity: '1' }] } })).statusCode).toBe(409);
    const ordered = await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${poId}/order` });
    expect(ordered.statusCode).toBe(200);
    expect(ordered.json()).toMatchObject({ status: 'ordered' });
    expect(ordered.json().ordered_at).toBeTruthy();
    expect((await managerInject({ method: 'PATCH', url: `/api/v1/procurement/purchase-orders/${poId}`, payload: { notes: 'Late edit' } })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${poId}/order` })).statusCode).toBe(409);

    const otherPo = await inject({ method: 'POST', url: '/api/v1/procurement/purchase-orders', payload: { location_id: otherLocation, vendor_id: acmeId, lines: [{ product_id: productA, quantity: '2', bin_id: otherBin }] } });
    expect(otherPo.statusCode).toBe(201);
    const otherPoId: string = otherPo.json().id;
    expect((await managerInject({ method: 'GET', url: `/api/v1/procurement/purchase-orders/${otherPoId}` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'GET', url: `/api/v1/procurement/purchase-orders?location_id=${otherLocation}` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${otherPoId}/order` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${otherPoId}/receive`, payload: { lines: [{ po_line_id: otherPo.json().lines[0].id, disposition: 'good', quantity: '1' }] } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${poId}/cancel` })).json()).toMatchObject({ status: 'cancelled' });
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${poId}/receive`, payload: { lines: [{ po_line_id: lineA, disposition: 'good', quantity: '1' }] } })).statusCode).toBe(409);
    // Re-open a fresh ordered PO for receiving below.
    const receivedPo = await managerInject({ method: 'POST', url: '/api/v1/procurement/purchase-orders', payload: {
      location_id: location, vendor_id: acmeId, notes: 'Receiving order',
      lines: [{ product_id: productA, quantity: '10', bin_id: mainBin }, { product_id: productB, quantity: '4', unit_cost: '3.00' }, { product_id: productS, quantity: '2', unit_cost: '90.00' }],
    } });
    expect(receivedPo.statusCode).toBe(201);
    const receivePoId: string = receivedPo.json().id;
    const rLineA: string = receivedPo.json().lines.find((line: { product_id: string }) => line.product_id === productA).id;
    const rLineB: string = receivedPo.json().lines.find((line: { product_id: string }) => line.product_id === productB).id;
    const rLineS: string = receivedPo.json().lines.find((line: { product_id: string }) => line.product_id === productS).id;
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/order` })).statusCode).toBe(200);

    // Receiving: Technician can receive; Counter cannot. Good bulk uses the planned bin by default.
    expect((await counterInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineA, disposition: 'good', quantity: '6' }] } })).statusCode).toBe(403);
    const firstReceipt = await techInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { notes: 'First delivery', lines: [{ po_line_id: rLineA, disposition: 'good', quantity: '6' }] } });
    expect(firstReceipt.statusCode).toBe(201);
    expect(firstReceipt.json()).toMatchObject({ number: expect.stringMatching(/^GR-\d{6}$/), notes: 'First delivery' });
    expect(firstReceipt.json().lines[0]).toMatchObject({ purchase_order_line_id: rLineA, disposition: 'good', quantity: '6.000', unit_cost: '4.0000', bin_id: mainBin, inventory_unit_id: null });
    const firstReceiptId: string = firstReceipt.json().id;
    let poState = await managerInject({ method: 'GET', url: `/api/v1/procurement/purchase-orders/${receivePoId}` });
    expect(poState.json()).toMatchObject({ status: 'partial' });
    expect(poState.json().receipts).toHaveLength(1);
    expect(poState.json().lines.find((line: { id: string }) => line.id === rLineA)).toMatchObject({ quantity_received: '6.000', quantity_open: '4.000' });

    // Over-receiving is rejected; damaged and quarantine count toward ordered quantity but do not move stock.
    expect((await techInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineA, disposition: 'good', quantity: '5' }] } })).statusCode).toBe(409);
    expect((await techInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineB, disposition: 'good', quantity: '1' }] } })).statusCode).toBe(400);
    const damagedA = await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineA, disposition: 'damaged', quantity: '2' }, { po_line_id: rLineA, disposition: 'quarantine', quantity: '2' }] } });
    expect(damagedA.statusCode).toBe(201);
    const goodB = await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineB, disposition: 'good', quantity: '2', bin_id: secondBin }] } });
    expect(goodB.statusCode).toBe(201);
    expect(goodB.json().lines[0]).toMatchObject({ bin_id: secondBin, quantity: '2.000', unit_cost: '3.0000' });
    const damagedB = await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineB, disposition: 'damaged', quantity: '1' }] } });
    expect(damagedB.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineB, disposition: 'quarantine', quantity: '2' }] } })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineB, disposition: 'quarantine', quantity: '1' }] } })).statusCode).toBe(201);

    // Serialized receiving: one serial per unit, put-away bin required, duplicate serials rejected.
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineS, disposition: 'good', quantity: '2', bin_id: mainBin, serial_number: 'PUMP-1' }] } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineS, disposition: 'good', quantity: '1', serial_number: 'PUMP-1' }] } })).statusCode).toBe(400);
    const pump1 = await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineS, disposition: 'good', quantity: '1', bin_id: mainBin, serial_number: 'PUMP-1' }] } });
    expect(pump1.statusCode).toBe(201);
    expect(pump1.json().lines[0]).toMatchObject({ disposition: 'good', serial_number: 'PUMP-1', bin_id: mainBin, quantity: '1.000' });
    expect(pump1.json().lines[0].inventory_unit_id).toBeTruthy();
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineS, disposition: 'good', quantity: '1', bin_id: mainBin, serial_number: 'PUMP-1' }] } })).statusCode).toBe(409);
    const pump2 = await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineS, disposition: 'good', quantity: '1', bin_id: mainBin, serial_number: 'PUMP-2' }] } });
    expect(pump2.statusCode).toBe(201);
    poState = await managerInject({ method: 'GET', url: `/api/v1/procurement/purchase-orders/${receivePoId}` });
    expect(poState.json()).toMatchObject({ status: 'received' });
    expect(poState.json().received_at).toBeTruthy();
    const finalA = poState.json().lines.find((line: { id: string }) => line.id === rLineA);
    const finalB = poState.json().lines.find((line: { id: string }) => line.id === rLineB);
    expect(finalA).toMatchObject({ quantity_received: '6.000', quantity_damaged: '2.000', quantity_quarantine: '2.000', quantity_open: '0.000' });
    expect(finalB).toMatchObject({ quantity_received: '2.000', quantity_damaged: '1.000', quantity_quarantine: '1.000', quantity_open: '0.000' });
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/receive`, payload: { lines: [{ po_line_id: rLineS, disposition: 'good', quantity: '1', bin_id: mainBin }] } })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${receivePoId}/cancel` })).statusCode).toBe(409);

    // Stock, unit records, average costs, and movement references reflect only good receipts.
    const stockA = await managerInject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${productA}` });
    expect(stockA.json()).toEqual([expect.objectContaining({ product_id: productA, bin_id: mainBin, quantity_on_hand: '6.000' })]);
    const stockB = await managerInject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${productB}` });
    expect(stockB.json()).toEqual([expect.objectContaining({ product_id: productB, bin_id: secondBin, quantity_on_hand: '2.000' })]);
    expect((await managerInject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${productS}` })).json()).toEqual([expect.objectContaining({ product_id: productS, bin_id: mainBin, quantity_on_hand: '2', reserved: '0', available: '2' })]);
    const units = await managerInject({ method: 'GET', url: `/api/v1/inventory/units?location_id=${location}&product_id=${productS}` });
    expect(units.statusCode).toBe(200);
    expect(units.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ serial_number: 'PUMP-1', status: 'in_stock', bin_id: mainBin, unit_cost: '90.000000' }),
      expect.objectContaining({ serial_number: 'PUMP-2', status: 'in_stock', bin_id: mainBin, unit_cost: '90.000000' }),
    ]));
    expect(units.json()).toHaveLength(2);
    const costs = (await sql<{ product_id: string; average_cost: string }>`SELECT product_id,average_cost::text FROM inventory_costs WHERE location_id=${location}`.execute(database)).rows;
    expect(costs).toEqual(expect.arrayContaining([
      { product_id: productA, average_cost: '4.000000' }, { product_id: productB, average_cost: '3.000000' }, { product_id: productS, average_cost: '90.000000' },
    ]));
    const movementsA = (await sql<{ movement_type: string; quantity_delta: string; unit_cost: string; source_unit_cost: string | null; reference_type: string; reference_id: string }>`
      SELECT movement_type,quantity_delta::text,unit_cost::text,source_unit_cost::text,reference_type,reference_id FROM inventory_movements
      WHERE location_id=${location} AND product_id=${productA} ORDER BY sequence`.execute(database)).rows;
    expect(movementsA).toEqual([expect.objectContaining({ movement_type: 'receipt', quantity_delta: '6.000', unit_cost: '4.000000', source_unit_cost: '4.000000', reference_type: 'goods_receipt', reference_id: firstReceiptId })]);
    const movementsS = (await sql<{ movement_type: string; quantity_delta: string; source_unit_cost: string; reference_type: string; reference_id: string }>`
      SELECT movement_type,quantity_delta::text,source_unit_cost::text,reference_type,reference_id FROM inventory_movements
      WHERE location_id=${location} AND product_id=${productS} ORDER BY sequence`.execute(database)).rows;
    expect(movementsS).toHaveLength(2);
    expect(movementsS).toEqual(expect.arrayContaining([
      expect.objectContaining({ movement_type: 'receipt', quantity_delta: '1.000', source_unit_cost: '90.000000', reference_type: 'goods_receipt', reference_id: pump1.json().id }),
      expect.objectContaining({ movement_type: 'receipt', quantity_delta: '1.000', source_unit_cost: '90.000000', reference_type: 'goods_receipt', reference_id: pump2.json().id }),
    ]));

    // Reorder queue now reflects on-hand stock, including serialized units.
    const queueAfter = await managerInject({ method: 'GET', url: `/api/v1/procurement/reorder?location_id=${location}` });
    expect(queueAfter.json()).toEqual([expect.objectContaining({ product_id: productB, vendor_id: acmeId, on_hand: '2.000', suggested_quantity: '8.000' })]);

    // Immutable receipts and receipt lines.
    await expect(sql`UPDATE goods_receipts SET notes='changed' WHERE id=${firstReceiptId}`.execute(database)).rejects.toThrow();
    await expect(sql`DELETE FROM goods_receipt_lines WHERE goods_receipt_id=${firstReceiptId}`.execute(database)).rejects.toThrow();
    await expect(sql`UPDATE goods_receipt_lines SET quantity=99 WHERE goods_receipt_id=${firstReceiptId}`.execute(database)).rejects.toThrow();

    // Barcode receiving lookup finds open ordered/partial lines at the location.
    const lookupPo = await managerInject({ method: 'POST', url: '/api/v1/procurement/purchase-orders', payload: { location_id: location, vendor_id: acmeId, lines: [{ product_id: productB, quantity: '5', bin_id: mainBin }] } });
    expect(lookupPo.statusCode).toBe(201);
    const lookupLine: string = lookupPo.json().lines[0].id;
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${lookupPo.json().id}/order` })).statusCode).toBe(200);
    expect((await managerInject({ method: 'GET', url: `/api/v1/procurement/receiving/lookup?location_id=${location}&barcode=BC-PROC-OIL` })).json()).toEqual([
      expect.objectContaining({ purchase_order_id: lookupPo.json().id, po_line_id: lookupLine, vendor_name: 'Acme Supply', quantity_open: '5.000', bin_id: mainBin }),
    ]);
    expect((await techInject({ method: 'GET', url: `/api/v1/procurement/receiving/lookup?location_id=${location}&barcode=BC-PROC-OIL` })).statusCode).toBe(200);
    expect((await counterInject({ method: 'GET', url: `/api/v1/procurement/receiving/lookup?location_id=${location}&barcode=BC-PROC-OIL` })).statusCode).toBe(200);
    expect((await managerInject({ method: 'GET', url: `/api/v1/procurement/receiving/lookup?location_id=${otherLocation}&barcode=BC-PROC-OIL` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'GET', url: `/api/v1/procurement/receiving/lookup?location_id=${location}&barcode=UNKNOWN` })).statusCode).toBe(404);
    const partial = await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${lookupPo.json().id}/receive`, payload: { lines: [{ po_line_id: lookupLine, disposition: 'good', quantity: '2' }] } });
    expect(partial.statusCode).toBe(201);
    expect((await managerInject({ method: 'GET', url: `/api/v1/procurement/purchase-orders/${lookupPo.json().id}` })).json()).toMatchObject({ status: 'partial' });
    const cancelledPartial = await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${lookupPo.json().id}/cancel` });
    expect(cancelledPartial.statusCode).toBe(200);
    expect(cancelledPartial.json()).toMatchObject({ status: 'cancelled' });
    expect(cancelledPartial.json().cancelled_at).toBeTruthy();
    expect((await managerInject({ method: 'POST', url: `/api/v1/procurement/purchase-orders/${lookupPo.json().id}/receive`, payload: { lines: [{ po_line_id: lookupLine, disposition: 'good', quantity: '1' }] } })).statusCode).toBe(409);

    // Vendor archiving and audit trail.
    expect((await managerInject({ method: 'DELETE', url: `/api/v1/procurement/vendors/${betaId}` })).statusCode).toBe(403);
    const archived = await inject({ method: 'DELETE', url: `/api/v1/procurement/vendors/${betaId}` });
    expect(archived.statusCode).toBe(200);
    expect(archived.json().archived_at).toBeTruthy();
    const remainingVendors = await managerInject({ method: 'GET', url: `/api/v1/procurement/vendors?location_id=${location}` });
    expect(remainingVendors.json().some((vendor: { id: string }) => vendor.id === betaId)).toBe(false);
    const actions = (await sql<{ action: string }>`SELECT action FROM audit_logs WHERE organization_id=(SELECT organization_id FROM vendors WHERE id=${acmeId}) ORDER BY created_at`.execute(database)).rows.map(row => row.action);
    for (const action of ['procurement.vendor.create', 'procurement.vendor.update', 'procurement.vendor_product.create', 'procurement.vendor_product.update', 'procurement.purchase_order.create', 'procurement.purchase_order.update', 'procurement.purchase_order.order', 'procurement.purchase_order.cancel', 'procurement.receipt.create', 'procurement.vendor.archive']) {
      expect(actions).toContain(action);
    }

    const openapi = await server.inject({ method: 'GET', url: '/api/v1/openapi.json' });
    expect(openapi.statusCode).toBe(200);
    for (const path of ['/api/v1/procurement/vendors', '/api/v1/procurement/vendors/{id}/products', '/api/v1/procurement/vendor-products/{id}', '/api/v1/procurement/reorder', '/api/v1/procurement/reorder/purchase-orders', '/api/v1/procurement/purchase-orders', '/api/v1/procurement/purchase-orders/{id}', '/api/v1/procurement/purchase-orders/{id}/order', '/api/v1/procurement/purchase-orders/{id}/cancel', '/api/v1/procurement/purchase-orders/{id}/receive', '/api/v1/procurement/receiving/lookup']) {
      expect(openapi.json().paths).toHaveProperty(path);
    }
  }, 30000);
});
