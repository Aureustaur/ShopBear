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
import { tenderSplit } from '../src/pos.js';

// A new database on the dedicated test server keeps this file independent of other workers.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `pos_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'pos-test-password';

describe('OTC POS integration', () => {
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
    await createFirstAdmin(db, 'POS Admin', 'pos-admin@example.test', password);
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

  it('runs sessions, sales, tenders, returns, Z-reports, and access rules', async () => {
    if (!app || !db) throw new Error('POS test setup failed');
    const server = app;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'pos-admin@example.test', password } });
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
    for (const [name, email, role] of [['POS Manager', 'pos-manager@example.test', 'Manager'], ['POS Tech', 'pos-tech@example.test', 'Tech'], ['POS Counter', 'pos-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const counterInject = await loginAs('pos-counter@example.test');
    const techInject = await loginAs('pos-tech@example.test');

    // Products: bulk belt (stock 5) and a serialized pump with one in-stock unit.
    const belt = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'POS-BELT', name: 'POS belt', product_type: 'part_bulk', default_sale_price: '20.00', default_cost: '5.0000' } });
    expect(belt.statusCode).toBe(201);
    const beltId: string = belt.json().id;
    const pump = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'POS-PUMP', name: 'POS pump', product_type: 'part_serialized', default_sale_price: '150.00', default_cost: '100.0000' } });
    expect(pump.statusCode).toBe(201);
    const pumpId: string = pump.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: { location_id: location, product_id: beltId, quantity: '5', unit_cost: '5.0000', reason: 'opening' } })).statusCode).toBe(201);
    const unitRes = await inject({ method: 'POST', url: '/api/v1/inventory/units', payload: { location_id: location, product_id: pumpId, serial_number: 'POS-SN-1', unit_cost: '100.0000' } });
    expect(unitRes.statusCode).toBe(201);
    const unitId: string = unitRes.json().id;

    // Register and session RBAC
    const register = await inject({ method: 'POST', url: '/api/v1/pos/registers', payload: { location_id: location, code: 'R1', name: 'Front counter' } });
    expect(register.statusCode).toBe(201);
    const registerId: string = register.json().id;
    expect((await counterInject({ method: 'POST', url: '/api/v1/pos/registers', payload: { location_id: location, code: 'R2', name: 'Denied' } })).statusCode).toBe(403);
    expect((await techInject({ method: 'POST', url: '/api/v1/pos/sessions', payload: { location_id: location, register_id: registerId, opening_cash: '100.00' } })).statusCode).toBe(403);
    expect((await techInject({ method: 'GET', url: `/api/v1/pos/registers?location_id=${location}` })).statusCode).toBe(200);

    const open = await inject({ method: 'POST', url: '/api/v1/pos/sessions', payload: { location_id: location, register_id: registerId, opening_cash: '100.00' } });
    expect(open.statusCode).toBe(201);
    const sessionId: string = open.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/pos/sessions', payload: { location_id: location, register_id: registerId, opening_cash: '10.00' } })).statusCode).toBe(409);

    // Sale: 2 belts at 20.00 = 40.00. Cash 50.00 gives change 10.00. Stock falls from 5 to 3.
    const sale1 = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '2', unit_price: '20.00' }], tenders: [{ type: 'cash', amount: '50.00' }] } });
    expect(sale1.statusCode).toBe(201);
    expect(sale1.json()).toMatchObject({ subtotal: '40.00', total: '40.00', change_due: '10.00', tax_amount: '0.00' });
    const sale1Line = sale1.json().lines[0];
    expect(sale1Line).toMatchObject({ description: 'POS belt', sku: 'POS-BELT', quantity: '2', unit_price: '20', line_total: '40' });
    const stock1 = await inject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${beltId}` });
    expect(stock1.json()[0].quantity_on_hand).toBe('3.000');

    // Insufficient stock is rejected and leaves stock unchanged.
    const tooMany = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '9', unit_price: '20.00' }], tenders: [{ type: 'cash', amount: '200.00' }] } });
    expect(tooMany.statusCode).toBe(409);
    const stockAfterReject = await inject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${beltId}` });
    expect(stockAfterReject.json()[0].quantity_on_hand).toBe('3.000');

    // Split tender mismatch: card 10.00 + cash 10.00 on a 40.00 sale does not cover the total.
    const short = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '20.00' }], tenders: [{ type: 'card', amount: '5.00', card_reference: 'AUTH-1' }, { type: 'cash', amount: '5.00' }] } });
    expect(short.statusCode).toBe(400);
    // Split tender that covers the total: card 15.00 and cash 5.00 on a 20.00 sale.
    const split = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '20.00' }], tenders: [{ type: 'card', amount: '15.00', card_reference: 'AUTH-2' }, { type: 'cash', amount: '5.00' }] } });
    expect(split.statusCode).toBe(201);
    expect(split.json()).toMatchObject({ total: '20.00', change_due: '0.00' });
    const cardNoRef = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '20.00' }], tenders: [{ type: 'card', amount: '20.00' }] } });
    expect(cardNoRef.statusCode).toBe(400);

    // Serialized sale marks the unit sold. Cash 150.00 is exact.
    const pumpSale = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: pumpId, quantity: '1', unit_price: '150.00', inventory_unit_id: unitId }], tenders: [{ type: 'cash', amount: '150.00' }] } });
    expect(pumpSale.statusCode).toBe(201);
    const pumpSaleLine = pumpSale.json().lines[0];
    const unitAfterSale = await inject({ method: 'GET', url: `/api/v1/inventory/units?location_id=${location}&product_id=${pumpId}` });
    expect(unitAfterSale.json()[0].status).toBe('sold');
    const soldAgain = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: pumpId, quantity: '1', unit_price: '150.00', inventory_unit_id: unitId }], tenders: [{ type: 'cash', amount: '150.00' }] } });
    expect(soldAgain.statusCode).toBe(409);

    // Stock: 5 start, sale 2 -> 3, split sale 1 -> 2. Returns: restock the 2 belts from sale 1 -> 4.
    // Refund cap blocks a second 40.00 refund.
    const restock = await inject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds`, payload: { session_id: sessionId, lines: [{ sale_line_id: sale1Line.id, quantity: '2', disposition: 'restock', amount: '40.00' }], tender: { type: 'cash', amount: '40.00' } } });
    expect(restock.statusCode).toBe(201);
    const stockAfterRestock = await inject({ method: 'GET', url: `/api/v1/inventory/stock?location_id=${location}&product_id=${beltId}` });
    expect(stockAfterRestock.json()[0].quantity_on_hand).toBe('4.000');
    const overRefund = await inject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds`, payload: { session_id: sessionId, lines: [{ sale_line_id: sale1Line.id, quantity: '1', disposition: 'restock', amount: '20.00' }], tender: { type: 'cash', amount: '20.00' } } });
    expect(overRefund.statusCode).toBe(409);
    const overQty = await inject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds`, payload: { session_id: sessionId, lines: [{ sale_line_id: sale1Line.id, quantity: '1', disposition: 'restock', amount: '10.00' }], tender: { type: 'cash', amount: '10.00' } } });
    expect(overQty.statusCode).toBe(409);

    // Defective return on the serialized unit: the unit becomes defective, not sellable.
    const defective = await inject({ method: 'POST', url: `/api/v1/pos/sales/${pumpSale.json().id}/refunds`, payload: { session_id: sessionId, lines: [{ sale_line_id: pumpSaleLine.id, quantity: '1', disposition: 'defective', amount: '150.00' }], tender: { type: 'cash', amount: '150.00' } } });
    expect(defective.statusCode).toBe(201);
    const unitAfterDefective = await inject({ method: 'GET', url: `/api/v1/inventory/units?location_id=${location}&product_id=${pumpId}` });
    expect(unitAfterDefective.json()[0].status).toBe('defective');

    // Z-report before close: three completed sales (belt 40, split belt 20, pump 150). Two refunds total 190.
    const z = await inject({ method: 'GET', url: `/api/v1/pos/sessions/${sessionId}/z-report` });
    expect(z.statusCode).toBe(200);
    expect(z.json()).toMatchObject({ sales_count: 3, refunds: '190.00', tax_amount: '0.00' });

    // Close: opening 100 + cash kept (40 + 5 + 150 = 195) - cash refunds (40 + 150 = 190) = 105.00. Counted 103.00 gives variance -2.00.
    const close = await inject({ method: 'POST', url: `/api/v1/pos/sessions/${sessionId}/close`, payload: { counted_cash: '103.00' } });
    expect(close.statusCode).toBe(200);
    expect(close.json()).toMatchObject({ status: 'closed', expected_cash: '105.00', counted_cash: '103.00', variance: '-2.00' });
    expect((await inject({ method: 'POST', url: `/api/v1/pos/sessions/${sessionId}/close`, payload: { counted_cash: '1.00' } })).statusCode).toBe(409);
    const zClosed = await inject({ method: 'GET', url: `/api/v1/pos/sessions/${sessionId}/z-report` });
    expect(zClosed.json()).toMatchObject({ gross_sales: '210.00', refunds: '190.00', net_sales: '20.00', expected_cash: '105.00', variance: '-2.00' });
    expect(zClosed.json().tenders).toMatchObject({ card_sales: '15.00' });
    expect((await counterInject({ method: 'GET', url: `/api/v1/pos/sessions/${sessionId}/z-report` })).statusCode).toBe(200);
    expect((await techInject({ method: 'GET', url: `/api/v1/pos/sales?location_id=${location}` })).statusCode).toBe(200);

    // Audit rows exist for POS writes.
    const audited = (await sql<{ action: string }>`SELECT action FROM audit_logs`.execute(db)).rows;
    for (const action of ['pos.session.open', 'pos.sale.create', 'pos.refund.create', 'pos.session.close']) {
      expect(audited.map(row => row.action)).toContain(action);
    }
  });

  it('computes tender splits in cents', () => {
    expect(tenderSplit(4000, [{ type: 'cash', amount: '50.00', card_reference: null }])).toEqual({ cashKept: 4000, cardTotal: 0, change: 1000 });
    expect(tenderSplit(2000, [{ type: 'card', amount: '15.00', card_reference: 'A' }, { type: 'cash', amount: '5.00', card_reference: null }])).toEqual({ cashKept: 500, cardTotal: 1500, change: 0 });
    expect(() => tenderSplit(4000, [{ type: 'card', amount: '50.00', card_reference: 'A' }])).toThrow('Card tenders cannot exceed the sale total');
    expect(() => tenderSplit(4000, [{ type: 'cash', amount: '39.99', card_reference: null }])).toThrow('Tenders do not cover the sale total');
  });
});
