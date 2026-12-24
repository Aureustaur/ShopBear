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
import { taxFilingCsp } from '../src/tax-filing.js';

// A new database on the dedicated test server keeps this file independent of other workers.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `pos_tax_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'pos-tax-test-password';

describe('POS sales tax and refund tax integration', () => {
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
    await createFirstAdmin(db, 'POS Tax Admin', 'postax-admin@example.test', password);
    app = await buildApp(db);
  });
  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          for (let i = 0; i < 16; i++) {
            try { await migrate(db, 'down'); } catch { break; }
          }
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

  it('charges tax on walk-in sales, refunds tax, and reports net POS tax', async () => {
    if (!app || !db) throw new Error('POS tax test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'postax-admin@example.test', password } });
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
    for (const [name, email, role] of [['POS Tax Manager', 'postax-manager@example.test', 'Manager'], ['POS Tax Tech', 'postax-tech@example.test', 'Tech']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const techInject = await loginAs('postax-tech@example.test');

    // Location address and tax rules: 10% state + 5% county.
    expect((await inject({ method: 'PUT', url: `/api/v1/locations/${location}`, payload: { region: 'CA', county: 'Test County', city: 'Test City' } })).statusCode).toBe(200);
    const rules = await inject({ method: 'PUT', url: '/api/v1/tax/rules', payload: { location_id: location, rules: [
      { level: 'state', name: 'CA', rate: '0.10', effective_from: '2020-01-01' },
      { level: 'county', name: 'Test County', rate: '0.05', effective_from: '2020-01-01' },
    ] } });
    expect(rules.statusCode).toBe(200);
    expect((await inject({
      method: 'PUT', url: '/api/v1/settings/branding',
      payload: { location_id: null, brand_name: 'Tax Filing Shop', tax_id: 'TF-123', invoice_footer: 'Tax filing footer' },
    })).statusCode).toBe(200);

    const belt = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'PTAX-BELT', name: 'Taxed belt', product_type: 'part_bulk', default_sale_price: '20.00', default_cost: '5.0000' } });
    expect(belt.statusCode).toBe(201);
    const beltId: string = belt.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: { location_id: location, product_id: beltId, quantity: '10', unit_cost: '5.0000', reason: 'opening' } })).statusCode).toBe(201);
    const register = await inject({ method: 'POST', url: '/api/v1/pos/registers', payload: { location_id: location, code: 'PT1', name: 'Tax register' } });
    expect(register.statusCode).toBe(201);
    const session = await inject({ method: 'POST', url: '/api/v1/pos/sessions', payload: { location_id: location, register_id: register.json().id, opening_cash: '100.00' } });
    expect(session.statusCode).toBe(201);
    const sessionId: string = session.json().id;

    // Preview: 2 belts = 40.00 + 4.00 state + 2.00 county = 46.00.
    const previewBody = { session_id: sessionId, lines: [{ product_id: beltId, quantity: '2', unit_price: '20.00' }] };
    const preview = await inject({ method: 'POST', url: '/api/v1/pos/sales/preview', payload: previewBody });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toMatchObject({ subtotal: '40.00', tax_amount: '6.00', total: '46.00' });
    expect(preview.json().lines[0]).toMatchObject({ line_total: '40.00', taxable: true, tax_amount: '6.00' });
    expect(preview.json().tax_lines.map((row: { jurisdiction_level: string; tax_amount: string; taxable_amount: string }) => [row.jurisdiction_level, row.taxable_amount, row.tax_amount])).toEqual([
      ['state', '40.00', '4.00'], ['county', '40.00', '2.00'],
    ]);
    // Tech has no POS write permission, so preview is denied.
    expect((await techInject({ method: 'POST', url: '/api/v1/pos/sales/preview', payload: previewBody })).statusCode).toBe(403);
    // Preview does not write a sale or change stock.
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM pos_sales`.execute(database)).rows[0]?.n).toBe(0);

    // A tender that excludes tax is rejected.
    const short = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { ...previewBody, tenders: [{ type: 'cash', amount: '40.00' }] } });
    expect(short.statusCode).toBe(400);

    // Sale 1: 2 belts, cash 50.00 gives change 4.00.
    const sale1 = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { ...previewBody, tenders: [{ type: 'cash', amount: '50.00' }] } });
    expect(sale1.statusCode).toBe(201);
    expect(sale1.json()).toMatchObject({ subtotal: '40.00', tax_amount: '6.00', total: '46.00', change_due: '4.00' });
    expect(sale1.json().lines[0]).toMatchObject({ taxable: true, tax_amount: '6' });
    expect(sale1.json().tax_lines).toHaveLength(2);
    const saleTaxRows = (await sql<{ jurisdiction_level: string; taxable_amount: string; tax_amount: string }>`SELECT jurisdiction_level, taxable_amount::text, tax_amount::text
      FROM pos_sale_tax_lines WHERE sale_id=${sale1.json().id} ORDER BY jurisdiction_level`.execute(database)).rows;
    expect(saleTaxRows).toEqual([
      { jurisdiction_level: 'county', taxable_amount: '40.00', tax_amount: '2.00' },
      { jurisdiction_level: 'state', taxable_amount: '40.00', tax_amount: '4.00' },
    ]);

    // Sale 2: 1 belt at 20.00, tax 3.00, exact cash 23.00.
    const sale2 = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '20.00' }], tenders: [{ type: 'cash', amount: '23.00' }] } });
    expect(sale2.statusCode).toBe(201);
    expect(sale2.json()).toMatchObject({ subtotal: '20.00', tax_amount: '3.00', total: '23.00' });

    // Refund 1 belt of sale 1: base 20.00 + tax 3.00 = 23.00.
    const sale1LineId: string = sale1.json().lines[0].id;
    const refundBody = { session_id: sessionId, lines: [{ sale_line_id: sale1LineId, quantity: '1', disposition: 'restock', amount: '20.00' }] };
    const refundPreview = await inject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds/preview`, payload: refundBody });
    expect(refundPreview.statusCode).toBe(200);
    expect(refundPreview.json()).toMatchObject({ tax_amount: '3.00', total: '23.00' });
    expect(refundPreview.json().lines[0]).toMatchObject({ sale_line_id: sale1LineId, amount: '20.00', tax_amount: '3.00', total: '23.00' });
    expect((await techInject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds/preview`, payload: refundBody })).statusCode).toBe(403);
    // Tender that excludes tax fails.
    expect((await inject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds`, payload: { ...refundBody, tender: { type: 'cash', amount: '20.00' } } })).statusCode).toBe(400);
    const refund1 = await inject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds`, payload: { ...refundBody, tender: { type: 'cash', amount: '23.00' } } });
    expect(refund1.statusCode).toBe(201);
    expect(refund1.json()).toMatchObject({ tax_amount: '3.00', total: '23.00' });
    // Refund receipt includes the refund tax lines and subtotal before tax.
    const refundReceiptRes = await inject({ method: 'GET', url: `/api/v1/pos/refunds/${refund1.json().id}/receipt` });
    expect(refundReceiptRes.statusCode).toBe(200);
    const refundReceipt = refundReceiptRes.json();
    expect(refundReceipt).toMatchObject({ refund_id: refund1.json().id, subtotal: '20.00', tax_amount: '3.00', total: '23.00' });
    expect(refundReceipt.tax_lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ jurisdiction_level: 'state', jurisdiction_name: 'CA', tax_amount: '2.00' }),
      expect.objectContaining({ jurisdiction_level: 'county', jurisdiction_name: 'Test County', tax_amount: '1.00' }),
    ]));
    expect(refundReceipt.text).toContain('Refund total');
    expect(refundReceipt.text).toContain('23.00');
    expect(refundReceipt.text).toContain('Test County');
    expect((await techInject({ method: 'GET', url: `/api/v1/pos/refunds/${refund1.json().id}/receipt` })).statusCode).toBe(200);
    // Second refund for the remaining belt also has tax 3.00 and total 23.00 (no over-refund).
    const refund2 = await inject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds`, payload: { ...refundBody, tender: { type: 'cash', amount: '23.00' } } });
    expect(refund2.statusCode).toBe(201);
    expect(refund2.json()).toMatchObject({ tax_amount: '3.00', total: '23.00' });
    const refundTaxRows = (await sql<{ sale_line_id: string; jurisdiction_level: string; taxable_amount: string; tax_amount: string }>`SELECT sale_line_id, jurisdiction_level, taxable_amount::text, tax_amount::text
      FROM pos_refund_tax_lines ORDER BY jurisdiction_level`.execute(database)).rows;
    expect(refundTaxRows).toHaveLength(4);
    expect(refundTaxRows.map(row => [row.jurisdiction_level, row.taxable_amount, row.tax_amount])).toEqual([
      ['county', '20.00', '1.00'], ['county', '20.00', '1.00'], ['state', '20.00', '2.00'], ['state', '20.00', '2.00'],
    ]);

    // Snapshot tables are immutable.
    await expect(sql`UPDATE pos_sale_tax_lines SET tax_amount=0`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM pos_refund_tax_lines`.execute(database)).rejects.toThrow(/immutable/);

    // Tax liability: net POS tax is state 2.00 and county 1.00 on a 20.00 taxable base. No invoices exist.
    const tax = await inject({ method: 'GET', url: `/api/v1/reports/tax-liability?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(tax.statusCode).toBe(200);
    expect(tax.json()).toMatchObject({ total_tax_collected: '3.00' });
    expect(tax.json().rows).toEqual([
      { jurisdiction_level: 'state', jurisdiction_name: 'CA', rate: '0.100000', taxable_base: '20.00', tax_collected: '2.00', invoice_count: 0, invoice_taxable_base: '0.00', invoice_tax_collected: '0.00', pos_taxable_base: '20.00', pos_tax_collected: '2.00', pos_sale_count: 2 },
      { jurisdiction_level: 'county', jurisdiction_name: 'Test County', rate: '0.050000', taxable_base: '20.00', tax_collected: '1.00', invoice_count: 0, invoice_taxable_base: '0.00', invoice_tax_collected: '0.00', pos_taxable_base: '20.00', pos_tax_collected: '1.00', pos_sale_count: 2 },
    ]);

    // Tax filing forms: RBAC, required valid date range, form data, totals, and print view headers/content.
    const filingUrl = `/api/v1/reports/tax-filings?location_id=${location}&from=2000-01-01&to=2100-01-01`;
    expect((await server.inject({ method: 'GET', url: filingUrl })).statusCode).toBe(401);
    expect((await techInject({ method: 'GET', url: filingUrl })).statusCode).toBe(403);
    expect((await inject({ method: 'GET', url: `/api/v1/reports/tax-filings?location_id=${location}&from=2000-01-01` })).statusCode).toBe(400);
    expect((await inject({ method: 'GET', url: `/api/v1/reports/tax-filings?location_id=${location}&from=bad&to=2100-01-01` })).statusCode).toBe(400);
    expect((await inject({ method: 'GET', url: `/api/v1/reports/tax-filings?location_id=${location}&from=2100-01-01&to=2000-01-01` })).statusCode).toBe(400);
    const filings = await inject({ method: 'GET', url: filingUrl });
    expect(filings.statusCode).toBe(200);
    expect(filings.json()).toMatchObject({ location_id: location, from: '2000-01-01', to: '2100-01-01', form_count: 2, total_tax_collected: '3.00' });
    expect(filings.json().forms).toEqual(tax.json().rows);
    expect(filings.json().note).toContain('not an official government form');
    const printUrl = `/api/v1/reports/tax-filings/print?location_id=${location}&from=2000-01-01&to=2100-01-01`;
    expect((await server.inject({ method: 'GET', url: printUrl })).statusCode).toBe(401);
    expect((await techInject({ method: 'GET', url: printUrl })).statusCode).toBe(403);
    const printRes = await inject({ method: 'GET', url: printUrl });
    expect(printRes.statusCode).toBe(200);
    expect(String(printRes.headers['content-type'])).toBe('text/html; charset=utf-8');
    expect(printRes.headers['content-disposition']).toBe('inline; filename="tax-filing-2000-01-01-2100-01-01.html"');
    expect(printRes.headers['content-security-policy']).toBe(taxFilingCsp);
    expect(printRes.headers['x-content-type-options']).toBe('nosniff');
    expect(printRes.headers['cache-control']).toBe('private, no-store');
    expect(taxFilingCsp).toContain("default-src 'none'");
    expect(taxFilingCsp).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
    const printHtml = printRes.body;
    for (const text of ['@media print', 'Tax Filing Shop', 'TF-123', 'Tax filing footer', 'SALES TAX FILING FORM', 'CA', 'Test County', '20.00', '2.00', '1.00', '3.00', '2000-01-01', '2100-01-01', 'Print tax filing forms', 'not an official government form']) {
      expect(printHtml).toContain(text);
    }
    expect(printHtml).toContain(filings.json().location_name);

    // Empty period forms and HTML escaping for jurisdiction and location names.
    const emptyBranchRes = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Empty Filing Branch', code: 'EMPTYF' } });
    expect(emptyBranchRes.statusCode).toBe(201);
    const emptyBranch: string = emptyBranchRes.json().id;
    const emptyFilings = await inject({ method: 'GET', url: `/api/v1/reports/tax-filings?location_id=${emptyBranch}&from=2026-01-01&to=2026-01-31` });
    expect(emptyFilings.statusCode).toBe(200);
    expect(emptyFilings.json()).toMatchObject({ form_count: 0, forms: [], total_tax_collected: '0.00' });
    const emptyPrint = await inject({ method: 'GET', url: `/api/v1/reports/tax-filings/print?location_id=${emptyBranch}&from=2026-01-01&to=2026-01-31` });
    expect(emptyPrint.statusCode).toBe(200);
    expect(emptyPrint.body).toContain('No tax collected for this period');

    const htmlBranchRes = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Filing <Branch>', code: 'FILHTML', region: '<i>CA</i>' } });
    expect(htmlBranchRes.statusCode).toBe(201);
    const htmlBranch: string = htmlBranchRes.json().id;
    expect((await inject({ method: 'PUT', url: '/api/v1/tax/rules', payload: { location_id: htmlBranch, rules: [
      { level: 'state', name: '<i>CA</i>', rate: '0.1', effective_from: '2020-01-01' },
    ] } })).statusCode).toBe(200);
    const htmlInvoice = await inject({ method: 'POST', url: '/api/v1/invoices', payload: { location_id: htmlBranch, lines: [
      { description: 'HTML tax line', product_type: 'part_bulk', quantity: '1', unit_price: '10.00' },
    ] } });
    expect(htmlInvoice.statusCode).toBe(201);
    expect(htmlInvoice.json().tax_total).toBe('1.00');
    const htmlPrint = await inject({ method: 'GET', url: `/api/v1/reports/tax-filings/print?location_id=${htmlBranch}&from=2000-01-01&to=2100-01-01` });
    expect(htmlPrint.statusCode).toBe(200);
    expect(htmlPrint.body).not.toContain('<i>CA</i>');
    expect(htmlPrint.body).not.toContain('Filing <Branch>');
    expect(htmlPrint.body).toContain('&lt;i&gt;CA&lt;/i&gt;');
    expect(htmlPrint.body).toContain('Filing &lt;Branch&gt;');

    // P&L: 3 belts sold (60.00 ex-tax) minus 2 refunded (40.00 ex-tax) = revenue 20.00. COGS: 15.00 - 10.00 = 5.00.
    const pnl = await inject({ method: 'GET', url: `/api/v1/reports/pnl?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(pnl.statusCode).toBe(200);
    expect(pnl.json()).toMatchObject({
      revenue: '20.00', cogs: '5.00', expenses: '0.00', net: '15.00',
      detail: { pos_gross_sales: '69.00', pos_refunds: '46.00', pos_sales_tax_excluded: '3.00', pos_refund_tax_excluded: '6.00' },
    });

    // Z-report: tax on sales is 6.00 + 3.00 = 9.00; refunds total 46.00.
    const z = await inject({ method: 'GET', url: `/api/v1/pos/sessions/${sessionId}/z-report` });
    expect(z.statusCode).toBe(200);
    expect(z.json()).toMatchObject({ sales_count: 2, gross_sales: '69.00', tax_amount: '9.00', refunds: '46.00' });
  });
});
