import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InjectOptions } from 'light-my-request';
import pg from 'pg';
import type { Kysely } from 'kysely';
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
const databaseName = `balance_report_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'balance-report-test-password';

describe('balance sheet report', () => {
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
    await createFirstAdmin(db, 'Balance Report Admin', 'balance-report-admin@example.test', password);
    app = await buildApp(db);
  });
  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          for (let i = 0; i < 52; i++) await migrate(db, 'down');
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

  it('builds assets, liabilities, equity, and the check line from the opening amounts and existing reports', async () => {
    if (!app || !db) throw new Error('Balance sheet report test setup failed');
    const server = app;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'balance-report-admin@example.test', password } });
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
    for (const [name, email, role] of [['Balance Manager', 'balance-report-manager@example.test', 'Manager'], ['Balance Counter', 'balance-report-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('balance-report-manager@example.test');
    const counterInject = await loginAs('balance-report-counter@example.test');
    const reportUrl = (asOf?: string) => `/api/v1/reports/balance-sheet?location_id=${location}${asOf ? `&as_of=${asOf}` : ''}`;

    // No opening amounts and no activity: every line is zero and the report is still returned.
    const empty = await managerInject({ method: 'GET', url: reportUrl('2026-12-31') });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({
      location_id: location, as_of: '2026-12-31', opening_as_of: null,
      opening_cash: '0.00', pos_cash_sales: '0.00', pos_cash_refunds: '0.00', cash: '0.00',
      invoice_receivables: '0.00', inventory: '0.00', fixed_assets: '0.00', bank_balances: '0.00', total_assets: '0.00',
      store_credit: '0.00', customer_deposits: '0.00', total_liabilities: '0.00',
      owner_contributions: '0.00', owner_draws: '0.00', opening_owner_equity: '0.00', owner_equity: '0.00',
      sales_tax_collected: '0.00', sales_tax_remitted: '0.00', sales_tax_owed: '0.00',
      vendor_bills_total: '0.00', vendor_bill_payments: '0.00', accounts_payable: '0.00', check: '0.00',
    });
    expect(empty.json().notes.length).toBeGreaterThan(0);

    // A contribution before any opening exists is recorded, then excluded once the opening date covers it.
    const movementsUrl = `/api/v1/reports/balance-sheet-owner-movements?location_id=${location}`;
    const preOpening = await managerInject({ method: 'POST', url: movementsUrl,
      payload: { movement_date: '2025-12-15', kind: 'contribution', amount: '999.00', note: 'Before opening' } });
    expect(preOpening.statusCode).toBe(201);

    // Opening amounts at 2026-01-01: cash 100.00, owner equity -40.00.
    expect((await managerInject({ method: 'PUT', url: `/api/v1/reports/balance-sheet-openings?location_id=${location}`,
      payload: { as_of: '2026-01-01', cash_amount: '100.00', owner_equity_amount: '-40.00' } })).statusCode).toBe(200);
    expect((await managerInject({ method: 'POST', url: movementsUrl,
      payload: { movement_date: '2025-12-20', kind: 'draw', amount: '1.00' } })).statusCode).toBe(400);

    // Owner movements included as of 2026-12-31: contribution 30.00, draw 10.00.
    // A voided contribution and a later contribution are recorded but excluded.
    const contributed = await managerInject({ method: 'POST', url: movementsUrl,
      payload: { movement_date: '2026-03-01', kind: 'contribution', amount: '30.00', note: 'Owner money in' } });
    expect(contributed.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: movementsUrl,
      payload: { movement_date: '2026-04-01', kind: 'draw', amount: '10.00' } })).statusCode).toBe(201);
    const voidedMovement = await managerInject({ method: 'POST', url: movementsUrl,
      payload: { movement_date: '2026-05-01', kind: 'contribution', amount: '7.00' } });
    expect(voidedMovement.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/balance-sheet-owner-movements/${voidedMovement.json().id}/void`,
      payload: { reason: 'Wrong amount' } })).statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: movementsUrl,
      payload: { movement_date: '2027-01-05', kind: 'contribution', amount: '5.00' } })).statusCode).toBe(201);

    // Inventory: 10 bulk units at cost 5.00.
    const product = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'BS-BELT', name: 'Balance belt', product_type: 'part_bulk', default_sale_price: '20.00', default_cost: '5.0000' } });
    expect(product.statusCode).toBe(201);
    const productId: string = product.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: { location_id: location, product_id: productId, quantity: '10', unit_cost: '5.0000', reason: 'opening' } })).statusCode).toBe(201);

    // POS: open a register with a 200.00 float (not added again), sell 2 units for 40.00 cash, refund 1 unit for 20.00 cash.
    const register = await managerInject({ method: 'POST', url: '/api/v1/pos/registers', payload: { location_id: location, code: 'BS1', name: 'Balance register' } });
    expect(register.statusCode).toBe(201);
    const session = await managerInject({ method: 'POST', url: '/api/v1/pos/sessions', payload: { location_id: location, register_id: register.json().id, opening_cash: '200.00' } });
    expect(session.statusCode).toBe(201);
    const sessionId: string = session.json().id;
    const sold = await managerInject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: productId, quantity: '2', unit_price: '20.00' }], tenders: [{ type: 'cash', amount: '40.00' }] } });
    expect(sold.statusCode).toBe(201);
    const refund = await managerInject({ method: 'POST', url: `/api/v1/pos/sales/${sold.json().id}/refunds`, payload: { session_id: sessionId, lines: [{ sale_line_id: sold.json().lines[0].id, quantity: '1', disposition: 'restock', amount: '20.00' }], tender: { type: 'cash', amount: '20.00' } } });
    expect(refund.statusCode).toBe(201);

    // Invoice: 100.00 unpaid, and a 30.00 customer deposit held for future invoices.
    const customer = await managerInject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: location, type: 'individual', display_name: 'Balance customer' } });
    expect(customer.statusCode).toBe(201);
    const invoice = await managerInject({ method: 'POST', url: '/api/v1/invoices', payload: { location_id: location, customer_id: customer.json().id, apply_deposits: false, lines: [{ description: 'Repair service', quantity: '1', unit_price: '100.00', unit_cost: '40.0000', product_type: 'part_bulk' }] } });
    expect(invoice.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: '/api/v1/invoice-deposits', payload: { location_id: location, customer_id: customer.json().id, amount: '30.00', method: 'cash' } })).statusCode).toBe(201);

    // Sales tax: 10% state rule added after the earlier sales. A new 50.00 invoice adds 5.00 tax.
    expect((await inject({ method: 'PUT', url: `/api/v1/locations/${location}`, payload: { region: 'CA', county: 'Tax County', city: 'Tax City' } })).statusCode).toBe(200);
    expect((await inject({ method: 'PUT', url: '/api/v1/tax/rules', payload: { location_id: location, rules: [
      { level: 'state', name: 'CA', rate: '0.10', effective_from: '2020-01-01' },
    ] } })).statusCode).toBe(200);
    const taxedInvoice = await managerInject({ method: 'POST', url: '/api/v1/invoices', payload: { location_id: location, customer_id: customer.json().id, apply_deposits: false, lines: [{ description: 'Taxed repair', quantity: '1', unit_price: '50.00', unit_cost: '0.0000', product_type: 'part_bulk' }] } });
    expect(taxedInvoice.statusCode).toBe(201);
    expect(taxedInvoice.json()).toMatchObject({ tax_total: '5.00', total: '55.00' });

    // Sales tax remittances included as of 2026-12-31: state payment 2.00. A voided payment and a later payment are excluded.
    const remittancesUrl = `/api/v1/reports/sales-tax-remittances?location_id=${location}`;
    expect((await managerInject({ method: 'POST', url: remittancesUrl,
      payload: { remittance_date: '2026-06-01', jurisdiction_level: 'state', jurisdiction_name: 'CA', amount: '2.00', note: 'Partial payment' } })).statusCode).toBe(201);
    const voidedRemittance = await managerInject({ method: 'POST', url: remittancesUrl,
      payload: { remittance_date: '2026-06-02', jurisdiction_level: 'state', jurisdiction_name: 'CA', amount: '1.00' } });
    expect(voidedRemittance.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/sales-tax-remittances/${voidedRemittance.json().id}/void`,
      payload: { reason: 'Wrong amount' } })).statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: remittancesUrl,
      payload: { remittance_date: '2027-01-05', jurisdiction_level: 'state', jurisdiction_name: 'CA', amount: '1.00' } })).statusCode).toBe(201);

    // Vendor bills: included as of 2026-12-31 are a 25.00 bill with a 10.00 payment (15.00) and an 8.00 bill with a 2027 payment (8.00).
    // A voided bill, a bill dated after the as-of date, and a payment dated after the as-of date are excluded.
    const vendor = await inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'Supply Co' } });
    expect(vendor.statusCode).toBe(201);
    const vendorId: string = vendor.json().id;
    const billsUrl = `/api/v1/reports/vendor-bills?location_id=${location}`;
    const paymentsUrl = `/api/v1/reports/vendor-bill-payments?location_id=${location}`;
    const paidBill = await managerInject({ method: 'POST', url: billsUrl, payload: { bill_date: '2026-07-01', vendor_id: vendorId, amount: '25.00', note: 'Parts' } });
    expect(paidBill.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: paymentsUrl, payload: { bill_id: paidBill.json().id, payment_date: '2026-07-15', amount: '10.00' } })).statusCode).toBe(201);
    const voidedBill = await managerInject({ method: 'POST', url: billsUrl, payload: { bill_date: '2026-07-05', vendor_id: vendorId, amount: '4.00' } });
    expect(voidedBill.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/vendor-bills/${voidedBill.json().id}/void`, payload: { reason: 'Entered twice' } })).statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: billsUrl, payload: { bill_date: '2027-01-05', vendor_id: vendorId, amount: '6.00' } })).statusCode).toBe(201);
    const laterPayBill = await managerInject({ method: 'POST', url: billsUrl, payload: { bill_date: '2026-08-01', vendor_id: vendorId, amount: '8.00' } });
    expect(laterPayBill.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: paymentsUrl, payload: { bill_id: laterPayBill.json().id, payment_date: '2027-01-05', amount: '8.00' } })).statusCode).toBe(201);

    // Fixed assets: included as of 2026-12-31 is a 200.00 asset acquired 2026-04-01. A voided asset and a later asset are excluded.
    const assetsUrl = `/api/v1/reports/fixed-assets?location_id=${location}`;
    expect((await managerInject({ method: 'POST', url: assetsUrl,
      payload: { acquired_date: '2026-04-01', name: 'Diagnostic bench', asset_tag: 'BENCH-1', cost: '200.00', note: 'Shop bench' } })).statusCode).toBe(201);
    const voidedAsset = await managerInject({ method: 'POST', url: assetsUrl, payload: { acquired_date: '2026-04-02', name: 'Old tester', cost: '50.00' } });
    expect(voidedAsset.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/fixed-assets/${voidedAsset.json().id}/void`,
      payload: { reason: 'Scrapped' } })).statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: assetsUrl, payload: { acquired_date: '2027-01-05', name: 'Future shelf', cost: '30.00' } })).statusCode).toBe(201);

    // Bank balances: for checking, the latest statement on or before 2026-12-31 is 450.00 on 2026-09-30.
    // An earlier 300.00 statement, a voided statement, and a 2027 statement are excluded. Savings has only a 2027 statement, so it counts as zero.
    const bankAccountsUrl = `/api/v1/reports/bank-accounts?location_id=${location}`;
    const reconciliationsUrl = `/api/v1/reports/bank-reconciliations?location_id=${location}`;
    const checking = await managerInject({ method: 'POST', url: bankAccountsUrl, payload: { name: 'Main checking', account_reference: '4821' } });
    expect(checking.statusCode).toBe(201);
    const checkingId: string = checking.json().id;
    const savings = await managerInject({ method: 'POST', url: bankAccountsUrl, payload: { name: 'Savings' } });
    expect(savings.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: reconciliationsUrl, payload: { account_id: checkingId, reconciliation_date: '2026-05-31', statement_balance: '300.00' } })).statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: reconciliationsUrl, payload: { account_id: checkingId, reconciliation_date: '2026-09-30', statement_balance: '450.00', note: 'September statement' } })).statusCode).toBe(201);
    const voidedStatement = await managerInject({ method: 'POST', url: reconciliationsUrl, payload: { account_id: checkingId, reconciliation_date: '2026-10-31', statement_balance: '999.00' } });
    expect(voidedStatement.statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: `/api/v1/reports/bank-reconciliations/${voidedStatement.json().id}/void`, payload: { reason: 'Wrong account' } })).statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: reconciliationsUrl, payload: { account_id: checkingId, reconciliation_date: '2027-01-05', statement_balance: '100.00' } })).statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: reconciliationsUrl, payload: { account_id: savings.json().id, reconciliation_date: '2027-01-05', statement_balance: '50.00' } })).statusCode).toBe(201);

    // Known dataset as of 2026-12-31:
    // Cash = 100.00 opening + 40.00 POS cash sales - 20.00 POS cash refunds + 30.00 contributions - 10.00 draws = 140.00.
    // Inventory = 9 units at 5.00 = 45.00. Receivables = 100.00 + 55.00 taxed invoice = 155.00. Fixed assets = 200.00. Bank balances = 450.00.
    // Sales tax collected = 5.00, remitted = 2.00, owed = 3.00.
    // Vendor bills = 25.00 + 8.00 = 33.00, bill payments = 10.00, accounts payable = 23.00.
    // Liabilities = 30.00 deposits + 3.00 tax owed + 23.00 accounts payable = 56.00.
    // Equity = -40.00 opening + 30.00 contributions - 10.00 draws = -20.00.
    // Total assets = 140.00 + 155.00 + 45.00 + 200.00 + 450.00 = 990.00. Check = 990.00 - 56.00 - (-20.00) = 954.00.
    const report = await managerInject({ method: 'GET', url: reportUrl('2026-12-31') });
    expect(report.statusCode).toBe(200);
    expect(report.json()).toMatchObject({
      location_id: location, as_of: '2026-12-31', opening_as_of: '2026-01-01',
      opening_cash: '100.00', pos_cash_sales: '40.00', pos_cash_refunds: '20.00',
      owner_contributions: '30.00', owner_draws: '10.00', cash: '140.00',
      invoice_receivables: '155.00', inventory: '45.00', fixed_assets: '200.00', bank_balances: '450.00', total_assets: '990.00',
      store_credit: '0.00', customer_deposits: '30.00',
      sales_tax_collected: '5.00', sales_tax_remitted: '2.00', sales_tax_owed: '3.00',
      vendor_bills_total: '33.00', vendor_bill_payments: '10.00', accounts_payable: '23.00', total_liabilities: '56.00',
      opening_owner_equity: '-40.00', owner_equity: '-20.00', check: '954.00',
    });
    expect(report.json().notes.join(' ')).toContain('not a complete balance sheet');
    expect(report.json().notes.join(' ')).toContain('contributions');
    expect(report.json().notes.join(' ')).toContain('Sales tax owed');
    expect(report.json().notes.join(' ')).toContain('Accounts payable');
    expect(report.json().notes.join(' ')).toContain('Fixed assets');
    expect(report.json().notes.join(' ')).toContain('Bank balances');

    // The as-of date cannot be before the opening date, and the default date is today.
    expect((await managerInject({ method: 'GET', url: reportUrl('2025-12-31') })).statusCode).toBe(400);
    const today = await managerInject({ method: 'GET', url: reportUrl() });
    expect(today.statusCode).toBe(200);
    expect(today.json().opening_as_of).toBe('2026-01-01');

    // CSV: metadata, sections, totals, and notes.
    const csv = await managerInject({ method: 'GET', url: `/api/v1/reports/balance-sheet.csv?location_id=${location}&as_of=2026-12-31` });
    expect(csv.statusCode).toBe(200);
    expect(String(csv.headers['content-type'])).toContain('text/csv');
    expect(String(csv.headers['content-disposition'])).toContain('balance-sheet.csv');
    const csvText = csv.body;
    expect(csvText).toContain('report,location_id,' + location);
    expect(csvText).toContain('report,as_of,2026-12-31');
    expect(csvText).toContain('assets,owner_contributions,30.00');
    expect(csvText).toContain('assets,owner_draws,10.00');
    expect(csvText).toContain('assets,cash,140.00');
    expect(csvText).toContain('assets,fixed_assets,200.00');
    expect(csvText).toContain('assets,bank_balances,450.00');
    expect(csvText).toContain('assets,total_assets,990.00');
    expect(csvText).toContain('tax,sales_tax_collected,5.00');
    expect(csvText).toContain('tax,sales_tax_remitted,2.00');
    expect(csvText).toContain('tax,sales_tax_owed,3.00');
    expect(csvText).toContain('liabilities,sales_tax_owed,3.00');
    expect(csvText).toContain('liabilities,vendor_bills_total,33.00');
    expect(csvText).toContain('liabilities,vendor_bill_payments,10.00');
    expect(csvText).toContain('liabilities,accounts_payable,23.00');
    expect(csvText).toContain('liabilities,total_liabilities,56.00');
    expect(csvText).toContain('equity,opening_owner_equity,-40.00');
    expect(csvText).toContain('equity,owner_equity,-20.00');
    expect(csvText).toContain('check,assets_minus_liabilities_minus_equity,954.00');
    expect(csvText).toContain('note,,');

    // PDF: white-label document with the report filename.
    const pdf = await managerInject({ method: 'GET', url: `/api/v1/reports/balance-sheet.pdf?location_id=${location}&as_of=2026-12-31` });
    expect(pdf.statusCode).toBe(200);
    expect(String(pdf.headers['content-type'])).toContain('application/pdf');
    expect(String(pdf.headers['content-disposition'])).toContain('balance-sheet-2026-12-31.pdf');
    expect(pdf.rawPayload.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    // Access: reports.read is required, sign-in is required, and unknown locations are rejected.
    expect((await counterInject({ method: 'GET', url: reportUrl('2026-12-31') })).statusCode).toBe(403);
    expect((await counterInject({ method: 'GET', url: `/api/v1/reports/balance-sheet.csv?location_id=${location}&as_of=2026-12-31` })).statusCode).toBe(403);
    const anonymous = await server.inject({ method: 'GET', url: reportUrl('2026-12-31') });
    expect(anonymous.statusCode).toBe(401);
    expect((await inject({ method: 'GET', url: '/api/v1/reports/balance-sheet?location_id=00000000-0000-4000-8000-000000000000&as_of=2026-12-31' })).statusCode).toBe(404);
  });
});
