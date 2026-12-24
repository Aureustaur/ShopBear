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
const databaseName = `expense_receipts_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'receipt-test-password';

describe('expense receipts and CSV report exports', () => {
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
    await createFirstAdmin(db, 'Receipt Admin', 'receipt-admin@example.test', password);
    app = await buildApp(db);
  });

  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          for (let i = 0; i < 20; i++) {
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

  it('uploads and downloads expense receipts and exports P&L and tax CSVs', async () => {
    if (!app || !db) throw new Error('Receipt test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'receipt-admin@example.test', password } });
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
    for (const [name, email, role] of [['Receipt Manager', 'receipt-manager@example.test', 'Manager'], ['Receipt Tech', 'receipt-tech@example.test', 'Tech'], ['Receipt Counter', 'receipt-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('receipt-manager@example.test');
    const techInject = await loginAs('receipt-tech@example.test');
    const counterInject = await loginAs('receipt-counter@example.test');

    const branchRes = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'CSV Branch', code: 'CSVB' } });
    expect(branchRes.statusCode).toBe(201);
    const branch: string = branchRes.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Branch Counter', email: 'branch-counter@example.test', password, role: 'Counter', location_id: branch } })).statusCode).toBe(201);
    const branchCounterInject = await loginAs('branch-counter@example.test');

    // Expenses: one active bill and one voided rent row.
    const expenseRes = await counterInject({ method: 'POST', url: '/api/v1/expenses', payload: { location_id: location, expense_date: '2026-12-10', category: 'utilities', description: 'Power bill', amount: '30.00' } });
    expect(expenseRes.statusCode).toBe(201);
    expect(expenseRes.json().receipt_count).toBe(0);
    const expenseId: string = expenseRes.json().id;
    const voidedExpense = await managerInject({ method: 'POST', url: '/api/v1/expenses', payload: { location_id: location, expense_date: '2026-12-11', category: 'rent', description: 'Rent test', amount: '500.00' } });
    expect(voidedExpense.statusCode).toBe(201);
    const voidedExpenseId: string = voidedExpense.json().id;
    expect((await managerInject({ method: 'POST', url: `/api/v1/expenses/${voidedExpenseId}/void`, payload: { reason: 'Entered twice' } })).statusCode).toBe(201);

    // Receipt RBAC: listing/downloading needs expenses.read; uploading needs expenses.write; location scoped.
    expect((await server.inject({ method: 'GET', url: `/api/v1/expenses/${expenseId}/receipts` })).statusCode).toBe(401);
    expect((await techInject({ method: 'GET', url: `/api/v1/expenses/${expenseId}/receipts` })).statusCode).toBe(403);
    expect((await branchCounterInject({ method: 'GET', url: `/api/v1/expenses/${expenseId}/receipts` })).statusCode).toBe(403);
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('fake-png-receipt')]);
    const pngBody = { filename: 'power-bill.png', mime_type: 'image/png', data_base64: png.toString('base64') };
    expect((await techInject({ method: 'POST', url: `/api/v1/expenses/${expenseId}/receipts`, payload: pngBody })).statusCode).toBe(403);
    expect((await branchCounterInject({ method: 'POST', url: `/api/v1/expenses/${expenseId}/receipts`, payload: pngBody })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: '/api/v1/expenses/00000000-0000-4000-8000-000000000000/receipts', payload: pngBody })).statusCode).toBe(404);
    const emptyList = await counterInject({ method: 'GET', url: `/api/v1/expenses/${expenseId}/receipts` });
    expect(emptyList.statusCode).toBe(200);
    expect(emptyList.json()).toEqual([]);

    // Upload a PNG receipt and a PDF receipt.
    const pngUpload = await counterInject({ method: 'POST', url: `/api/v1/expenses/${expenseId}/receipts`, payload: pngBody });
    expect(pngUpload.statusCode).toBe(201);
    expect(pngUpload.json()).toMatchObject({
      expense_id: expenseId, location_id: location, filename: 'power-bill.png', mime_type: 'image/png', byte_size: png.length,
    });
    expect(pngUpload.json().created_at).toBeTypeOf('string');
    expect(pngUpload.json().uploaded_by).toBeTypeOf('string');
    const pngReceiptId: string = pngUpload.json().id;
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'ascii');
    const pdfUpload = await managerInject({
      method: 'POST', url: `/api/v1/expenses/${expenseId}/receipts`,
      payload: { filename: 'power-bill.pdf', mime_type: 'application/pdf', data_base64: pdf.toString('base64') },
    });
    expect(pdfUpload.statusCode).toBe(201);
    expect(pdfUpload.json()).toMatchObject({ filename: 'power-bill.pdf', mime_type: 'application/pdf', byte_size: pdf.length });
    const pdfReceiptId: string = pdfUpload.json().id;

    const receipts = await counterInject({ method: 'GET', url: `/api/v1/expenses/${expenseId}/receipts` });
    expect(receipts.statusCode).toBe(200);
    expect(receipts.json()).toHaveLength(2);
    expect(receipts.json().map((row: { filename: string }) => row.filename)).toEqual(expect.arrayContaining(['power-bill.png', 'power-bill.pdf']));

    // Download content with safe headers.
    const pdfContent = await counterInject({ method: 'GET', url: `/api/v1/expense-receipts/${pdfReceiptId}/content` });
    expect(pdfContent.statusCode).toBe(200);
    expect(String(pdfContent.headers['content-type'])).toBe('application/pdf');
    expect(pdfContent.headers['content-disposition']).toBe(`attachment; filename="receipt-${pdfReceiptId}.pdf"`);
    expect(pdfContent.headers['x-content-type-options']).toBe('nosniff');
    expect(String(pdfContent.headers['content-security-policy'])).toContain('sandbox');
    expect(pdfContent.headers['cache-control']).toBe('private, no-store');
    expect(pdfContent.rawPayload.equals(pdf)).toBe(true);
    const pngContent = await counterInject({ method: 'GET', url: `/api/v1/expense-receipts/${pngReceiptId}/content` });
    expect(pngContent.statusCode).toBe(200);
    expect(String(pngContent.headers['content-type'])).toBe('image/png');
    expect(pngContent.headers['content-disposition']).toBe(`attachment; filename="receipt-${pngReceiptId}.png"`);
    expect(pngContent.rawPayload.equals(png)).toBe(true);
    expect((await server.inject({ method: 'GET', url: `/api/v1/expense-receipts/${pngReceiptId}/content` })).statusCode).toBe(401);
    expect((await techInject({ method: 'GET', url: `/api/v1/expense-receipts/${pngReceiptId}/content` })).statusCode).toBe(403);
    expect((await branchCounterInject({ method: 'GET', url: `/api/v1/expense-receipts/${pngReceiptId}/content` })).statusCode).toBe(403);
    expect((await counterInject({ method: 'GET', url: '/api/v1/expense-receipts/00000000-0000-4000-8000-000000000000/content' })).statusCode).toBe(404);

    // Validation: wrong file type, bad base64, bad file name, oversize, and voided expenses.
    const uploadPayload = (body: Record<string, unknown>) => counterInject({ method: 'POST', url: `/api/v1/expenses/${expenseId}/receipts`, payload: body });
    expect((await uploadPayload({ filename: 'fake.pdf', mime_type: 'application/pdf', data_base64: png.toString('base64') })).statusCode).toBe(400);
    expect((await uploadPayload({ filename: 'note.png', mime_type: 'image/png', data_base64: Buffer.from('plain text').toString('base64') })).statusCode).toBe(400);
    expect((await uploadPayload({ filename: 'bad.png', mime_type: 'image/png', data_base64: 'not base64!' })).statusCode).toBe(400);
    expect((await uploadPayload({ filename: 'bad\nname.png', mime_type: 'image/png', data_base64: png.toString('base64') })).statusCode).toBe(400);
    expect((await uploadPayload({ filename: 'big.png', mime_type: 'image/png', data_base64: Buffer.alloc(2097153, 0x41).toString('base64') })).statusCode).toBe(400);
    const voidedUpload = await counterInject({
      method: 'POST', url: `/api/v1/expenses/${voidedExpenseId}/receipts`,
      payload: { filename: 'rent.png', mime_type: 'image/png', data_base64: png.toString('base64') },
    });
    expect(voidedUpload.statusCode).toBe(409);

    // Expense list shows receipt counts; receipts and media assets are stored in the expense location.
    const listed = await counterInject({ method: 'GET', url: `/api/v1/expenses?location_id=${location}` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().find((row: { id: string }) => row.id === expenseId)).toMatchObject({ receipt_count: 2 });
    expect(listed.json().find((row: { id: string }) => row.id === voidedExpenseId)).toMatchObject({ receipt_count: 0 });
    const mediaRows = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM media_assets WHERE kind='expense_receipt' AND location_id=${location}`.execute(database)).rows[0]?.n;
    expect(mediaRows).toBe(2);
    const auditCount = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='expense.receipt.create'`.execute(database)).rows[0]?.n;
    expect(auditCount).toBe(2);
    await expect(sql`UPDATE expense_receipts SET location_id=location_id WHERE id=${pngReceiptId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM expense_receipts WHERE id=${pngReceiptId}`.execute(database)).rejects.toThrow(/immutable/);

    // P&L CSV: summary, detail, and expense category rows with RBAC.
    expect((await server.inject({ method: 'GET', url: `/api/v1/reports/pnl.csv?location_id=${location}` })).statusCode).toBe(401);
    expect((await counterInject({ method: 'GET', url: `/api/v1/reports/pnl.csv?location_id=${location}` })).statusCode).toBe(403);
    expect((await techInject({ method: 'GET', url: `/api/v1/reports/pnl.csv?location_id=${location}` })).statusCode).toBe(403);
    const pnlCsvRes = await managerInject({ method: 'GET', url: `/api/v1/reports/pnl.csv?location_id=${location}&from=2000-01-01&to=2100-01-01` });
    expect(pnlCsvRes.statusCode).toBe(200);
    expect(String(pnlCsvRes.headers['content-type'])).toContain('text/csv');
    expect(pnlCsvRes.headers['content-disposition']).toBe('attachment; filename="pnl.csv"');
    const pnlLines = pnlCsvRes.body.split('\n');
    expect(pnlLines[0]).toBe('section,key,value,count');
    for (const line of [
      `report,location_id,${location},`, 'report,from,2000-01-01,', 'report,to,2100-01-01,',
      'summary,revenue,0.00,', 'summary,cogs,0.00,', 'summary,expenses,30.00,', 'summary,net,-30.00,',
      'detail,pos_gross_sales,0.00,', 'detail,invoice_payments_received,0.00,', 'expense_category,utilities,30.00,1',
    ]) expect(pnlLines).toContain(line);
    expect(pnlLines.some(line => line.includes('rent'))).toBe(false);
    expect((await managerInject({ method: 'GET', url: `/api/v1/reports/pnl.csv?location_id=${location}&from=2026-13-40` })).statusCode).toBe(400);

    // Tax CSV with a jurisdiction name that has a formula prefix, a comma, and a quote.
    const taxBranchRes = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Tax CSV Branch', code: 'TAXCSV', region: '=CA, "North"' } });
    expect(taxBranchRes.statusCode).toBe(201);
    const taxBranch: string = taxBranchRes.json().id;
    const rules = await inject({ method: 'PUT', url: '/api/v1/tax/rules', payload: { location_id: taxBranch, rules: [
      { level: 'state', name: '=CA, "North"', rate: '0.1', effective_from: '2026-01-01' },
    ] } });
    expect(rules.statusCode).toBe(200);
    const product = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'CSV-PART', name: 'CSV part', product_type: 'part_bulk', default_sale_price: '100.00', default_cost: '40.0000' } });
    expect(product.statusCode).toBe(201);
    const taxInvoice = await inject({ method: 'POST', url: '/api/v1/invoices', payload: { location_id: taxBranch, lines: [{ product_id: product.json().id, quantity: '1', unit_price: '100.00' }] } });
    expect(taxInvoice.statusCode).toBe(201);
    expect(taxInvoice.json().tax_total).toBe('10.00');

    expect((await counterInject({ method: 'GET', url: `/api/v1/reports/tax-liability.csv?location_id=${location}` })).statusCode).toBe(403);
    expect((await managerInject({ method: 'GET', url: `/api/v1/reports/tax-liability.csv?location_id=${taxBranch}` })).statusCode).toBe(403);
    const taxCsvRes = await inject({ method: 'GET', url: `/api/v1/reports/tax-liability.csv?location_id=${taxBranch}&from=2000-01-01&to=2100-01-01` });
    expect(taxCsvRes.statusCode).toBe(200);
    expect(String(taxCsvRes.headers['content-type'])).toContain('text/csv');
    expect(taxCsvRes.headers['content-disposition']).toBe('attachment; filename="tax-liability.csv"');
    const taxLines = taxCsvRes.body.split('\n');
    expect(taxLines[0]).toBe('jurisdiction_level,jurisdiction_name,rate,taxable_base,tax_collected,invoice_count,invoice_taxable_base,invoice_tax_collected,pos_taxable_base,pos_tax_collected,pos_sale_count');
    expect(taxLines).toContain('state,"\'=CA, ""North""",0.100000,100.00,10.00,1,100.00,10.00,0.00,0.00,0');
    expect(taxLines[taxLines.length - 2]).toBe('TOTAL,,,100.00,10.00,,,,,,');
    expect((await inject({ method: 'GET', url: `/api/v1/reports/tax-liability.csv?location_id=${taxBranch}&from=bad` })).statusCode).toBe(400);
  }, 60_000);
});
