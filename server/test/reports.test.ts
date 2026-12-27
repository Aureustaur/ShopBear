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
import { expenseHistoryReport, inventoryValuation, invoiceAgeReport, invoiceReceivablesReport, storeCreditReport } from '../src/reports.js';

// A new database on the dedicated test server keeps this file independent of other workers.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `reports_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'reports-test-password';

describe('expenses and financial reports integration', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: testUrl });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
      // History fixtures use UTC timestamps at day boundaries; keep all pool sessions in UTC.
      await admin.query(`ALTER DATABASE "${databaseName}" SET timezone TO 'UTC'`);
    } finally { await admin.end(); }
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    process.env.COMMERCE_WEBHOOK_SECRET = 'test-only-webhook-secret';
    db = createDatabase(isolatedUrl.toString());
    await migrate(db, 'up');
    await seed(db);
    await createFirstAdmin(db, 'Report Admin', 'report-admin@example.test', password);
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

  it('records expenses, voids them, reports P&L, tax, valuation, and enforces access rules', async () => {
    if (!app || !db) throw new Error('Reports test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'report-admin@example.test', password } });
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
    for (const [name, email, role] of [['Report Manager', 'report-manager@example.test', 'Manager'], ['Report Tech', 'report-tech@example.test', 'Tech'], ['Report Counter', 'report-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('report-manager@example.test');
    const techInject = await loginAs('report-tech@example.test');
    const counterInject = await loginAs('report-counter@example.test');

    // Products: a bulk belt at cost 5.00 (stock 5 at 5.00) and a serialized pump at cost 100.00.
    const belt = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'RPT-BELT', name: 'Report belt', product_type: 'part_bulk', default_sale_price: '20.00', default_cost: '5.0000' } });
    expect(belt.statusCode).toBe(201);
    const beltId: string = belt.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: { location_id: location, product_id: beltId, quantity: '5', unit_cost: '5.0000', reason: 'opening' } })).statusCode).toBe(201);
    const pump = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'RPT-PUMP', name: 'Report pump', product_type: 'part_serialized', default_sale_price: '150.00', default_cost: '100.0000' } });
    expect(pump.statusCode).toBe(201);
    const pumpId: string = pump.json().id;
    const unitRes = await inject({ method: 'POST', url: '/api/v1/inventory/units', payload: { location_id: location, product_id: pumpId, serial_number: 'RPT-SN-1', unit_cost: '100.0000' } });
    expect(unitRes.statusCode).toBe(201);

    // Expenses: create, list, role checks.
    expect((await counterInject({ method: 'POST', url: '/api/v1/expenses', payload: { location_id: location, expense_date: '2026-12-10', category: 'utilities', description: 'Power bill', amount: '30.00' } })).statusCode).toBe(201);
    const expense = await managerInject({ method: 'POST', url: '/api/v1/expenses', payload: { location_id: location, expense_date: '2026-12-11', category: 'rent', description: 'Rent test', amount: '500.00' } });
    expect(expense.statusCode).toBe(201);
    const expenseId: string = expense.json().id;
    expect((await techInject({ method: 'POST', url: '/api/v1/expenses', payload: { location_id: location, expense_date: '2026-12-10', category: 'other', description: 'Denied', amount: '1.00' } })).statusCode).toBe(403);
    expect((await techInject({ method: 'GET', url: `/api/v1/expenses?location_id=${location}` })).statusCode).toBe(403);
    expect((await counterInject({ method: 'GET', url: `/api/v1/expenses?location_id=${location}` })).statusCode).toBe(200);
    const listed = await managerInject({ method: 'GET', url: `/api/v1/expenses?location_id=${location}&from=2026-12-01&to=2026-12-31` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toHaveLength(2);

    // Void: counter cannot void, manager can. A second void is rejected. Rent is excluded from P&L after void.
    expect((await counterInject({ method: 'POST', url: `/api/v1/expenses/${expenseId}/void`, payload: { reason: 'Mistake' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: `/api/v1/expenses/${expenseId}/void`, payload: { reason: 'Entered twice' } })).statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: `/api/v1/expenses/${expenseId}/void`, payload: { reason: 'Again' } })).statusCode).toBe(409);
    const afterVoid = await managerInject({ method: 'GET', url: `/api/v1/expenses?location_id=${location}` });
    expect(afterVoid.json().find((row: { id: string }) => row.id === expenseId)).toMatchObject({ voided: true, void_reason: 'Entered twice' });

    // Trigger: voided expenses cannot be updated, and expense rows cannot be deleted.
    await expect(sql`UPDATE expenses SET amount=1 WHERE id=${expenseId}`.execute(db)).rejects.toThrow(/Voided expenses cannot be changed/);
    await expect(sql`DELETE FROM expenses WHERE id=${expenseId}`.execute(db)).rejects.toThrow(/Expenses cannot be deleted/);

    // Known dataset, December 2026:
    // POS: sell 2 belts at 20.00 (cost 5.00 each) = 40.00 revenue, 10.00 cost.
    const sale = await managerInject({ method: 'POST', url: '/api/v1/pos/registers', payload: { location_id: location, code: 'RPT1', name: 'Report register' } });
    expect(sale.statusCode).toBe(201);
    const session = await managerInject({ method: 'POST', url: '/api/v1/pos/sessions', payload: { location_id: location, register_id: sale.json().id, opening_cash: '0.00' } });
    expect(session.statusCode).toBe(201);
    const sessionId: string = session.json().id;
    const sold = await managerInject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '2', unit_price: '20.00' }], tenders: [{ type: 'cash', amount: '40.00' }] } });
    expect(sold.statusCode).toBe(201);
    const soldLineId: string = sold.json().lines[0].id;
    // Refund 1 belt back to stock: refund 20.00, cost 5.00 returned.
    const refund = await managerInject({ method: 'POST', url: `/api/v1/pos/sales/${sold.json().id}/refunds`, payload: { session_id: sessionId, lines: [{ sale_line_id: soldLineId, quantity: '1', disposition: 'restock', amount: '20.00' }], tender: { type: 'cash', amount: '20.00' } } });
    expect(refund.statusCode).toBe(201);

    // Invoice: one pump at 100.00 with cost 40.00, paid in full (no tax rules, so tax is 0).
    const customer = await managerInject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: location, type: 'individual', display_name: 'Report customer' } });
    expect(customer.statusCode).toBe(201);
    const invoice = await managerInject({ method: 'POST', url: '/api/v1/invoices', payload: { location_id: location, customer_id: customer.json().id, lines: [{ description: 'Service part', quantity: '1', unit_price: '100.00', unit_cost: '40.0000', product_type: 'part_bulk' }] } });
    expect(invoice.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: `/api/v1/invoices/${invoice.json().id}/payments`, payload: { amount: '100.00', method: 'cash' } })).statusCode).toBe(200);

    // P&L (date-independent dataset: use a wide range that covers today's sales and the expenses).
    const pnl = await managerInject({ method: 'GET', url: `/api/v1/reports/pnl?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(pnl.statusCode).toBe(200);
    // Revenue = POS 40.00 - refund 20.00 + invoice paid 100.00 (tax 0) = 120.00.
    // COGS = POS sold 10.00 - restocked 5.00 + invoice cost 40.00 = 45.00.
    // Expenses = 30.00 (power bill). The rent row was voided and is excluded.
    expect(pnl.json()).toMatchObject({ revenue: '120.00', cogs: '45.00', expenses: '30.00', net: '45.00' });
    expect(pnl.json().expenses_by_category).toEqual([{ category: 'utilities', amount: '30.00', count: 1 }]);

    // Cash flow for the same dataset: POS cash sale 40.00 and refund 20.00, invoice cash payment 100.00, utilities expense 30.00.
    const cashFlow = await managerInject({ method: 'GET', url: `/api/v1/reports/cash-flow?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(cashFlow.statusCode).toBe(200);
    expect(cashFlow.json()).toMatchObject({ inflow_total: '140.00', outflow_total: '50.00', net_cash_flow: '90.00' });
    expect(cashFlow.json().inflows).toEqual([
      { category: 'pos_sales', method: 'cash', amount: '40.00', count: 1 },
      { category: 'invoice_payments', method: 'cash', amount: '100.00', count: 1 },
    ]);
    expect(cashFlow.json().outflows).toEqual([
      { category: 'pos_refunds', method: 'cash', amount: '20.00', count: 1 },
      { category: 'expenses', method: 'other', amount: '30.00', count: 1 },
    ]);
    const cashFlowCsvRes = await managerInject({ method: 'GET', url: `/api/v1/reports/cash-flow.csv?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(cashFlowCsvRes.statusCode).toBe(200);
    expect(cashFlowCsvRes.headers['content-type']).toContain('text/csv');
    expect(cashFlowCsvRes.body).toContain('inflow,pos_sales,cash,40.00,1');
    expect(cashFlowCsvRes.body).toContain('outflow,expenses,other,30.00,1');
    expect(cashFlowCsvRes.body).toContain('summary,net_cash_flow,,90.00,');
    expect((await counterInject({ method: 'GET', url: `/api/v1/reports/cash-flow?location_id=${location}` })).statusCode).toBe(403);
    expect((await techInject({ method: 'GET', url: `/api/v1/reports/cash-flow.pdf?location_id=${location}` })).statusCode).toBe(403);

    // Tax liability: no invoice tax rules exist in this test, so no jurisdiction rows.
    const tax = await managerInject({ method: 'GET', url: `/api/v1/reports/tax-liability?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(tax.statusCode).toBe(200);
    expect(tax.json()).toMatchObject({ rows: [], total_tax_collected: '0.00' });

    // Inventory valuation: belts 5 - 2 sold + 1 restocked = 4 at 5.00 average cost = 20.00. The pump unit is in stock at 100.00.
    const valuation = await managerInject({ method: 'GET', url: `/api/v1/reports/inventory-valuation?location_id=${location}` });
    expect(valuation.statusCode).toBe(200);
    const beltRow = valuation.json().rows.find((row: { sku: string }) => row.sku === 'RPT-BELT');
    expect(beltRow).toMatchObject({ bulk_quantity: '4.000', average_cost: '5.000000', value: '20.00' });
    expect(Number(valuation.json().total_value)).toBeGreaterThan(0);
    expect(unitRes.statusCode).toBe(201);

    // E-commerce revenue: two shipped webhook orders (one returned) and one cancelled order.
    const webhookSecret = process.env.COMMERCE_WEBHOOK_SECRET;
    if (!webhookSecret) throw new Error('Missing commerce webhook secret');
    const sendOrder = (eventId: string, externalId: string) => {
      const body = JSON.stringify({ event_id: eventId, location_id: location, external_id: externalId, customer_name: 'Web buyer', currency: 'USD', lines: [{ product_id: beltId, quantity: '1', unit_price: '20.00' }] });
      return server.inject({ method: 'POST', url: '/api/v1/webhooks/commerce/shopstore',
        headers: { 'content-type': 'application/json', 'x-shopbear-signature': createHmac('sha256', webhookSecret).update(body).digest('hex') }, payload: body });
    };
    const advance = (id: string, to: string) => managerInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${id}/advance?location_id=${location}`, payload: { to } });
    const shippedOrder = await sendOrder('evt-rpt-1', 'RPT-EXT-1');
    expect(shippedOrder.statusCode).toBe(201);
    for (const to of ['picking', 'packed', 'shipped']) expect((await advance(shippedOrder.json().id, to)).statusCode).toBe(200);
    const returnedOrder = await sendOrder('evt-rpt-2', 'RPT-EXT-2');
    expect(returnedOrder.statusCode).toBe(201);
    for (const to of ['picking', 'packed', 'shipped']) expect((await advance(returnedOrder.json().id, to)).statusCode).toBe(200);
    expect((await managerInject({ method: 'POST', url: `/api/v1/fulfillment/orders/${returnedOrder.json().id}/return?location_id=${location}`, payload: { note: 'Damaged' } })).statusCode).toBe(200);
    const cancelledOrder = await sendOrder('evt-rpt-3', 'RPT-EXT-3');
    expect(cancelledOrder.statusCode).toBe(201);
    expect((await advance(cancelledOrder.json().id, 'cancelled')).statusCode).toBe(200);
    const ecommerce = await managerInject({ method: 'GET', url: `/api/v1/reports/ecommerce-revenue?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(ecommerce.statusCode).toBe(200);
    expect(ecommerce.json().rows).toEqual([{ source: 'shopstore', currency_code: 'USD', order_count: 2,
      gross_revenue: '40.00', returned_count: 1, returned_revenue: '20.00', net_revenue: '20.00' }]);
    expect(ecommerce.json().by_currency).toEqual([{ currency_code: 'USD', order_count: 2,
      gross_revenue: '40.00', returned_count: 1, returned_revenue: '20.00', net_revenue: '20.00' }]);
    const ecommerceCsv = await managerInject({ method: 'GET', url: `/api/v1/reports/ecommerce-revenue.csv?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(ecommerceCsv.statusCode).toBe(200);
    expect(ecommerceCsv.headers['content-type']).toContain('text/csv');
    expect(ecommerceCsv.body).toContain('shopstore,USD,2,40.00,1,20.00,20.00');
    expect(ecommerceCsv.body).toContain('TOTAL,USD,2,40.00,1,20.00,20.00');
    expect((await counterInject({ method: 'GET', url: `/api/v1/reports/ecommerce-revenue?location_id=${location}` })).statusCode).toBe(403);
    expect((await techInject({ method: 'GET', url: `/api/v1/reports/ecommerce-revenue.pdf?location_id=${location}` })).statusCode).toBe(403);

    // RBAC for reports: manager reads; counter and tech are denied.
    expect((await managerInject({ method: 'GET', url: `/api/v1/reports/pnl?location_id=${location}` })).statusCode).toBe(200);
    expect((await counterInject({ method: 'GET', url: `/api/v1/reports/pnl?location_id=${location}` })).statusCode).toBe(403);
    expect((await techInject({ method: 'GET', url: `/api/v1/reports/tax-liability?location_id=${location}` })).statusCode).toBe(403);
    expect((await counterInject({ method: 'GET', url: `/api/v1/reports/inventory-valuation?location_id=${location}` })).statusCode).toBe(403);

    // White-label PDF exports for every report.
    const brandingRes = await inject({ method: 'PUT', url: '/api/v1/settings/branding', payload: { location_id: location, brand_name: 'Harbor Repair', invoice_footer: 'Thank you from Harbor Repair' } });
    expect(brandingRes.statusCode).toBe(200);
    const pnlPdfRes = await managerInject({ method: 'GET', url: `/api/v1/reports/pnl.pdf?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(pnlPdfRes.statusCode).toBe(200);
    expect(pnlPdfRes.headers['content-type']).toContain('application/pdf');
    expect(pnlPdfRes.headers['content-disposition']).toBe('attachment; filename="pnl-2000-01-01-2100-01-01.pdf"');
    expect(pnlPdfRes.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    const pnlPdfText = pnlPdfRes.rawPayload.toString('latin1');
    expect(pnlPdfText).toContain('PROFIT AND LOSS');
    expect(pnlPdfText).toContain('Harbor Repair');
    expect(pnlPdfText).toContain('Thank you from Harbor Repair');
    expect(pnlPdfText).not.toContain('ShopBear');
    expect(pnlPdfText).toContain('120.00');
    expect(pnlPdfText).toContain('45.00');
    expect(pnlPdfText).toContain('utilities');
    expect(pnlPdfText).toContain('Page 1 of 1');

    const cashFlowPdfRes = await managerInject({ method: 'GET', url: `/api/v1/reports/cash-flow.pdf?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(cashFlowPdfRes.statusCode).toBe(200);
    expect(cashFlowPdfRes.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(cashFlowPdfRes.headers['content-disposition']).toBe('attachment; filename="cash-flow-2000-01-01-2100-01-01.pdf"');
    const cashFlowPdfText = cashFlowPdfRes.rawPayload.toString('latin1');
    expect(cashFlowPdfText).toContain('CASH FLOW');
    expect(cashFlowPdfText).toContain('Net cash flow');
    expect(cashFlowPdfText).toContain('90.00');
    expect(cashFlowPdfText).toContain('POS sales');
    expect(cashFlowPdfText).toContain('Harbor Repair');

    const ecommercePdfRes = await managerInject({ method: 'GET', url: `/api/v1/reports/ecommerce-revenue.pdf?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(ecommercePdfRes.statusCode).toBe(200);
    expect(ecommercePdfRes.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(ecommercePdfRes.headers['content-disposition']).toBe('attachment; filename="ecommerce-revenue-2000-01-01-2100-01-01.pdf"');
    const ecommercePdfText = ecommercePdfRes.rawPayload.toString('latin1');
    expect(ecommercePdfText).toContain('E-COMMERCE REVENUE');
    expect(ecommercePdfText).toContain('shopstore');
    expect(ecommercePdfText).toContain('Totals by currency');
    expect(ecommercePdfText).toContain('Net revenue');
    expect(ecommercePdfText).toContain('20.00');
    expect(ecommercePdfText).toContain('Harbor Repair');

    const taxPdfRes = await managerInject({ method: 'GET', url: `/api/v1/reports/tax-liability.pdf?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(taxPdfRes.statusCode).toBe(200);
    expect(taxPdfRes.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(taxPdfRes.headers['content-disposition']).toBe('attachment; filename="tax-liability-2000-01-01-2100-01-01.pdf"');
    const taxPdfText = taxPdfRes.rawPayload.toString('latin1');
    expect(taxPdfText).toContain('TAX LIABILITY');
    expect(taxPdfText).toContain('Total tax collected');
    expect(taxPdfText).toContain('0.00');

    const valuationPdfRes = await managerInject({ method: 'GET', url: `/api/v1/reports/inventory-valuation.pdf?location_id=${location}` });
    expect(valuationPdfRes.statusCode).toBe(200);
    expect(valuationPdfRes.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    const valuationPdfText = valuationPdfRes.rawPayload.toString('latin1');
    expect(valuationPdfText).toContain('INVENTORY VALUATION');
    expect(valuationPdfText).toContain('RPT-BELT');
    expect(valuationPdfText).toContain('20.00');
    expect(valuationPdfText).toContain('Total value');

    const filingPdfRes = await managerInject({ method: 'GET', url: `/api/v1/reports/tax-filings.pdf?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(filingPdfRes.statusCode).toBe(200);
    expect(filingPdfRes.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(filingPdfRes.headers['content-disposition']).toBe('attachment; filename="tax-filing-2000-01-01-2100-01-01.pdf"');
    const filingPdfText = filingPdfRes.rawPayload.toString('latin1');
    expect(filingPdfText).toContain('SALES TAX FILING FORMS');
    expect(filingPdfText).toContain('No tax collected for this period');

    // PDF exports need reports.read, a valid filing range, and a known location.
    expect((await counterInject({ method: 'GET', url: `/api/v1/reports/pnl.pdf?location_id=${location}` })).statusCode).toBe(403);
    expect((await techInject({ method: 'GET', url: `/api/v1/reports/inventory-valuation.pdf?location_id=${location}` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'GET', url: `/api/v1/reports/tax-filings.pdf?location_id=${location}&from=2026-12-31&to=2026-12-01` })).statusCode).toBe(400);
    expect((await managerInject({ method: 'GET', url: '/api/v1/reports/pnl.pdf?location_id=00000000-0000-4000-8000-000000000000' })).statusCode).toBe(403);

    // The existing sale, refund, paid invoice, and expense also appear on the accrual basis.
    const accrualExisting = await managerInject({ method: 'GET', url: `/api/v1/reports/accrual-pnl?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(accrualExisting.statusCode).toBe(200);
    expect(accrualExisting.json()).toMatchObject({ revenue: '120.00', cogs: '45.00', expenses: '30.00', net: '45.00' });

    // Accrual P&L uses immutable dated snapshots. Historical rows are inserted only in this
    // isolated test database because the invoice API does not accept backdated timestamps.
    const secondLocation = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Other report location', code: 'RPT-OTHER', timezone: 'UTC' } });
    expect(secondLocation.statusCode).toBe(201);
    const secondLocationId: string = secondLocation.json().id;
    const orgId = (await sql<{ organization_id: string }>`SELECT organization_id FROM locations WHERE id=${location}`.execute(db)).rows[0]?.organization_id;
    if (!orgId) throw new Error('Missing organization');

    // Backdated movements are inserted only in this isolated test database: stock APIs cannot backdate.
    // Later receipts change the current cost, while later sales and status changes change current unit status.
    const historicBulk = (await sql<{ id: string }>`INSERT INTO products (organization_id, sku, name, product_type)
      VALUES (${orgId}, 'HIST-BULK', 'Historical bulk', 'part_bulk') RETURNING id`.execute(database)).rows[0];
    const historicSerial = (await sql<{ id: string }>`INSERT INTO products (organization_id, sku, name, product_type)
      VALUES (${orgId}, 'HIST-SERIAL', 'Historical serial', 'part_serialized') RETURNING id`.execute(database)).rows[0];
    if (!historicBulk || !historicSerial) throw new Error('Missing historical inventory products');
    await sql`INSERT INTO inventory_costs (organization_id, location_id, product_id, average_cost) VALUES
      (${orgId}, ${location}, ${historicBulk.id}, 3.005000),
      (${orgId}, ${secondLocationId}, ${historicBulk.id}, 10.000000)`.execute(database);
    await sql`INSERT INTO stock_levels (organization_id, location_id, product_id, quantity_on_hand) VALUES
      (${orgId}, ${location}, ${historicBulk.id}, 15),
      (${orgId}, ${secondLocationId}, ${historicBulk.id}, 2)`.execute(database);
    const reservedUnit = (await sql<{ id: string }>`INSERT INTO inventory_units
      (organization_id, location_id, product_id, serial_number, status, unit_cost, received_at)
      VALUES (${orgId}, ${location}, ${historicSerial.id}, 'HIST-RESERVED', 'reserved', 7.120000, '2005-01-10 00:00:00') RETURNING id`.execute(database)).rows[0];
    const soldUnit = (await sql<{ id: string }>`INSERT INTO inventory_units
      (organization_id, location_id, product_id, serial_number, status, unit_cost, received_at)
      VALUES (${orgId}, ${location}, ${historicSerial.id}, 'HIST-SOLD', 'sold', 8.240000, '2005-01-10 00:00:00') RETURNING id`.execute(database)).rows[0];
    if (!reservedUnit || !soldUnit) throw new Error('Missing historical serialized units');
    await sql`INSERT INTO stock_reservations
      (organization_id, location_id, product_id, inventory_unit_id, quantity, reference_type, reference_id, status)
      VALUES (${orgId}, ${location}, ${historicSerial.id}, ${reservedUnit.id}, 1, 'test', 'historical-reservation', 'active')`.execute(database);
    await sql`INSERT INTO inventory_movements
      (organization_id, location_id, product_id, inventory_unit_id, movement_type, quantity_delta, unit_cost, source_unit_cost, created_at) VALUES
      (${orgId}, ${location}, ${historicBulk.id}, NULL, 'receipt', 10, 2.005000, 2.005000, '2005-01-10 00:00:00'),
      (${orgId}, ${location}, ${historicSerial.id}, ${reservedUnit.id}, 'receipt', 1, 7.120000, 7.120000, '2005-01-10 00:00:00'),
      (${orgId}, ${location}, ${historicSerial.id}, ${soldUnit.id}, 'receipt', 1, 7.680000, 8.240000, '2005-01-10 00:00:00'),
      (${orgId}, ${secondLocationId}, ${historicBulk.id}, NULL, 'receipt', 2, 10.000000, 10.000000, '2005-01-10 12:00:00'),
      (${orgId}, ${location}, ${historicSerial.id}, ${reservedUnit.id}, 'pos_sale', -1, 7.680000, NULL, '2005-01-11 23:59:59'),
      (${orgId}, ${location}, ${historicSerial.id}, ${soldUnit.id}, 'online_sale', -1, 7.680000, NULL, '2005-01-12 00:00:00'),
      (${orgId}, ${location}, ${historicBulk.id}, NULL, 'receipt', 10, 3.005000, 4.005000, '2005-01-12 23:59:59'),
      (${orgId}, ${location}, ${historicBulk.id}, NULL, 'adjustment', -5, 3.005000, NULL, '2005-01-13 00:00:00'),
      (${orgId}, ${location}, ${historicSerial.id}, ${reservedUnit.id}, 'pos_return', 1, 7.120000, 7.120000, '2005-01-13 00:00:00'),
      (${orgId}, ${location}, ${historicSerial.id}, ${reservedUnit.id}, 'unit_status', -1, 7.120000, NULL, '2005-01-14 12:00:00'),
      (${orgId}, ${location}, ${historicSerial.id}, ${reservedUnit.id}, 'unit_status', 1, 7.120000, 7.120000, '2005-01-15 12:00:00')`.execute(database);
    const historyUrl = (asOf: string, suffix = '', home = location) =>
      `/api/v1/reports/inventory-valuation${suffix}?location_id=${home}&as_of=${asOf}`;
    const beforeStock = await managerInject({ method: 'GET', url: historyUrl('2005-01-09') });
    expect(beforeStock.statusCode).toBe(200);
    expect(beforeStock.json()).toMatchObject({ as_of: '2005-01-09', rows: [], total_value: '0.00' });
    const firstStock = await managerInject({ method: 'GET', url: historyUrl('2005-01-10') });
    expect(firstStock.statusCode).toBe(200);
    expect(firstStock.json()).toMatchObject({ location_id: location, as_of: '2005-01-10', total_value: '35.41' });
    expect(firstStock.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ sku: 'HIST-BULK', bulk_quantity: '10.000', average_cost: '2.005000', value: '20.05', cost_uncertain: false }),
      expect.objectContaining({ sku: 'HIST-SERIAL', serialized_units: 2, value: '15.36', cost_uncertain: false }),
    ]));
    const firstSale = await managerInject({ method: 'GET', url: historyUrl('2005-01-11') });
    expect(firstSale.statusCode).toBe(200);
    expect(firstSale.json()).toMatchObject({ total_value: '28.29' });
    expect(firstSale.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ sku: 'HIST-SERIAL', serialized_units: 1, value: '8.24' }),
    ]));
    const afterReceipt = await managerInject({ method: 'GET', url: historyUrl('2005-01-12') });
    expect(afterReceipt.statusCode).toBe(200);
    expect(afterReceipt.json()).toMatchObject({ total_value: '60.10' });
    expect(afterReceipt.json().rows).toEqual([
      expect.objectContaining({ sku: 'HIST-BULK', bulk_quantity: '20.000', average_cost: '3.005000', value: '60.10' }),
    ]);
    const afterReturn = await managerInject({ method: 'GET', url: historyUrl('2005-01-13') });
    expect(afterReturn.statusCode).toBe(200);
    expect(afterReturn.json()).toMatchObject({ total_value: '52.20' });
    expect(afterReturn.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ sku: 'HIST-BULK', bulk_quantity: '15.000', average_cost: '3.005000', value: '45.08' }),
      expect.objectContaining({ sku: 'HIST-SERIAL', serialized_units: 1, value: '7.12' }),
    ]));
    const afterStatusOut = await managerInject({ method: 'GET', url: historyUrl('2005-01-14') });
    expect(afterStatusOut.statusCode).toBe(200);
    expect(afterStatusOut.json()).toMatchObject({ total_value: '45.08' });
    expect(afterStatusOut.json().rows).toHaveLength(1);
    const afterStatusIn = await managerInject({ method: 'GET', url: historyUrl('2005-01-15') });
    expect(afterStatusIn.statusCode).toBe(200);
    expect(afterStatusIn.json()).toMatchObject({ total_value: '52.20' });
    expect(afterStatusIn.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ sku: 'HIST-SERIAL', serialized_units: 1, value: '7.12' }),
    ]));
    const otherValuation = await inject({ method: 'GET', url: historyUrl('2005-01-10', '', secondLocationId) });
    expect(otherValuation.statusCode).toBe(200);
    expect(otherValuation.json()).toMatchObject({ total_value: '20.00' });
    expect(otherValuation.json().rows).toHaveLength(1);
    // This installation permits one organization; use a mismatched principal to check isolation.
    const valuationAdmin = (await sql<{ id: string }>`SELECT id FROM users WHERE email='report-admin@example.test'`.execute(database)).rows[0];
    if (!valuationAdmin) throw new Error('Missing report admin');
    await expect(inventoryValuation(database, { kind: 'session', id: valuationAdmin.id, userId: valuationAdmin.id,
      orgId: '00000000-0000-4000-8000-000000000001', locationId: location, authMethod: 'password', scopes: [] },
    { location_id: location, as_of: '2005-01-10' })).rejects.toMatchObject({ status: 404 });
    for (const suffix of ['', '.pdf']) {
      expect((await managerInject({ method: 'GET', url: historyUrl('2005-01-10', suffix, secondLocationId) })).statusCode).toBe(403);
      expect((await counterInject({ method: 'GET', url: historyUrl('2005-01-10', suffix) })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: historyUrl('2005-01-10', suffix) })).statusCode).toBe(403);
      expect((await server.inject({ method: 'GET', url: historyUrl('2005-01-10', suffix) })).statusCode).toBe(401);
      expect((await managerInject({ method: 'GET', url: historyUrl('2005-02-30', suffix) })).statusCode).toBe(400);
    }
    const historicPdf = await managerInject({ method: 'GET', url: historyUrl('2005-01-10', '.pdf') });
    expect(historicPdf.statusCode).toBe(200);
    expect(historicPdf.headers['content-type']).toContain('application/pdf');
    expect(historicPdf.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(historicPdf.rawPayload.toString('latin1')).toContain('Harbor Repair');
    expect(historicPdf.rawPayload.toString('latin1')).toContain('HIST-BULK');
    expect(historicPdf.rawPayload.toString('latin1')).toContain('35.41');

    // Simulate transactions whose start times and stock-lock order cross the cutoff.
    // The sequence comes from insert order; only this isolated test database is backdated.
    const uncertainProduct = (await sql<{ id: string }>`INSERT INTO products (organization_id, sku, name, product_type)
      VALUES (${orgId}, 'UNCERTAIN', 'Uncertain cost', 'part_bulk') RETURNING id`.execute(database)).rows[0];
    const otherLocationProduct = (await sql<{ id: string }>`INSERT INTO products (organization_id, sku, name, product_type)
      VALUES (${orgId}, 'OTHER-ONLY', 'Other location control', 'part_bulk') RETURNING id`.execute(database)).rows[0];
    const orderedProduct = (await sql<{ id: string }>`INSERT INTO products (organization_id, sku, name, product_type)
      VALUES (${orgId}, 'ORDERED', 'Ordered cost', 'part_bulk') RETURNING id`.execute(database)).rows[0];
    if (!uncertainProduct || !otherLocationProduct || !orderedProduct) throw new Error('Missing valuation order fixtures');
    await sql`INSERT INTO inventory_movements
      (organization_id, location_id, product_id, movement_type, quantity_delta, unit_cost, source_unit_cost, created_at) VALUES
      (${orgId}, ${location}, ${uncertainProduct.id}, 'receipt', 1, 10, 10, '2006-03-11 00:00:00'),
      (${orgId}, ${secondLocationId}, ${otherLocationProduct.id}, 'receipt', 1, 10, 10, '2006-03-11 00:00:00'),
      (${orgId}, ${location}, ${uncertainProduct.id}, 'receipt', 1, 15, 20, '2006-03-10 23:59:59'),
      (${orgId}, ${location}, ${otherLocationProduct.id}, 'receipt', 1, 20, 20, '2006-03-10 23:59:59'),
      (${orgId}, ${secondLocationId}, ${uncertainProduct.id}, 'receipt', 1, 20, 20, '2006-03-10 23:59:59'),
      (${orgId}, ${secondLocationId}, ${uncertainProduct.id}, 'receipt', 1, 15, 10, '2006-03-11 00:00:00'),
      (${orgId}, ${location}, ${orderedProduct.id}, 'receipt', 1, 20, 20, '2006-03-10 23:59:59'),
      (${orgId}, ${location}, ${orderedProduct.id}, 'receipt', 1, 15, 10, '2006-03-11 00:00:00')`.execute(database);
    const uncertainValuation = await managerInject({ method: 'GET', url: historyUrl('2006-03-10') });
    expect(uncertainValuation.statusCode).toBe(200);
    expect(uncertainValuation.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ sku: 'UNCERTAIN', bulk_quantity: '1.000', average_cost: '15.000000', cost_uncertain: true }),
      expect.objectContaining({ sku: 'OTHER-ONLY', cost_uncertain: false }),
      expect.objectContaining({ sku: 'ORDERED', cost_uncertain: false }),
    ]));
    const otherLocationOrder = await inject({ method: 'GET', url: historyUrl('2006-03-10', '', secondLocationId) });
    expect(otherLocationOrder.statusCode).toBe(200);
    expect(otherLocationOrder.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ sku: 'UNCERTAIN', cost_uncertain: false }),
    ]));
    const bothDays = await managerInject({ method: 'GET', url: historyUrl('2006-03-11') });
    expect(bothDays.statusCode).toBe(200);
    expect(bothDays.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ sku: 'UNCERTAIN', bulk_quantity: '2.000', cost_uncertain: false }),
    ]));
    const uncertainPdf = await managerInject({ method: 'GET', url: historyUrl('2006-03-10', '.pdf') });
    expect(uncertainPdf.statusCode).toBe(200);
    expect(uncertainPdf.rawPayload.toString('latin1')).toContain('Products with uncertain bulk costs');
    expect(uncertainPdf.rawPayload.toString('latin1')).toContain('SKU UNCERTAIN: bulk cost may include');

    const addInvoice = async (home: string, number: number, subtotal: string, tax: string, cost: string) => {
      const row = (await sql<{ id: string }>`INSERT INTO invoices
        (organization_id, location_id, number, customer_name, customer_tax_exempt, location_name, subtotal, tax_total, total, created_at)
        VALUES (${orgId}, ${home}, ${number}, 'Accrual customer', false, 'Accrual location', ${subtotal}::numeric, ${tax}::numeric,
          ${subtotal}::numeric + ${tax}::numeric, '2001-06-01 12:00:00+00') RETURNING id`.execute(database)).rows[0];
      if (!row) throw new Error('Missing accrual invoice');
      await sql`INSERT INTO invoice_lines
        (organization_id, location_id, invoice_id, line_no, product_type, description, quantity, unit_price, unit_cost, line_subtotal, taxable, tax_amount)
        VALUES (${orgId}, ${home}, ${row.id}, 1, 'part_bulk', 'Accrual part', 2, ${subtotal}::numeric / 2, ${cost}::numeric / 2, ${subtotal}::numeric, true, ${tax}::numeric)`.execute(database);
      return row.id;
    };
    const laterVoidId = await addInvoice(location, 9001, '100.00', '10.00', '40.00');
    await addInvoice(location, 9002, '80.00', '8.00', '24.00'); // unpaid
    const partialId = await addInvoice(location, 9003, '60.00', '6.00', '10.00');
    const samePeriodVoidId = await addInvoice(location, 9004, '30.00', '3.00', '5.00');
    await addInvoice(secondLocationId, 9001, '500.00', '50.00', '200.00');
    await sql`INSERT INTO invoice_voids (organization_id, location_id, invoice_id, reason, created_at) VALUES
      (${orgId}, ${location}, ${samePeriodVoidId}, 'Same period', '2001-07-01 12:00:00+00'),
      (${orgId}, ${location}, ${laterVoidId}, 'Later period', '2002-07-01 12:00:00+00')`.execute(db);
    const accrualUrl = (from: string, to: string, suffix = '') => `/api/v1/reports/accrual-pnl${suffix}?location_id=${location}&from=${from}&to=${to}`;
    const issuePeriod = await managerInject({ method: 'GET', url: accrualUrl('2001-01-01', '2001-12-31') });
    expect(issuePeriod.statusCode).toBe(200);
    expect(issuePeriod.json()).toMatchObject({ revenue: '240.00', cogs: '74.00', expenses: '0.00', net: '166.00',
      detail: { invoice_issued_revenue: '270.00', invoice_voided_revenue: '30.00', invoice_issued_cost: '79.00', invoice_voided_cost: '5.00' } });
    // A partial payment in the issue period must not change recognized revenue or cost.
    await sql`INSERT INTO invoice_payments (organization_id, location_id, invoice_id, amount, method, created_at)
      VALUES (${orgId}, ${location}, ${partialId}, 20.00, 'cash', '2001-08-01 12:00:00+00')`.execute(db);
    const afterPartial = await managerInject({ method: 'GET', url: accrualUrl('2001-01-01', '2001-12-31') });
    expect(afterPartial.statusCode).toBe(200);
    expect(afterPartial.json()).toMatchObject({ revenue: '240.00', cogs: '74.00', expenses: '0.00', net: '166.00',
      detail: { invoice_issued_revenue: '270.00', invoice_voided_revenue: '30.00', invoice_issued_cost: '79.00', invoice_voided_cost: '5.00' } });
    const voidPeriod = await managerInject({ method: 'GET', url: accrualUrl('2002-01-01', '2002-12-31') });
    expect(voidPeriod.statusCode).toBe(200);
    expect(voidPeriod.json()).toMatchObject({ revenue: '-100.00', cogs: '-40.00', expenses: '0.00', net: '-60.00',
      detail: { invoice_issued_revenue: '0.00', invoice_voided_revenue: '100.00', invoice_issued_cost: '0.00', invoice_voided_cost: '40.00' } });
    const bothPeriods = await managerInject({ method: 'GET', url: accrualUrl('2001-01-01', '2002-12-31') });
    expect(bothPeriods.statusCode).toBe(200);
    expect(bothPeriods.json()).toMatchObject({ revenue: '140.00', cogs: '34.00', expenses: '0.00', net: '106.00',
      detail: { invoice_issued_revenue: '270.00', invoice_voided_revenue: '130.00', invoice_issued_cost: '79.00', invoice_voided_cost: '45.00' } });
    const otherAccrual = await inject({ method: 'GET', url: `/api/v1/reports/accrual-pnl?location_id=${secondLocationId}&from=2001-01-01&to=2002-12-31` });
    expect(otherAccrual.statusCode).toBe(200);
    expect(otherAccrual.json()).toMatchObject({ revenue: '500.00', cogs: '200.00', expenses: '0.00', net: '300.00' });
    for (const suffix of ['', '.csv', '.pdf']) {
      expect((await managerInject({ method: 'GET', url: `/api/v1/reports/accrual-pnl${suffix}?location_id=${secondLocationId}` })).statusCode).toBe(403);
      expect((await counterInject({ method: 'GET', url: `/api/v1/reports/accrual-pnl${suffix}?location_id=${location}` })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: `/api/v1/reports/accrual-pnl${suffix}?location_id=${location}` })).statusCode).toBe(403);
      expect((await server.inject({ method: 'GET', url: `/api/v1/reports/accrual-pnl${suffix}?location_id=${location}` })).statusCode).toBe(401);
    }
    const accrualCsv = await managerInject({ method: 'GET', url: accrualUrl('2001-01-01', '2002-12-31', '.csv') });
    expect(accrualCsv.statusCode).toBe(200);
    expect(accrualCsv.headers['content-type']).toContain('text/csv');
    expect(accrualCsv.body).toContain('summary,revenue,140.00');
    expect(accrualCsv.body).toContain('detail,invoice_voided_cost,45.00');
    const accrualPdf = await managerInject({ method: 'GET', url: accrualUrl('2001-01-01', '2002-12-31', '.pdf') });
    expect(accrualPdf.statusCode).toBe(200);
    expect(accrualPdf.headers['content-type']).toContain('application/pdf');
    expect(accrualPdf.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(accrualPdf.rawPayload.toString('latin1')).toContain('Harbor Repair');
    expect(accrualPdf.rawPayload.toString('latin1')).toContain('140.00');

    // Store credit activity uses dated transaction rows, not today's mutable balance.
    // Insert historical fixtures in the isolated test database because POS APIs do not backdate transactions.
    const makeCredit = async (home: string, code: string, amount: string, issueDate: string, issueSession: string, issueSale: string) => {
      const issueRefund = (await sql<{ id: string }>`INSERT INTO pos_refunds
        (organization_id, location_id, session_id, sale_id, total, tax_amount)
        VALUES (${orgId}, ${home}, ${issueSession}, ${issueSale}, ${amount}::numeric, ${amount}::numeric / 11)
        RETURNING id`.execute(database)).rows[0];
      if (!issueRefund) throw new Error('Missing store credit refund');
      const credit = (await sql<{ id: string }>`INSERT INTO store_credits
        (organization_id, location_id, code, original_amount, balance)
        VALUES (${orgId}, ${home}, ${code}, ${amount}::numeric, 0) RETURNING id`.execute(database)).rows[0];
      if (!credit) throw new Error('Missing store credit');
      await sql`INSERT INTO store_credit_transactions (organization_id, location_id, credit_id, kind, amount, refund_id, created_at)
        VALUES (${orgId}, ${home}, ${credit.id}, 'issue', ${amount}::numeric, ${issueRefund.id}, ${issueDate}::timestamptz)`.execute(database);
      return credit.id;
    };
    // 110.00 is a tax-inclusive refund: 100.00 plus 10.00 tax.
    const firstCredit = await makeCredit(location, 'SC-REPORT1', '110.00', '2003-01-09 12:00:00+00', sessionId, sold.json().id);
    const secondCredit = await makeCredit(location, 'SC-REPORT2', '55.00', '2003-01-10 12:00:00+00', sessionId, sold.json().id);
    await sql`INSERT INTO store_credit_transactions (organization_id, location_id, credit_id, kind, amount, sale_id, created_at) VALUES
      (${orgId}, ${location}, ${firstCredit}, 'redeem', 40.00, ${sold.json().id}, '2003-01-10 12:00:00+00'),
      (${orgId}, ${location}, ${firstCredit}, 'redeem', 70.00, ${sold.json().id}, '2003-01-20 12:00:00+00'),
      (${orgId}, ${location}, ${secondCredit}, 'redeem', 55.00, ${sold.json().id}, '2003-01-21 12:00:00+00')`.execute(db);

    // A separate location has activity in the same dates and must not affect the first location.
    const otherRegister = await inject({ method: 'POST', url: '/api/v1/pos/registers', payload: { location_id: secondLocationId, code: 'RPT2', name: 'Other report register' } });
    expect(otherRegister.statusCode).toBe(201);
    const otherSession = await inject({ method: 'POST', url: '/api/v1/pos/sessions', payload: { location_id: secondLocationId, register_id: otherRegister.json().id, opening_cash: '0.00' } });
    expect(otherSession.statusCode).toBe(201);
    const otherSale = (await sql<{ id: string }>`INSERT INTO pos_sales
      (organization_id, location_id, session_id, subtotal, tax_amount, total)
      VALUES (${orgId}, ${secondLocationId}, ${otherSession.json().id}, 200.00, 20.00, 220.00) RETURNING id`.execute(db)).rows[0];
    if (!otherSale) throw new Error('Missing other location sale');
    await makeCredit(secondLocationId, 'SC-OTHER', '220.00', '2003-01-10 12:00:00+00', otherSession.json().id, otherSale.id);

    const creditUrl = (from: string, to: string, suffix = '', home = location) =>
      `/api/v1/reports/store-credit${suffix}?location_id=${home}&from=${from}&to=${to}`;
    const emptyCredit = await managerInject({ method: 'GET', url: creditUrl('2003-01-01', '2003-01-08') });
    expect(emptyCredit.statusCode).toBe(200);
    expect(emptyCredit.json()).toMatchObject({ opening_balance: '0.00', issued: '0.00', redeemed: '0.00', closing_balance: '0.00', issued_count: 0, redeemed_count: 0 });
    const creditPeriod = await managerInject({ method: 'GET', url: creditUrl('2003-01-10', '2003-01-20') });
    expect(creditPeriod.statusCode).toBe(200);
    expect(creditPeriod.json()).toMatchObject({ opening_balance: '110.00', issued: '55.00', redeemed: '110.00', closing_balance: '55.00', issued_count: 1, redeemed_count: 2 });
    expect(creditPeriod.json().notes).toEqual(expect.arrayContaining([expect.any(String)]));
    const taxInclusiveDay = await managerInject({ method: 'GET', url: creditUrl('2003-01-09', '2003-01-09') });
    expect(taxInclusiveDay.statusCode).toBe(200);
    expect(taxInclusiveDay.json()).toMatchObject({ opening_balance: '0.00', issued: '110.00', redeemed: '0.00', closing_balance: '110.00', issued_count: 1, redeemed_count: 0 });
    const unboundedStart = await managerInject({ method: 'GET', url: `/api/v1/reports/store-credit?location_id=${location}&to=2003-01-20` });
    expect(unboundedStart.statusCode).toBe(200);
    expect(unboundedStart.json()).toMatchObject({ opening_balance: '0.00', issued: '165.00', redeemed: '110.00', closing_balance: '55.00', issued_count: 2, redeemed_count: 2 });
    const noActivity = await managerInject({ method: 'GET', url: creditUrl('2003-01-11', '2003-01-19') });
    expect(noActivity.statusCode).toBe(200);
    expect(noActivity.json()).toMatchObject({ opening_balance: '125.00', issued: '0.00', redeemed: '0.00', closing_balance: '125.00', issued_count: 0, redeemed_count: 0 });
    const finalDay = await managerInject({ method: 'GET', url: creditUrl('2003-01-21', '2003-01-21') });
    expect(finalDay.statusCode).toBe(200);
    expect(finalDay.json()).toMatchObject({ opening_balance: '55.00', issued: '0.00', redeemed: '55.00', closing_balance: '0.00', issued_count: 0, redeemed_count: 1 });
    const otherCredit = await inject({ method: 'GET', url: creditUrl('2003-01-10', '2003-01-20', '', secondLocationId) });
    expect(otherCredit.statusCode).toBe(200);
    expect(otherCredit.json()).toMatchObject({ opening_balance: '0.00', issued: '220.00', redeemed: '0.00', closing_balance: '220.00', issued_count: 1, redeemed_count: 0 });
    // This installation permits only one organization; use a mismatched principal to check organization isolation.
    const adminId = (await sql<{ id: string }>`SELECT id FROM users WHERE email='report-admin@example.test'`.execute(db)).rows[0]?.id;
    if (!adminId) throw new Error('Missing report admin');
    await expect(storeCreditReport(db, { kind: 'session', id: adminId, userId: adminId,
      orgId: '00000000-0000-4000-8000-000000000001', locationId: location, authMethod: 'password', scopes: [] },
    { location_id: location, from: '2003-01-10', to: '2003-01-20' })).rejects.toMatchObject({ status: 404 });
    for (const suffix of ['', '.csv', '.pdf']) {
      expect((await managerInject({ method: 'GET', url: creditUrl('2003-01-20', '2003-01-10', suffix) })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: creditUrl('2003-01-10', '2003-01-20', suffix, secondLocationId) })).statusCode).toBe(403);
      expect((await counterInject({ method: 'GET', url: creditUrl('2003-01-10', '2003-01-20', suffix) })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: creditUrl('2003-01-10', '2003-01-20', suffix) })).statusCode).toBe(403);
      expect((await server.inject({ method: 'GET', url: creditUrl('2003-01-10', '2003-01-20', suffix) })).statusCode).toBe(401);
    }
    const creditCsv = await managerInject({ method: 'GET', url: creditUrl('2003-01-10', '2003-01-20', '.csv') });
    expect(creditCsv.statusCode).toBe(200);
    expect(creditCsv.headers['content-type']).toContain('text/csv');
    expect(creditCsv.body).toContain('summary,opening_balance,110.00,');
    expect(creditCsv.body).toContain('summary,issued,55.00,1');
    expect(creditCsv.body).toContain('summary,redeemed,110.00,2');
    expect(creditCsv.body).toContain('summary,closing_balance,55.00,');
    const creditPdf = await managerInject({ method: 'GET', url: creditUrl('2003-01-10', '2003-01-20', '.pdf') });
    expect(creditPdf.statusCode).toBe(200);
    expect(creditPdf.headers['content-type']).toContain('application/pdf');
    expect(creditPdf.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(creditPdf.rawPayload.toString('latin1')).toContain('Harbor Repair');
    expect(creditPdf.rawPayload.toString('latin1')).toContain('110.00');
    expect(creditPdf.rawPayload.toString('latin1')).toContain('55.00');

    // Customer deposit activity comes from immutable ledger rows, not current balances.
    // Backdated rows are inserted only in this isolated database because the API cannot backdate them.
    const depositInvoice = await addInvoice(location, 9010, '100.00', '10.00', '40.00');
    const openingDeposit = (await sql<{ id: string }>`INSERT INTO invoice_deposits
      (organization_id, location_id, customer_id, amount, method, created_at)
      VALUES (${orgId}, ${location}, ${customer.json().id}, 100.00, 'cash', timestamp '2004-01-09 12:00:00') RETURNING id`.execute(db)).rows[0];
    const walkInDeposit = (await sql<{ id: string }>`INSERT INTO invoice_deposits
      (organization_id, location_id, customer_id, amount, method, created_at)
      VALUES (${orgId}, ${location}, NULL, 50.00, 'card', timestamp '2004-01-10 00:00:00') RETURNING id`.execute(db)).rows[0];
    if (!openingDeposit || !walkInDeposit) throw new Error('Missing deposit fixtures');
    const openingApplication = (await sql<{ id: string }>`INSERT INTO invoice_deposit_applications
      (organization_id, location_id, deposit_id, invoice_id, amount, created_at)
      VALUES (${orgId}, ${location}, ${openingDeposit.id}, ${depositInvoice}, 30.00, timestamp '2004-01-09 13:00:00') RETURNING id`.execute(db)).rows[0];
    if (!openingApplication) throw new Error('Missing deposit application');
    await sql`INSERT INTO invoice_deposit_applications (organization_id, location_id, deposit_id, invoice_id, amount, created_at) VALUES
      (${orgId}, ${location}, ${openingDeposit.id}, ${depositInvoice}, 20.00, timestamp '2004-01-10 00:00:00'),
      (${orgId}, ${location}, ${walkInDeposit.id}, ${depositInvoice}, 10.00, timestamp '2004-01-20 23:59:59')`.execute(db);
    await sql`INSERT INTO invoice_voids (organization_id, location_id, invoice_id, reason, created_at)
      VALUES (${orgId}, ${location}, ${depositInvoice}, 'Voided fixture', timestamp '2004-01-11 12:00:00')`.execute(db);
    await sql`INSERT INTO invoice_deposit_unapplications
      (organization_id, location_id, application_id, deposit_id, invoice_id, amount, reason, created_at)
      VALUES (${orgId}, ${location}, ${openingApplication.id}, ${openingDeposit.id}, ${depositInvoice}, 15.00, 'Partial unapplication', timestamp '2004-01-20 12:00:00')`.execute(db);
    await sql`INSERT INTO invoice_deposit_refunds (organization_id, location_id, deposit_id, amount, method, created_at) VALUES
      (${orgId}, ${location}, ${openingDeposit.id}, 5.00, 'cash', timestamp '2004-01-20 12:00:00'),
      (${orgId}, ${location}, ${walkInDeposit.id}, 3.00, 'card', timestamp '2004-01-20 23:59:59')`.execute(db);
    await sql`INSERT INTO invoice_deposits (organization_id, location_id, amount, method, created_at) VALUES
      (${orgId}, ${location}, 500.00, 'cash', timestamp '2004-01-21 00:00:00'),
      (${orgId}, ${secondLocationId}, 220.00, 'cash', timestamp '2004-01-10 12:00:00')`.execute(db);

    const depositUrl = (from: string, to: string, suffix = '', home = location) =>
      `/api/v1/reports/customer-deposits${suffix}?location_id=${home}&from=${from}&to=${to}`;
    const depositPeriod = await managerInject({ method: 'GET', url: depositUrl('2004-01-10', '2004-01-20') });
    expect(depositPeriod.statusCode).toBe(200);
    expect(depositPeriod.json()).toMatchObject({ location_id: location, from: '2004-01-10', to: '2004-01-20',
      opening_balance: '70.00', received: '50.00', applied: '30.00', unapplied: '15.00', refunded: '8.00', closing_balance: '97.00',
      received_count: 1, applied_count: 2, unapplied_count: 1, refunded_count: 2 });
    expect(depositPeriod.json().notes).toEqual(expect.arrayContaining([expect.any(String)]));
    // A void alone does not return applied money. A later partial unapplication does.
    const depositVoidDay = await managerInject({ method: 'GET', url: depositUrl('2004-01-11', '2004-01-11') });
    expect(depositVoidDay.statusCode).toBe(200);
    expect(depositVoidDay.json()).toMatchObject({ opening_balance: '100.00', received: '0.00', applied: '0.00',
      unapplied: '0.00', refunded: '0.00', closing_balance: '100.00',
      received_count: 0, applied_count: 0, unapplied_count: 0, refunded_count: 0 });
    const depositLastDay = await managerInject({ method: 'GET', url: depositUrl('2004-01-20', '2004-01-20') });
    expect(depositLastDay.statusCode).toBe(200);
    expect(depositLastDay.json()).toMatchObject({ opening_balance: '100.00', received: '0.00', applied: '10.00',
      unapplied: '15.00', refunded: '8.00', closing_balance: '97.00',
      received_count: 0, applied_count: 1, unapplied_count: 1, refunded_count: 2 });
    const depositsBefore = await managerInject({ method: 'GET', url: depositUrl('2004-01-01', '2004-01-08') });
    expect(depositsBefore.statusCode).toBe(200);
    expect(depositsBefore.json()).toMatchObject({ opening_balance: '0.00', received: '0.00', applied: '0.00',
      unapplied: '0.00', refunded: '0.00', closing_balance: '0.00',
      received_count: 0, applied_count: 0, unapplied_count: 0, refunded_count: 0 });
    const depositsUnbounded = await managerInject({ method: 'GET', url: `/api/v1/reports/customer-deposits?location_id=${location}&to=2004-01-20` });
    expect(depositsUnbounded.statusCode).toBe(200);
    expect(depositsUnbounded.json()).toMatchObject({ from: null, opening_balance: '0.00', received: '150.00', applied: '60.00',
      unapplied: '15.00', refunded: '8.00', closing_balance: '97.00',
      received_count: 2, applied_count: 3, unapplied_count: 1, refunded_count: 2 });
    const otherDeposits = await inject({ method: 'GET', url: depositUrl('2004-01-10', '2004-01-20', '', secondLocationId) });
    expect(otherDeposits.statusCode).toBe(200);
    expect(otherDeposits.json()).toMatchObject({ opening_balance: '0.00', received: '220.00', applied: '0.00',
      unapplied: '0.00', refunded: '0.00', closing_balance: '220.00', received_count: 1 });
    for (const suffix of ['', '.csv', '.pdf']) {
      expect((await managerInject({ method: 'GET', url: depositUrl('2004-01-20', '2004-01-10', suffix) })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: depositUrl('2004-02-30', '2004-03-01', suffix) })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: depositUrl('2004-01-10', '2004-01-20', suffix, secondLocationId) })).statusCode).toBe(403);
      expect((await counterInject({ method: 'GET', url: depositUrl('2004-01-10', '2004-01-20', suffix) })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: depositUrl('2004-01-10', '2004-01-20', suffix) })).statusCode).toBe(403);
      expect((await server.inject({ method: 'GET', url: depositUrl('2004-01-10', '2004-01-20', suffix) })).statusCode).toBe(401);
    }
    const depositCsv = await managerInject({ method: 'GET', url: depositUrl('2004-01-10', '2004-01-20', '.csv') });
    expect(depositCsv.statusCode).toBe(200);
    expect(depositCsv.headers['content-type']).toContain('text/csv');
    expect(depositCsv.body).toContain('70.00');
    expect(depositCsv.body).toContain('50.00');
    expect(depositCsv.body).toContain('30.00');
    expect(depositCsv.body).toContain('15.00');
    expect(depositCsv.body).toContain('8.00');
    expect(depositCsv.body).toContain('97.00');
    const depositPdf = await managerInject({ method: 'GET', url: depositUrl('2004-01-10', '2004-01-20', '.pdf') });
    expect(depositPdf.statusCode).toBe(200);
    expect(depositPdf.headers['content-type']).toContain('application/pdf');
    expect(depositPdf.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(depositPdf.rawPayload.toString('latin1')).toContain('Harbor Repair');
    expect(depositPdf.rawPayload.toString('latin1')).toContain('70.00');
    expect(depositPdf.rawPayload.toString('latin1')).toContain('97.00');

    // Liability balances are as of one date and use recorded deposit and store credit transactions.
    const liabilityUrl = (asOf: string, suffix = '', home = location) =>
      `/api/v1/reports/liability-balances${suffix}?location_id=${home}&as_of=${asOf}`;
    const liabilityAfter = await managerInject({ method: 'GET', url: liabilityUrl('2004-01-20') });
    expect(liabilityAfter.statusCode).toBe(200);
    expect(liabilityAfter.json()).toMatchObject({ location_id: location, as_of: '2004-01-20',
      store_credit_balance: '0.00', deposit_balance: '97.00', total_balance: '97.00' });
    // 2004-01-09 includes the opening deposit (100.00) less its 30.00 application; the walk-in deposit starts on 2004-01-10.
    const liabilityBefore = await managerInject({ method: 'GET', url: liabilityUrl('2004-01-09') });
    expect(liabilityBefore.statusCode).toBe(200);
    expect(liabilityBefore.json()).toMatchObject({ as_of: '2004-01-09', deposit_balance: '70.00', total_balance: '70.00' });
    const liabilityOtherLocation = await inject({ method: 'GET', url: liabilityUrl('2004-01-20', '', secondLocationId) });
    expect(liabilityOtherLocation.statusCode).toBe(200);
    // The second location has 220.00 of store credit from the earlier store credit fixture, so its total is 440.00.
    expect(liabilityOtherLocation.json()).toMatchObject({ store_credit_balance: '220.00', deposit_balance: '220.00', total_balance: '440.00' });
    for (const suffix of ['', '.csv', '.pdf']) {
      expect((await managerInject({ method: 'GET', url: liabilityUrl('2004-02-30', suffix) })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: liabilityUrl('2004-01-20', suffix, secondLocationId) })).statusCode).toBe(403);
      expect((await counterInject({ method: 'GET', url: liabilityUrl('2004-01-20', suffix) })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: liabilityUrl('2004-01-20', suffix) })).statusCode).toBe(403);
      expect((await server.inject({ method: 'GET', url: liabilityUrl('2004-01-20', suffix) })).statusCode).toBe(401);
    }
    const liabilityCsv = await managerInject({ method: 'GET', url: liabilityUrl('2004-01-20', '.csv') });
    expect(liabilityCsv.statusCode).toBe(200);
    expect(liabilityCsv.headers['content-type']).toContain('text/csv');
    expect(liabilityCsv.body).toContain('deposit_balance,97.00');
    const liabilityPdf = await managerInject({ method: 'GET', url: liabilityUrl('2004-01-20', '.pdf') });
    expect(liabilityPdf.statusCode).toBe(200);
    expect(liabilityPdf.headers['content-type']).toContain('application/pdf');
    expect(liabilityPdf.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(liabilityPdf.rawPayload.toString('latin1')).toContain('97.00');

    // Invoice receivables are reconstructed from dated records, not current balances.
    // These backdated fixtures exist only in the isolated test database.
    const makeReceivable = async (home: string, number: number, subtotal: string, tax: string, name: string, date: string) => {
      const row = (await sql<{ id: string }>`INSERT INTO invoices
        (organization_id, location_id, number, customer_name, customer_tax_exempt, location_name, subtotal, tax_total, total, created_at)
        VALUES (${orgId}, ${home}, ${number}, ${name}, false, 'Report location', ${subtotal}::numeric, ${tax}::numeric,
          ${subtotal}::numeric + ${tax}::numeric, ${date}::timestamptz) RETURNING id`.execute(database)).rows[0];
      if (!row) throw new Error('Missing receivables invoice');
      return row.id;
    };
    const receivableId = await makeReceivable(location, 9101, '100.00', '10.00', 'Smith, "Alex"', '1999-02-10 12:00:00+00');
    const overpaidId = await makeReceivable(location, 9102, '20.00', '0.00', 'Overpaid', '1999-02-10 12:00:00+00');
    const settledId = await makeReceivable(location, 9103, '10.00', '0.00', 'Settled', '1999-02-10 12:00:00+00');
    const futureId = await makeReceivable(location, 9104, '50.00', '0.00', 'Future', '1999-02-21 00:00:00');
    await makeReceivable(secondLocationId, 9101, '300.00', '0.00', 'Other location', '1999-02-10 12:00:00+00');
    await sql`INSERT INTO invoice_payments (organization_id, location_id, invoice_id, amount, method, created_at) VALUES
      (${orgId}, ${location}, ${receivableId}, 20.00, 'cash', '1999-02-20 23:59:59'),
      (${orgId}, ${location}, ${receivableId}, 10.00, 'cash', '1999-02-21 00:00:00'),
      (${orgId}, ${location}, ${overpaidId}, 25.00, 'cash', '1999-02-10 12:00:00+00'),
      (${orgId}, ${location}, ${settledId}, 10.00, 'cash', '1999-02-10 12:00:00+00')`.execute(database);
    const receivableDeposit = (await sql<{ id: string }>`INSERT INTO invoice_deposits
      (organization_id, location_id, amount, method, created_at)
      VALUES (${orgId}, ${location}, 100.00, 'cash', '1999-02-10 12:00:00+00') RETURNING id`.execute(database)).rows[0];
    if (!receivableDeposit) throw new Error('Missing receivables deposit');
    const receivableApplication = (await sql<{ id: string }>`INSERT INTO invoice_deposit_applications
      (organization_id, location_id, deposit_id, invoice_id, amount, created_at)
      VALUES (${orgId}, ${location}, ${receivableDeposit.id}, ${receivableId}, 30.00, '1999-02-20 23:59:59') RETURNING id`.execute(database)).rows[0];
    if (!receivableApplication) throw new Error('Missing receivables application');
    await sql`INSERT INTO invoice_deposit_applications (organization_id, location_id, deposit_id, invoice_id, amount, created_at)
      VALUES (${orgId}, ${location}, ${receivableDeposit.id}, ${receivableId}, 5.00, '1999-02-21 00:00:00')`.execute(database);
    await sql`INSERT INTO invoice_deposit_unapplications
      (organization_id, location_id, application_id, deposit_id, invoice_id, amount, reason, created_at) VALUES
      (${orgId}, ${location}, ${receivableApplication.id}, ${receivableDeposit.id}, ${receivableId}, 10.00, 'Adjustment', '1999-02-20 23:59:59'),
      (${orgId}, ${location}, ${receivableApplication.id}, ${receivableDeposit.id}, ${receivableId}, 2.00, 'Later adjustment', '1999-02-21 00:00:00')`.execute(database);
    await sql`INSERT INTO invoice_voids (organization_id, location_id, invoice_id, reason, created_at)
      VALUES (${orgId}, ${location}, ${receivableId}, 'Later void', '1999-02-22 00:00:00')`.execute(database);

    const receivableUrl = (asOf: string, suffix = '', home = location) =>
      `/api/v1/reports/invoice-receivables${suffix}?location_id=${home}&as_of=${asOf}`;
    const beforeInvoices = await managerInject({ method: 'GET', url: receivableUrl('1999-02-09') });
    expect(beforeInvoices.statusCode).toBe(200);
    expect(beforeInvoices.json()).toMatchObject({ as_of: '1999-02-09', rows: [], invoice_count: 0, outstanding_balance: '0.00' });
    const beforeActivity = await managerInject({ method: 'GET', url: receivableUrl('1999-02-19') });
    expect(beforeActivity.statusCode).toBe(200);
    expect(beforeActivity.json()).toMatchObject({ invoice_count: 2, outstanding_balance: '105.00' });
    expect(beforeActivity.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoice_id: receivableId, payments: '0.00', applied: '0.00', unapplied: '0.00', balance_due: '110.00' }),
    ]));
    const receivables = await managerInject({ method: 'GET', url: receivableUrl('1999-02-20') });
    expect(receivables.statusCode).toBe(200);
    expect(receivables.json()).toMatchObject({ location_id: location, as_of: '1999-02-20', invoice_count: 2, outstanding_balance: '65.00' });
    expect(receivables.json().notes).toEqual(expect.arrayContaining([expect.any(String)]));
    expect(receivables.json().rows).toHaveLength(2);
    expect(receivables.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoice_id: receivableId, number: '9101', customer_name: 'Smith, "Alex"', issued_date: '1999-02-10',
        total: '110.00', payments: '20.00', applied: '30.00', unapplied: '10.00', balance_due: '70.00' }),
      expect.objectContaining({ invoice_id: overpaidId, number: '9102', total: '20.00', payments: '25.00', balance_due: '-5.00' }),
    ]));
    expect(receivables.json().rows.map((row: { invoice_id: string }) => row.invoice_id)).not.toContain(settledId);
    expect(receivables.json().rows.map((row: { invoice_id: string }) => row.invoice_id)).not.toContain(futureId);
    const nextDay = await managerInject({ method: 'GET', url: receivableUrl('1999-02-21') });
    expect(nextDay.statusCode).toBe(200);
    expect(nextDay.json()).toMatchObject({ invoice_count: 3, outstanding_balance: '102.00' });
    expect(nextDay.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoice_id: receivableId, payments: '30.00', applied: '35.00', unapplied: '12.00', balance_due: '57.00' }),
      expect.objectContaining({ invoice_id: futureId, balance_due: '50.00' }),
    ]));
    const receivablesAfterVoid = await managerInject({ method: 'GET', url: receivableUrl('1999-02-22') });
    expect(receivablesAfterVoid.statusCode).toBe(200);
    expect(receivablesAfterVoid.json()).toMatchObject({ invoice_count: 2, outstanding_balance: '45.00' });
    expect(receivablesAfterVoid.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoice_id: overpaidId, balance_due: '-5.00' }),
      expect.objectContaining({ invoice_id: futureId, balance_due: '50.00' }),
    ]));
    const otherReceivables = await inject({ method: 'GET', url: receivableUrl('1999-02-20', '', secondLocationId) });
    expect(otherReceivables.statusCode).toBe(200);
    expect(otherReceivables.json()).toMatchObject({ invoice_count: 1, outstanding_balance: '300.00' });
    const adminUser = (await sql<{ id: string }>`SELECT id FROM users WHERE email='report-admin@example.test'`.execute(database)).rows[0];
    if (!adminUser) throw new Error('Missing report admin');
    await expect(invoiceReceivablesReport(database, { kind: 'session', id: adminUser.id, userId: adminUser.id,
      orgId: '00000000-0000-4000-8000-000000000001', locationId: location, authMethod: 'password', scopes: [] },
    { location_id: location, as_of: '1999-02-20' })).rejects.toMatchObject({ status: 404 });
    for (const suffix of ['', '.csv', '.pdf']) {
      expect((await managerInject({ method: 'GET', url: receivableUrl('1999-02-30', suffix) })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: receivableUrl('not-a-date', suffix) })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: receivableUrl('1999-02-20', suffix, secondLocationId) })).statusCode).toBe(403);
      expect((await counterInject({ method: 'GET', url: receivableUrl('1999-02-20', suffix) })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: receivableUrl('1999-02-20', suffix) })).statusCode).toBe(403);
      expect((await server.inject({ method: 'GET', url: receivableUrl('1999-02-20', suffix) })).statusCode).toBe(401);
    }
    const receivableCsv = await managerInject({ method: 'GET', url: receivableUrl('1999-02-20', '.csv') });
    expect(receivableCsv.statusCode).toBe(200);
    expect(receivableCsv.headers['content-type']).toContain('text/csv');
    expect(receivableCsv.body).toContain('"Smith, ""Alex"""');
    expect(receivableCsv.body).toContain('70.00');
    expect(receivableCsv.body).toContain('-5.00');
    expect(receivableCsv.body).toContain('65.00');
    const receivablePdf = await managerInject({ method: 'GET', url: receivableUrl('1999-02-20', '.pdf') });
    expect(receivablePdf.statusCode).toBe(200);
    expect(receivablePdf.headers['content-type']).toContain('application/pdf');
    expect(receivablePdf.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(receivablePdf.rawPayload.toString('latin1')).toContain('Harbor Repair');
    expect(receivablePdf.rawPayload.toString('latin1')).toContain('70.00');
    expect(receivablePdf.rawPayload.toString('latin1')).toContain('65.00');

    // Tax activity uses frozen snapshots, with voids and refunds dated in their own period.
    // Backdated rows are inserted only in the isolated test database; the APIs cannot backdate.
    const taxInvoice = (await sql<{ id: string }>`INSERT INTO invoices
      (organization_id, location_id, number, customer_name, customer_tax_exempt, location_name, subtotal, tax_total, total, created_at)
      VALUES (${orgId}, ${location}, 9201, 'Activity customer', false, 'Report location', 100, 9, 109,
        timestamp '1998-05-10 00:00:00') RETURNING id`.execute(database)).rows[0];
    const otherTaxInvoice = (await sql<{ id: string }>`INSERT INTO invoices
      (organization_id, location_id, number, customer_name, customer_tax_exempt, location_name, subtotal, tax_total, total, created_at)
      VALUES (${orgId}, ${secondLocationId}, 9201, 'Other customer', false, 'Other location', 100, 7, 107,
        timestamp '1998-05-10 12:00:00') RETURNING id`.execute(database)).rows[0];
    if (!taxInvoice || !otherTaxInvoice) throw new Error('Missing tax activity invoices');
    await sql`INSERT INTO invoice_tax_lines
      (organization_id, location_id, invoice_id, jurisdiction_level, jurisdiction_name, rate, taxable_amount, tax_amount) VALUES
      (${orgId}, ${location}, ${taxInvoice.id}, 'state', 'Activity State', 0.070000, 100, 7),
      (${orgId}, ${location}, ${taxInvoice.id}, 'city', 'Activity City', 0.020000, 100, 2),
      (${orgId}, ${secondLocationId}, ${otherTaxInvoice.id}, 'state', 'Activity State', 0.070000, 100, 7)`.execute(database);
    await sql`INSERT INTO invoice_voids (organization_id, location_id, invoice_id, reason, created_at)
      VALUES (${orgId}, ${location}, ${taxInvoice.id}, 'Later void', timestamp '1998-05-20 23:59:59')`.execute(database);
    const activitySale = (await sql<{ id: string }>`INSERT INTO pos_sales
      (organization_id, location_id, session_id, subtotal, tax_amount, total, created_at)
      VALUES (${orgId}, ${location}, ${sessionId}, 200, 19, 219, timestamp '1998-05-10 23:59:59') RETURNING id`.execute(database)).rows[0];
    if (!activitySale) throw new Error('Missing tax activity sale');
    const activitySaleLine = (await sql<{ id: string }>`INSERT INTO pos_sale_lines
      (organization_id, location_id, sale_id, product_id, description, sku, quantity, unit_price, unit_cost, line_total, taxable, tax_amount)
      VALUES (${orgId}, ${location}, ${activitySale.id}, ${beltId}, 'Activity item', 'RPT-BELT', 2, 100, 5, 200, true, 19) RETURNING id`.execute(database)).rows[0];
    if (!activitySaleLine) throw new Error('Missing tax activity sale line');
    await sql`INSERT INTO pos_sale_tax_lines
      (organization_id, location_id, sale_id, jurisdiction_level, jurisdiction_name, rate, taxable_amount, tax_amount) VALUES
      (${orgId}, ${location}, ${activitySale.id}, 'state', 'Activity State', 0.070000, 200, 14),
      (${orgId}, ${location}, ${activitySale.id}, 'city', 'Activity City', 0.020000, 200, 4),
      (${orgId}, ${location}, ${activitySale.id}, 'city', 'Activity City', 0.005000, 200, 1)`.execute(database);
    const activityRefund = (await sql<{ id: string }>`INSERT INTO pos_refunds
      (organization_id, location_id, session_id, sale_id, total, tax_amount, created_at)
      VALUES (${orgId}, ${location}, ${sessionId}, ${activitySale.id}, 109.50, 9.50,
        timestamp '1998-05-20 00:00:00') RETURNING id`.execute(database)).rows[0];
    if (!activityRefund) throw new Error('Missing tax activity refund');
    await sql`INSERT INTO pos_refund_lines
      (organization_id, location_id, refund_id, sale_line_id, product_id, quantity, amount, disposition, tax_amount)
      VALUES (${orgId}, ${location}, ${activityRefund.id}, ${activitySaleLine.id}, ${beltId}, 1, 100, 'restock', 9.50)`.execute(database);
    await sql`INSERT INTO pos_refund_tax_lines
      (organization_id, location_id, refund_id, sale_line_id, jurisdiction_level, jurisdiction_name, rate, taxable_amount, tax_amount) VALUES
      (${orgId}, ${location}, ${activityRefund.id}, ${activitySaleLine.id}, 'state', 'Activity State', 0.070000, 100, 7),
      (${orgId}, ${location}, ${activityRefund.id}, ${activitySaleLine.id}, 'city', 'Activity City', 0.020000, 100, 2),
      (${orgId}, ${location}, ${activityRefund.id}, ${activitySaleLine.id}, 'city', 'Activity City', 0.005000, 100, 0.50)`.execute(database);

    const activityUrl = (from: string, to: string, suffix = '', home = location) =>
      `/api/v1/reports/tax-activity${suffix}?location_id=${home}&from=${from}&to=${to}`;
    const noTaxActivity = await managerInject({ method: 'GET', url: activityUrl('1998-05-01', '1998-05-09') });
    expect(noTaxActivity.statusCode).toBe(200);
    expect(noTaxActivity.json()).toMatchObject({ rows: [], total_net_tax: '0.00' });
    const issuedTaxActivity = await managerInject({ method: 'GET', url: activityUrl('1998-05-10', '1998-05-10') });
    expect(issuedTaxActivity.statusCode).toBe(200);
    expect(issuedTaxActivity.json()).toMatchObject({ location_id: location, from: '1998-05-10', to: '1998-05-10', total_net_tax: '28.00' });
    expect(issuedTaxActivity.json().notes).toEqual(expect.arrayContaining([expect.any(String)]));
    expect(issuedTaxActivity.json().rows).toHaveLength(3);
    expect(issuedTaxActivity.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ jurisdiction_level: 'state', jurisdiction_name: 'Activity State', rate: '0.070000', invoice_tax: '7.00', pos_tax: '14.00', voided_invoice_tax: '0.00', pos_refund_tax: '0.00', net_tax: '21.00' }),
      expect.objectContaining({ jurisdiction_level: 'city', jurisdiction_name: 'Activity City', rate: '0.020000', invoice_tax: '2.00', pos_tax: '4.00', net_tax: '6.00' }),
      expect.objectContaining({ jurisdiction_level: 'city', jurisdiction_name: 'Activity City', rate: '0.005000', invoice_tax: '0.00', pos_tax: '1.00', net_tax: '1.00' }),
    ]));
    const reversedTaxActivity = await managerInject({ method: 'GET', url: activityUrl('1998-05-20', '1998-05-20') });
    expect(reversedTaxActivity.statusCode).toBe(200);
    expect(reversedTaxActivity.json()).toMatchObject({ total_net_tax: '-18.50' });
    expect(reversedTaxActivity.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ jurisdiction_level: 'state', jurisdiction_name: 'Activity State', rate: '0.070000', invoice_tax: '0.00', pos_tax: '0.00', voided_invoice_tax: '7.00', pos_refund_tax: '7.00', net_tax: '-14.00' }),
      expect.objectContaining({ jurisdiction_level: 'city', jurisdiction_name: 'Activity City', rate: '0.020000', voided_invoice_tax: '2.00', pos_refund_tax: '2.00', net_tax: '-4.00' }),
      expect.objectContaining({ jurisdiction_level: 'city', jurisdiction_name: 'Activity City', rate: '0.005000', voided_invoice_tax: '0.00', pos_refund_tax: '0.50', net_tax: '-0.50' }),
    ]));
    const wholeTaxActivity = await managerInject({ method: 'GET', url: activityUrl('1998-05-10', '1998-05-20') });
    expect(wholeTaxActivity.statusCode).toBe(200);
    expect(wholeTaxActivity.json()).toMatchObject({ total_net_tax: '9.50' });
    const otherTaxActivity = await inject({ method: 'GET', url: activityUrl('1998-05-10', '1998-05-20', '', secondLocationId) });
    expect(otherTaxActivity.statusCode).toBe(200);
    expect(otherTaxActivity.json()).toMatchObject({ total_net_tax: '7.00' });
    expect(otherTaxActivity.json().rows).toHaveLength(1);
    for (const suffix of ['', '.csv', '.pdf']) {
      expect((await managerInject({ method: 'GET', url: activityUrl('1998-05-20', '1998-05-10', suffix) })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: activityUrl('1998-02-30', '1998-03-01', suffix) })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: activityUrl('1998-05-10', '1998-05-20', suffix, secondLocationId) })).statusCode).toBe(403);
      expect((await counterInject({ method: 'GET', url: activityUrl('1998-05-10', '1998-05-20', suffix) })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: activityUrl('1998-05-10', '1998-05-20', suffix) })).statusCode).toBe(403);
      expect((await server.inject({ method: 'GET', url: activityUrl('1998-05-10', '1998-05-20', suffix) })).statusCode).toBe(401);
    }
    const activityCsv = await managerInject({ method: 'GET', url: activityUrl('1998-05-20', '1998-05-20', '.csv') });
    expect(activityCsv.statusCode).toBe(200);
    expect(activityCsv.headers['content-type']).toContain('text/csv');
    expect(activityCsv.body).toContain('Activity State');
    expect(activityCsv.body).toContain('-14.00');
    expect(activityCsv.body).toContain('-18.50');
    const activityPdf = await managerInject({ method: 'GET', url: activityUrl('1998-05-20', '1998-05-20', '.pdf') });
    expect(activityPdf.statusCode).toBe(200);
    expect(activityPdf.headers['content-type']).toContain('application/pdf');
    expect(activityPdf.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(activityPdf.rawPayload.toString('latin1')).toContain('Harbor Repair');
    expect(activityPdf.rawPayload.toString('latin1')).toContain('-18.50');

    // Invoice ages use calendar days since issue, not a due date. Backdated rows are
    // written only in this isolated test database because the API cannot backdate.
    const ageIds = new Map<number, string>();
    for (const [index, days] of [0, 30, 31, 60, 61, 90, 91].entries()) {
      const amount = days === 0 ? '100.01' : '10.01';
      const row = (await sql<{ id: string }>`INSERT INTO invoices
        (organization_id, location_id, number, customer_name, customer_tax_exempt, location_name, subtotal, tax_total, total, created_at)
        VALUES (${orgId}, ${location}, ${9300 + index}, ${days === 0 ? 'Age, "Sample"' : `Age ${days}`}, false, 'Report location',
          ${amount}::numeric, 0, ${amount}::numeric, (date '1997-05-01' - ${days}::int) + time '23:59:59') RETURNING id`.execute(database)).rows[0];
      if (!row) throw new Error('Missing invoice age fixture');
      ageIds.set(days, row.id);
    }
    const ageZero = ageIds.get(0);
    const age31 = ageIds.get(31);
    if (!ageZero || !age31) throw new Error('Missing age boundary fixture');
    const ageNegative = await makeReceivable(location, 9310, '10.00', '0.00', 'Negative age', '1997-04-30 12:00:00');
    const ageSettled = await makeReceivable(location, 9311, '10.00', '0.00', 'Settled age', '1997-04-30 12:00:00');
    const ageVoided = await makeReceivable(location, 9312, '40.00', '0.00', 'Voided age', '1997-04-30 12:00:00');
    const ageFuture = await makeReceivable(location, 9313, '50.00', '0.00', 'Future age', '1997-05-02 00:00:00');
    const ageOther = await makeReceivable(secondLocationId, 9310, '200.00', '0.00', 'Other age', '1997-04-30 12:00:00');
    await sql`INSERT INTO invoice_payments (organization_id, location_id, invoice_id, amount, method, created_at) VALUES
      (${orgId}, ${location}, ${ageZero}, 20.01, 'cash', timestamp '1997-05-01 23:59:59'),
      (${orgId}, ${location}, ${ageZero}, 1.00, 'cash', timestamp '1997-05-02 00:00:00'),
      (${orgId}, ${location}, ${ageNegative}, 15.01, 'cash', timestamp '1997-05-01 12:00:00'),
      (${orgId}, ${location}, ${ageSettled}, 10.00, 'cash', timestamp '1997-05-01 12:00:00')`.execute(database);
    const ageDeposit = (await sql<{ id: string }>`INSERT INTO invoice_deposits
      (organization_id, location_id, amount, method, created_at)
      VALUES (${orgId}, ${location}, 100.00, 'cash', timestamp '1997-04-30 12:00:00') RETURNING id`.execute(database)).rows[0];
    if (!ageDeposit) throw new Error('Missing age deposit');
    const ageApplication = (await sql<{ id: string }>`INSERT INTO invoice_deposit_applications
      (organization_id, location_id, deposit_id, invoice_id, amount, created_at)
      VALUES (${orgId}, ${location}, ${ageDeposit.id}, ${ageZero}, 30.00, timestamp '1997-05-01 23:59:59') RETURNING id`.execute(database)).rows[0];
    if (!ageApplication) throw new Error('Missing age application');
    await sql`INSERT INTO invoice_deposit_applications (organization_id, location_id, deposit_id, invoice_id, amount, created_at)
      VALUES (${orgId}, ${location}, ${ageDeposit.id}, ${ageZero}, 2.00, timestamp '1997-05-02 00:00:00')`.execute(database);
    await sql`INSERT INTO invoice_deposit_unapplications
      (organization_id, location_id, application_id, deposit_id, invoice_id, amount, reason, created_at) VALUES
      (${orgId}, ${location}, ${ageApplication.id}, ${ageDeposit.id}, ${ageZero}, 10.00, 'Age adjustment', timestamp '1997-05-01 23:59:59'),
      (${orgId}, ${location}, ${ageApplication.id}, ${ageDeposit.id}, ${ageZero}, 4.00, 'Later age adjustment', timestamp '1997-05-02 00:00:00')`.execute(database);
    await sql`INSERT INTO invoice_voids (organization_id, location_id, invoice_id, reason, created_at) VALUES
      (${orgId}, ${location}, ${ageVoided}, 'Age void', timestamp '1997-05-01 23:59:59'),
      (${orgId}, ${location}, ${age31}, 'Later age void', timestamp '1997-05-02 00:00:00')`.execute(database);

    const ageUrl = (asOf: string, suffix = '', home = location) =>
      `/api/v1/reports/invoice-age${suffix}?location_id=${home}&as_of=${asOf}`;
    const ageReport = await managerInject({ method: 'GET', url: ageUrl('1997-05-01') });
    expect(ageReport.statusCode).toBe(200);
    expect(ageReport.json()).toMatchObject({ location_id: location, as_of: '1997-05-01', positive_total: '120.06', negative_total: '-5.01', net_total: '115.05' });
    expect(ageReport.json().notes.join(' ')).toMatch(/not days overdue/i);
    expect(ageReport.json().buckets).toEqual([
      { bucket: '0-30', amount: '70.01', count: 2 },
      { bucket: '31-60', amount: '20.02', count: 2 },
      { bucket: '61-90', amount: '20.02', count: 2 },
      { bucket: '91+', amount: '10.01', count: 1 },
      { bucket: 'negative', amount: '-5.01', count: 1 },
    ]);
    for (const [days, bucket] of [[0, '0-30'], [30, '0-30'], [31, '31-60'], [60, '31-60'], [61, '61-90'], [90, '61-90'], [91, '91+']] as const) {
      expect(ageReport.json().rows).toEqual(expect.arrayContaining([expect.objectContaining({ invoice_id: ageIds.get(days), age_days: days, bucket, balance_due: days === 0 ? '60.00' : '10.01' })]));
    }
    expect(ageReport.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoice_id: ageNegative, bucket: 'negative', balance_due: '-5.01' }),
      expect.objectContaining({ invoice_id: ageZero, number: '9300', customer_name: 'Age, "Sample"', issued_date: '1997-05-01' }),
    ]));
    expect(ageReport.json().rows).toHaveLength(8);
    expect(ageReport.json().rows.map((row: { invoice_id: string }) => row.invoice_id)).not.toContain(ageSettled);
    expect(ageReport.json().rows.map((row: { invoice_id: string }) => row.invoice_id)).not.toContain(ageVoided);
    expect(ageReport.json().rows.map((row: { invoice_id: string }) => row.invoice_id)).not.toContain(ageFuture);
    expect(ageReport.json().rows.map((row: { invoice_id: string }) => row.invoice_id)).not.toContain(ageOther);
    const ageAfter = await managerInject({ method: 'GET', url: ageUrl('1997-05-02') });
    expect(ageAfter.statusCode).toBe(200);
    expect(ageAfter.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ invoice_id: ageZero, age_days: 1, balance_due: '61.00' }),
      expect.objectContaining({ invoice_id: ageFuture, age_days: 0, balance_due: '50.00' }),
    ]));
    expect(ageAfter.json().rows.map((row: { invoice_id: string }) => row.invoice_id)).not.toContain(age31);
    const ageOtherReport = await inject({ method: 'GET', url: ageUrl('1997-05-01', '', secondLocationId) });
    expect(ageOtherReport.statusCode).toBe(200);
    expect(ageOtherReport.json()).toMatchObject({ positive_total: '200.00', negative_total: '0.00', net_total: '200.00' });
    expect(ageOtherReport.json().rows).toEqual([expect.objectContaining({ invoice_id: ageOther })]);
    await expect(invoiceAgeReport(database, { kind: 'session', id: adminUser.id, userId: adminUser.id,
      orgId: '00000000-0000-4000-8000-000000000001', locationId: location, authMethod: 'password', scopes: [] },
    { location_id: location, as_of: '1997-05-01' })).rejects.toMatchObject({ status: 404 });
    for (const suffix of ['', '.csv', '.pdf']) {
      expect((await managerInject({ method: 'GET', url: ageUrl('1997-02-30', suffix) })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: ageUrl('not-a-date', suffix) })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: ageUrl('1997-05-01', suffix, secondLocationId) })).statusCode).toBe(403);
      expect((await counterInject({ method: 'GET', url: ageUrl('1997-05-01', suffix) })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: ageUrl('1997-05-01', suffix) })).statusCode).toBe(403);
      expect((await server.inject({ method: 'GET', url: ageUrl('1997-05-01', suffix) })).statusCode).toBe(401);
    }
    const ageCsv = await managerInject({ method: 'GET', url: ageUrl('1997-05-01', '.csv') });
    expect(ageCsv.statusCode).toBe(200);
    expect(ageCsv.headers['content-type']).toContain('text/csv');
    expect(ageCsv.body).toContain('"Age, ""Sample"""');
    expect(ageCsv.body).toContain('120.06');
    expect(ageCsv.body).toContain('-5.01');
    expect(ageCsv.body).toContain('115.05');
    const agePdf = await managerInject({ method: 'GET', url: ageUrl('1997-05-01', '.pdf') });
    expect(agePdf.statusCode).toBe(200);
    expect(agePdf.headers['content-type']).toContain('application/pdf');
    expect(agePdf.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(agePdf.rawPayload.toString('latin1')).toContain('Harbor Repair');
    expect(agePdf.rawPayload.toString('latin1')).toContain('120.06');
    expect(agePdf.rawPayload.toString('latin1')).toContain('-5.01');
    expect(agePdf.rawPayload.toString('latin1')).toContain('115.05');

    // Recorded expense snapshots are inserted only in this isolated database. The normal
    // insert trigger remains enabled; future-dated fixtures model history across the cutoff.
    const makeHistoryExpense = async (home: string, description: string) => {
      const result = (await sql<{ id: string }>`INSERT INTO expenses
        (organization_id, location_id, expense_date, category, description, amount, tax_amount)
        VALUES (${orgId}, ${home}, '1900-01-01', 'other', ${description}, 1, 0) RETURNING id`.execute(database)).rows[0];
      if (!result) throw new Error('Missing expense history fixture');
      return result.id;
    };
    const addSnapshot = async (home: string, expenseId: string, event: string, recorded: string,
      expenseDate: string, amount: string, description: string, reason: string | null = null, tax = '0.00') => {
      await sql`INSERT INTO expense_history (organization_id, location_id, expense_id, event_type, recorded_at,
          expense_date, category, description, amount, tax_amount, void_reason)
        VALUES (${orgId}, ${home}, ${expenseId}, ${event}, ${recorded}::timestamptz,
          ${expenseDate}::date, 'supplies', ${description}, ${amount}::numeric, ${tax}::numeric, ${reason})`.execute(database);
    };
    const movedIn = await makeHistoryExpense(location, 'Moved in');
    await addSnapshot(location, movedIn, 'updated', '2100-01-01 00:00:00+00', '2099-01-10', '10.01', 'Moved in, "sample"', null, '1.00');
    await addSnapshot(location, movedIn, 'updated', '2100-01-11 00:00:00+00', '2099-01-09', '11.00', 'Later edit');
    const movedOut = await makeHistoryExpense(location, 'Moved out');
    await addSnapshot(location, movedOut, 'updated', '2099-12-31 00:00:00+00', '2099-01-15', '100.00', 'Previously in range');
    await addSnapshot(location, movedOut, 'updated', '2100-01-10 23:59:59+00', '2099-01-21', '101.00', 'Moved out');
    const endBoundary = await makeHistoryExpense(location, 'End boundary');
    await addSnapshot(location, endBoundary, 'updated', '2100-01-10 23:59:59+00', '2099-01-20', '20.02', 'End boundary');
    const voidBefore = await makeHistoryExpense(location, 'Voided before');
    await addSnapshot(location, voidBefore, 'updated', '2100-01-01 12:00:00+00', '2099-01-12', '100.00', 'Voided before');
    await addSnapshot(location, voidBefore, 'voided', '2100-01-10 00:00:00+00', '2099-01-12', '100.00', 'Voided before', 'Voided');
    const voidAfter = await makeHistoryExpense(location, 'Voided later');
    await addSnapshot(location, voidAfter, 'updated', '2100-01-01 12:00:00+00', '2099-01-13', '30.03', 'Voided later');
    await addSnapshot(location, voidAfter, 'voided', '2100-01-11 00:00:00+00', '2099-01-13', '30.03', 'Voided later', 'Later');
    const uncertain = await makeHistoryExpense(location, 'Uncertain order');
    await addSnapshot(location, uncertain, 'updated', '2100-01-11 00:00:00+00', '2099-01-14', '39.00', 'Excluded earlier sequence');
    await addSnapshot(location, uncertain, 'updated', '2100-01-10 23:59:59+00', '2099-01-14', '40.04', 'Uncertain order');
    const uncertainOutside = await makeHistoryExpense(location, 'Uncertain outside range');
    await addSnapshot(location, uncertainOutside, 'updated', '2100-01-11 00:00:00+00', '2099-01-25', '1.00', 'Outside excluded');
    await addSnapshot(location, uncertainOutside, 'updated', '2100-01-10 12:00:00+00', '2099-01-25', '2.00', 'Outside included');
    const ordered = await makeHistoryExpense(location, 'In order');
    await addSnapshot(location, ordered, 'updated', '2100-01-10 12:00:00+00', '2099-01-15', '50.05', 'In order');
    await addSnapshot(location, ordered, 'updated', '2100-01-11 00:00:00+00', '2099-01-15', '51.00', 'Later in order');
    const baselineAvailable = await makeHistoryExpense(location, 'Available baseline');
    await addSnapshot(location, baselineAvailable, 'baseline', '2099-12-01 00:00:00+00', '2099-01-16', '12.34', 'Available baseline');
    const baselineVoided = await makeHistoryExpense(location, 'Voided baseline');
    await addSnapshot(location, baselineVoided, 'baseline', '2099-12-01 00:00:00+00', '2099-01-16', '50.00', 'Voided baseline', 'Already voided');
    const lateBaseline = await makeHistoryExpense(location, 'Late baseline outside range');
    await addSnapshot(location, lateBaseline, 'baseline', '2100-01-11 00:00:00+00', '1900-01-01', '90.00', 'Late baseline');
    const lateVoidedBaseline = await makeHistoryExpense(location, 'Late voided baseline');
    await addSnapshot(location, lateVoidedBaseline, 'baseline', '2100-01-11 00:00:00+00', '1900-01-01', '90.00', 'Late voided baseline', 'Before migration');
    const laterCreation = await makeHistoryExpense(location, 'Later creation');
    await addSnapshot(location, laterCreation, 'created', '2100-01-11 00:00:00+00', '2099-01-15', '60.00', 'Later creation');
    const elsewhere = await makeHistoryExpense(secondLocationId, 'Other location history');
    await addSnapshot(secondLocationId, elsewhere, 'updated', '2100-01-11 00:00:00+00', '2099-01-15', '60.00', 'Other excluded');
    await addSnapshot(secondLocationId, elsewhere, 'updated', '2100-01-10 00:00:00+00', '2099-01-15', '70.00', 'Other included');
    const otherBaseline = await makeHistoryExpense(secondLocationId, 'Other late baseline');
    await addSnapshot(secondLocationId, otherBaseline, 'baseline', '2100-01-11 00:00:00+00', '1900-01-01', '90.00', 'Other baseline');

    const historicalUrl = (suffix = '', home = location, from = '2099-01-10', to = '2099-01-20', asOf = '2100-01-10') =>
      `/api/v1/reports/expense-history${suffix}?location_id=${home}&from=${from}&to=${to}&as_of=${asOf}`;
    const historical = await managerInject({ method: 'GET', url: historicalUrl() });
    expect(historical.statusCode).toBe(200);
    expect(historical.json()).toMatchObject({ location_id: location, from: '2099-01-10', to: '2099-01-20', as_of: '2100-01-10',
      total_amount: '162.49', expense_count: 6, missing_baseline_count: 2, order_uncertain_count: 2 });
    expect(historical.json().notes).toEqual(expect.arrayContaining([expect.any(String)]));
    expect(historical.json().rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ expense_id: movedIn, expense_date: '2099-01-10', category: 'supplies', description: 'Moved in, "sample"', amount: '10.01', tax_amount: '1.00', event_type: 'updated', order_uncertain: false }),
      expect.objectContaining({ expense_id: endBoundary, expense_date: '2099-01-20', amount: '20.02', order_uncertain: false }),
      expect.objectContaining({ expense_id: voidAfter, amount: '30.03', order_uncertain: false }),
      expect.objectContaining({ expense_id: uncertain, amount: '40.04', order_uncertain: true }),
      expect.objectContaining({ expense_id: ordered, amount: '50.05', order_uncertain: false }),
      expect.objectContaining({ expense_id: baselineAvailable, amount: '12.34', event_type: 'baseline', order_uncertain: false }),
    ]));
    expect(historical.json().rows).toHaveLength(6);
    for (const id of [movedOut, voidBefore, baselineVoided, lateBaseline, lateVoidedBaseline, laterCreation, elsewhere, uncertainOutside]) {
      expect(historical.json().rows.map((row: { expense_id: string }) => row.expense_id)).not.toContain(id);
    }
    expect(Date.parse(historical.json().rows.find((row: { expense_id: string }) => row.expense_id === uncertain).recorded_at)).not.toBeNaN();
    const beforeCreation = await managerInject({ method: 'GET', url: historicalUrl('', location, '1900-01-01', '2100-12-31', '1900-01-01') });
    expect(beforeCreation.statusCode).toBe(200);
    expect(beforeCreation.json().rows.map((row: { expense_id: string }) => row.expense_id)).not.toContain(laterCreation);
    const afterHistorical = await managerInject({ method: 'GET', url: historicalUrl('', location, '2099-01-10', '2099-01-20', '2100-01-11') });
    expect(afterHistorical.statusCode).toBe(200);
    expect(afterHistorical.json()).toMatchObject({ missing_baseline_count: 0, order_uncertain_count: 0 });
    expect(afterHistorical.json().rows.map((row: { expense_id: string }) => row.expense_id)).not.toContain(voidAfter);
    const otherHistorical = await inject({ method: 'GET', url: historicalUrl('', secondLocationId) });
    expect(otherHistorical.statusCode).toBe(200);
    expect(otherHistorical.json()).toMatchObject({ total_amount: '70.00', expense_count: 1, missing_baseline_count: 1, order_uncertain_count: 1 });
    await expect(expenseHistoryReport(database, { kind: 'session', id: adminUser.id, userId: adminUser.id,
      orgId: '00000000-0000-4000-8000-000000000001', locationId: location, authMethod: 'password', scopes: [] },
    { location_id: location, from: '2099-01-10', to: '2099-01-20', as_of: '2100-01-10' })).rejects.toMatchObject({ status: 404 });
    for (const suffix of ['', '.csv', '.pdf']) {
      expect((await managerInject({ method: 'GET', url: historicalUrl(suffix, location, '2099-01-20', '2099-01-10') })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: historicalUrl(suffix, location, '2099-02-30', '2099-03-01') })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: historicalUrl(suffix, location, '2099-01-10', '2099-01-20', '2100-02-30') })).statusCode).toBe(400);
      expect((await managerInject({ method: 'GET', url: historicalUrl(suffix, secondLocationId) })).statusCode).toBe(403);
      expect((await counterInject({ method: 'GET', url: historicalUrl(suffix) })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: historicalUrl(suffix) })).statusCode).toBe(403);
      expect((await server.inject({ method: 'GET', url: historicalUrl(suffix) })).statusCode).toBe(401);
    }
    const historicalCsv = await managerInject({ method: 'GET', url: historicalUrl('.csv') });
    expect(historicalCsv.statusCode).toBe(200);
    expect(historicalCsv.headers['content-type']).toContain('text/csv');
    expect(historicalCsv.body).toContain('"Moved in, ""sample"""');
    expect(historicalCsv.body).toContain('summary,total_amount,162.49');
    expect(historicalCsv.body).toContain('summary,missing_baseline_count,2');
    expect(historicalCsv.body).toContain('summary,order_uncertain_count,2');
    const historicalPdf = await managerInject({ method: 'GET', url: historicalUrl('.pdf') });
    expect(historicalPdf.statusCode).toBe(200);
    expect(historicalPdf.headers['content-type']).toContain('application/pdf');
    expect(historicalPdf.rawPayload.subarray(0, 8).toString('latin1')).toBe('%PDF-1.4');
    expect(historicalPdf.rawPayload.toString('latin1')).toContain('Harbor Repair');
    expect(historicalPdf.rawPayload.toString('latin1')).toContain('162.49');

    // Audit rows exist for expense writes.
    const audit = (await sql<{ action: string }>`SELECT action FROM audit_logs WHERE action IN ('expense.create','expense.void')`.execute(db)).rows.map(row => row.action);
    expect(audit).toEqual(expect.arrayContaining(['expense.create', 'expense.void']));
  });
});
