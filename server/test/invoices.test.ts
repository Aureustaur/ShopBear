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
const databaseName = `invoices_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'invoice-test-password';
const num = (value: unknown) => Number(value);

describe('tax settings and immutable invoices', () => {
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
    await createFirstAdmin(db, 'Invoice Admin', 'invoice-admin@example.test', password);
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

  it('computes stacked jurisdiction tax, freezes snapshots, and enforces payments, voids, and RBAC', async () => {
    if (!app || !db) throw new Error('Invoice test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'invoice-admin@example.test', password } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };

    // Branch location in Los Angeles, California, with county for the stacked tax rules.
    const branchRes = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Tax Branch', code: 'TAXBR', region: 'CA', county: 'Los Angeles', city: 'Los Angeles' } });
    expect(branchRes.statusCode).toBe(201);
    const branch: string = branchRes.json().id;
    for (const [name, email, role] of [['Inv Manager', 'inv-manager@example.test', 'Manager'], ['Inv Tech', 'inv-tech@example.test', 'Tech'], ['Inv Counter', 'inv-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: branch } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('inv-manager@example.test');
    const techInject = await loginAs('inv-tech@example.test');
    const counterInject = await loginAs('inv-counter@example.test');

    // Products: a bulk part (taxable by default) and labor service (non-taxable by default).
    const partRes = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'INV-PART', name: 'Tax part', product_type: 'part_bulk', default_sale_price: '100.00', default_cost: '40.0000' } });
    expect(partRes.statusCode).toBe(201);
    const partId: string = partRes.json().id;
    const serviceRes = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'INV-SVC', name: 'Tax labor', product_type: 'service', default_sale_price: '50.00', default_cost: '0.0000' } });
    expect(serviceRes.statusCode).toBe(201);
    const serviceId: string = serviceRes.json().id;
    const customerRes = await inject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: branch, type: 'business', display_name: 'Acme Auto', tax_exempt: false } });
    expect(customerRes.statusCode).toBe(201);
    const customerId: string = customerRes.json().id;

    // Tax settings RBAC: only tax.manage users can read or change rules and taxability.
    const rules = { location_id: branch, rules: [
      { level: 'state', name: 'CA', rate: '0.0725', effective_from: '2026-01-01' },
      { level: 'county', name: 'Los Angeles', rate: '0.01', effective_from: '2026-01-01' },
      { level: 'city', name: 'Los Angeles', rate: '0.0025', effective_from: '2026-01-01' },
    ] };
    expect((await counterInject({ method: 'GET', url: `/api/v1/tax/rules?location_id=${branch}` })).statusCode).toBe(403);
    expect((await counterInject({ method: 'PUT', url: '/api/v1/tax/rules', payload: rules })).statusCode).toBe(403);
    expect((await techInject({ method: 'PUT', url: '/api/v1/tax/rules', payload: rules })).statusCode).toBe(403);
    expect((await counterInject({ method: 'PUT', url: '/api/v1/tax/taxability', payload: { location_id: branch, items: [{ product_type: 'service', taxable: true }] } })).statusCode).toBe(403);
    expect((await counterInject({ method: 'PUT', url: `/api/v1/tax/customers/${customerId}/exempt`, payload: { tax_exempt: true } })).statusCode).toBe(403);
    const savedRules = await managerInject({ method: 'PUT', url: '/api/v1/tax/rules', payload: rules });
    expect(savedRules.statusCode).toBe(200);
    expect(savedRules.json()).toHaveLength(3);
    expect(savedRules.json().map((rule: { level: string }) => rule.level)).toEqual(['state', 'county', 'city']);
    expect((await managerInject({ method: 'GET', url: `/api/v1/tax/rules?location_id=${branch}` })).json()).toHaveLength(3);
    const taxability = await managerInject({ method: 'GET', url: `/api/v1/tax/taxability?location_id=${branch}` });
    expect(taxability.statusCode).toBe(200);
    expect(taxability.json()).toEqual([
      { product_type: 'part_bulk', taxable: true }, { product_type: 'part_serialized', taxable: true },
      { product_type: 'service', taxable: false }, { product_type: 'non_inventory', taxable: false },
    ]);

    // Invoice line access: a Tech cannot create invoices.
    const invoiceBody = { location_id: branch, customer_id: customerId, lines: [
      { product_id: partId, quantity: '2', unit_price: '100.00' },
      { product_id: serviceId, quantity: '1', unit_price: '50.00' },
    ] };
    expect((await techInject({ method: 'POST', url: '/api/v1/invoices', payload: invoiceBody })).statusCode).toBe(403);

    // Invoice 1: 2 parts at 100 = 200.00 (tax 17.00) plus labor 50.00 (no tax). Total 267.00.
    const created = await counterInject({ method: 'POST', url: '/api/v1/invoices', payload: invoiceBody });
    expect(created.statusCode).toBe(201);
    const invoice1 = created.json();
    const invoice1Id: string = invoice1.id;
    expect(invoice1.number).toBe('1');
    expect(invoice1).toMatchObject({
      customer_name: 'Acme Auto', customer_tax_exempt: false, location_name: 'Tax Branch',
      location_jurisdiction: { state: 'CA', county: 'Los Angeles', city: 'Los Angeles' },
      balance_due: '267.00', voided: null, payments: [],
    });
    expect([num(invoice1.subtotal), num(invoice1.tax_total), num(invoice1.total)]).toEqual([250, 17, 267]);
    expect(invoice1.lines).toHaveLength(2);
    expect(invoice1.lines[0]).toMatchObject({ line_no: 1, product_type: 'part_bulk', description: 'Tax part', taxable: true });
    expect([num(invoice1.lines[0].quantity), num(invoice1.lines[0].unit_price), num(invoice1.lines[0].unit_cost), num(invoice1.lines[0].line_subtotal), num(invoice1.lines[0].tax_amount)]).toEqual([2, 100, 40, 200, 17]);
    expect(invoice1.lines[1]).toMatchObject({ line_no: 2, product_type: 'service', description: 'Tax labor', taxable: false });
    expect([num(invoice1.lines[1].line_subtotal), num(invoice1.lines[1].tax_amount)]).toEqual([50, 0]);
    expect(invoice1.tax_lines).toHaveLength(3);
    expect(invoice1.tax_lines.map((line: { jurisdiction_level: string; jurisdiction_name: string }) => [line.jurisdiction_level, line.jurisdiction_name])).toEqual([
      ['state', 'CA'], ['county', 'Los Angeles'], ['city', 'Los Angeles'],
    ]);
    expect(invoice1.tax_lines.map((line: { rate: string; taxable_amount: string; tax_amount: string }) => [num(line.rate), num(line.taxable_amount), num(line.tax_amount)])).toEqual([
      [0.0725, 200, 14.5], [0.01, 200, 2], [0.0025, 200, 0.5],
    ]);

    // Invoice numbers are sequential per location.
    const second = await counterInject({ method: 'POST', url: '/api/v1/invoices', payload: { location_id: branch, lines: [{ description: 'Manual fee', quantity: '1', unit_price: '10.00', product_type: 'non_inventory' }] } });
    expect(second.statusCode).toBe(201);
    expect(second.json()).toMatchObject({ number: '2', customer_name: 'Walk-in customer', customer_id: null, tax_lines: [] });
    expect(num(second.json().total)).toBe(10);

    // Later edits must not change the frozen invoice snapshot.
    expect((await inject({ method: 'PUT', url: `/api/v1/inventory/products/${partId}`, payload: { name: 'Renamed part', default_sale_price: '999.00', default_cost: '1.0000' } })).statusCode).toBe(200);
    expect((await managerInject({ method: 'PUT', url: '/api/v1/tax/rules', payload: { location_id: branch, rules: [{ level: 'state', name: 'CA', rate: '0.2', effective_from: '2026-01-01' }] } })).statusCode).toBe(200);
    expect((await managerInject({ method: 'PUT', url: `/api/v1/customers/${customerId}`, payload: { display_name: 'Acme Renamed', tax_exempt: true } })).statusCode).toBe(200);
    const frozen = await techInject({ method: 'GET', url: `/api/v1/invoices/${invoice1Id}` });
    expect(frozen.statusCode).toBe(200);
    expect(frozen.json()).toMatchObject({
      number: '1', customer_name: 'Acme Auto', customer_tax_exempt: false, location_name: 'Tax Branch',
      location_jurisdiction: { state: 'CA', county: 'Los Angeles', city: 'Los Angeles' },
    });
    expect([num(frozen.json().subtotal), num(frozen.json().tax_total), num(frozen.json().total)]).toEqual([250, 17, 267]);
    expect(frozen.json().lines[0]).toMatchObject({ description: 'Tax part', product_type: 'part_bulk' });
    expect([num(frozen.json().lines[0].unit_price), num(frozen.json().lines[0].unit_cost), num(frozen.json().lines[0].tax_amount)]).toEqual([100, 40, 17]);
    expect(num(frozen.json().tax_lines[0].rate)).toBe(0.0725);
    expect(num(frozen.json().tax_lines[2].tax_amount)).toBe(0.5);

    // The database blocks edits and deletes of invoice records.
    await expect(sql`UPDATE invoices SET customer_name='Changed' WHERE id=${invoice1Id}`.execute(database)).rejects.toThrow();
    await expect(sql`DELETE FROM invoice_lines WHERE invoice_id=${invoice1Id}`.execute(database)).rejects.toThrow();
    await expect(sql`UPDATE invoice_tax_lines SET rate=0.5 WHERE invoice_id=${invoice1Id}`.execute(database)).rejects.toThrow();

    // Payments: Tech is denied. Counter pays 100.00, overpayment is rejected, then pays the balance.
    expect((await techInject({ method: 'POST', url: `/api/v1/invoices/${invoice1Id}/payments`, payload: { amount: '10.00', method: 'cash' } })).statusCode).toBe(403);
    const pay1 = await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoice1Id}/payments`, payload: { amount: '100.00', method: 'cash', reference: 'Drawer 1' } });
    expect(pay1.statusCode).toBe(200);
    expect(pay1.json().balance_due).toBe('167.00');
    expect(pay1.json().payments).toHaveLength(1);
    expect(pay1.json().payments[0]).toMatchObject({ amount: '100.00', method: 'cash', reference: 'Drawer 1' });
    expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoice1Id}/payments`, payload: { amount: '167.01', method: 'card', reference: 'AUTH-1' } })).statusCode).toBe(409);
    const pay2 = await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoice1Id}/payments`, payload: { amount: '167.00', method: 'card', reference: 'AUTH-2' } });
    expect(pay2.statusCode).toBe(200);
    expect(pay2.json().balance_due).toBe('0.00');
    expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoice1Id}/payments`, payload: { amount: '0.01', method: 'cash' } })).statusCode).toBe(409);

    // Void is append-only: the snapshot and totals stay, and a second void is rejected.
    expect((await techInject({ method: 'POST', url: `/api/v1/invoices/${invoice1Id}/void`, payload: { reason: 'Denied' } })).statusCode).toBe(403);
    const voided = await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoice1Id}/void`, payload: { reason: 'Duplicate entry' } });
    expect(voided.statusCode).toBe(200);
    expect(voided.json()).toMatchObject({ voided: { reason: 'Duplicate entry' }, total: '267.00', customer_name: 'Acme Auto' });
    expect(voided.json().lines).toHaveLength(2);
    expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoice1Id}/void`, payload: {} })).statusCode).toBe(409);
    expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoice1Id}/payments`, payload: { amount: '1.00', method: 'cash' } })).statusCode).toBe(409);
    const list = await techInject({ method: 'GET', url: `/api/v1/invoices?location_id=${branch}` });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toHaveLength(2);
    expect(list.json().find((row: { id: string }) => row.id === invoice1Id)).toMatchObject({ voided: true, balance_due: '0.00' });

    // Customer exemption: set by a tax.manage user, applied to new invoices, frozen on the invoice.
    expect((await managerInject({ method: 'PUT', url: `/api/v1/tax/customers/${customerId}/exempt`, payload: { tax_exempt: true, resale_cert_no: 'RESALE-1' } })).statusCode).toBe(200);
    expect((await inject({ method: 'GET', url: `/api/v1/customers/${customerId}` })).json()).toMatchObject({ tax_exempt: true, resale_cert_no: 'RESALE-1' });
    const exemptInvoice = await counterInject({ method: 'POST', url: '/api/v1/invoices', payload: { location_id: branch, customer_id: customerId, lines: [{ product_id: partId, quantity: '1', unit_price: '100.00' }] } });
    expect(exemptInvoice.statusCode).toBe(201);
    expect(exemptInvoice.json()).toMatchObject({ number: '3', customer_name: 'Acme Renamed', customer_tax_exempt: true });
    expect([num(exemptInvoice.json().subtotal), num(exemptInvoice.json().tax_total), num(exemptInvoice.json().total)]).toEqual([100, 0, 100]);
    expect(exemptInvoice.json().tax_lines).toEqual([]);
    // Exempt lines are frozen with the product description and price at creation time.
    // The line keeps the item-type taxable flag; the frozen customer exemption zeroes the tax.
    expect(exemptInvoice.json().lines[0]).toMatchObject({ description: 'Renamed part', taxable: true });
    expect(num(exemptInvoice.json().lines[0].tax_amount)).toBe(0);
    expect((await managerInject({ method: 'PUT', url: `/api/v1/tax/customers/${customerId}/exempt`, payload: { tax_exempt: false } })).statusCode).toBe(200);
    expect((await inject({ method: 'GET', url: `/api/v1/invoices/${exemptInvoice.json().id}` })).json()).toMatchObject({ customer_tax_exempt: true });
    expect(num((await inject({ method: 'GET', url: `/api/v1/invoices/${exemptInvoice.json().id}` })).json().tax_total)).toBe(0);

    // Item-type taxability override: make services taxable at the branch. Current rule set is CA 20%.
    const overridden = await managerInject({ method: 'PUT', url: '/api/v1/tax/taxability', payload: { location_id: branch, items: [{ product_type: 'service', taxable: true }] } });
    expect(overridden.statusCode).toBe(200);
    expect(overridden.json()).toContainEqual({ product_type: 'service', taxable: true });
    const serviceInvoice = await counterInject({ method: 'POST', url: '/api/v1/invoices', payload: { location_id: branch, customer_id: customerId, lines: [{ product_id: serviceId, quantity: '1', unit_price: '50.00' }] } });
    expect(serviceInvoice.statusCode).toBe(201);
    expect(serviceInvoice.json()).toMatchObject({ number: '4', customer_name: 'Acme Renamed', customer_tax_exempt: false });
    expect([num(serviceInvoice.json().subtotal), num(serviceInvoice.json().tax_total), num(serviceInvoice.json().total)]).toEqual([50, 10, 60]);
    expect(serviceInvoice.json().tax_lines).toHaveLength(1);
    expect(serviceInvoice.json().tax_lines[0]).toMatchObject({ jurisdiction_level: 'state', jurisdiction_name: 'CA' });
    expect([num(serviceInvoice.json().tax_lines[0].rate), num(serviceInvoice.json().tax_lines[0].tax_amount)]).toEqual([0.2, 10]);

    // Audit rows exist for tax and invoice writes.
    const audited = (await sql<{ action: string }>`SELECT action FROM audit_logs`.execute(database)).rows.map(row => row.action);
    for (const action of ['tax.rules.set', 'tax.taxability.set', 'customer.tax_exempt.set', 'invoice.create', 'invoice.payment.create', 'invoice.void']) {
      expect(audited).toContain(action);
    }
  });
});
