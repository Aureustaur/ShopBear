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
import { postAllLedgerPostings, startLedgerPostingScheduler } from '../src/ledger.js';

// Each test file uses its own database on the dedicated test server.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `ledger_postings_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
const password = 'ledger-postings-test-password';
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;

describe('automatic ledger postings and trial balance', () => {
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
    await createFirstAdmin(db, 'Ledger Admin', 'ledger-admin@example.test', password);
    app = await buildApp(db);
  });

  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) await db.destroy();
    } finally {
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('posts recorded system transactions, skips closed dates, imports opening balances, and reports a balanced trial balance', async () => {
    if (!app || !db) throw new Error('Ledger postings test setup failed');
    const server = app;
    const database = db;
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const cookie = String(response.headers['set-cookie']).split(';')[0];
      return { response, inject: (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } }) };
    };
    const admin = await loginAs('ledger-admin@example.test');
    const adminId = (await sql<{ id: string }>`SELECT id FROM users WHERE email='ledger-admin@example.test'`.execute(database)).rows[0]?.id;
    const location: string = admin.response.json().active_location_id;
    const org = (await sql<{ organization_id: string }>`SELECT organization_id FROM locations WHERE id=${location}`.execute(database)).rows[0]?.organization_id;
    if (!adminId || !org) throw new Error('Missing seeded admin or organization');

    const branchResponse = await admin.inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Ledger branch', code: 'LDG' } });
    expect(branchResponse.statusCode).toBe(201);
    const branch: string = branchResponse.json().id;
    for (const [email, role, home] of [
      ['ledger-manager@example.test', 'Manager', location],
      ['ledger-counter@example.test', 'Counter', location],
      ['ledger-branch@example.test', 'Manager', branch],
    ] as const) {
      expect((await admin.inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: email, email, password, role, location_id: home } })).statusCode).toBe(201);
    }
    const manager = await loginAs('ledger-manager@example.test');
    const counter = await loginAs('ledger-counter@example.test');
    const branchManager = await loginAs('ledger-branch@example.test');

    // Fixtures for several recorded source types. Midday UTC timestamps keep dates stable in session time zones.
    const product = (await sql<{ id: string }>`INSERT INTO products(organization_id, sku, name, product_type, default_sale_price, default_cost)
      VALUES (${org}, 'LDG-1', 'Ledger widget', 'part_bulk', 10, 4) RETURNING id`.execute(database)).rows[0];
    if (!product) throw new Error('Product missing');
    const register = (await sql<{ id: string }>`INSERT INTO pos_registers(organization_id, location_id, code, name)
      VALUES (${org}, ${location}, 'LDG1', 'Ledger register') RETURNING id`.execute(database)).rows[0];
    if (!register) throw new Error('Register missing');
    const session = (await sql<{ id: string }>`INSERT INTO pos_sessions(organization_id, location_id, register_id, status, opening_cash, opened_by)
      VALUES (${org}, ${location}, ${register.id}, 'open', 0, ${adminId}) RETURNING id`.execute(database)).rows[0];
    if (!session) throw new Error('Session missing');

    // Locked sale (2026-03-10): 100.00 + 10.00 tax, cash 60.00 and card 50.00, cost 40.00.
    const sale1 = (await sql<{ id: string }>`INSERT INTO pos_sales(organization_id, location_id, session_id, subtotal, tax_amount, total, change_due, created_by, created_at)
      VALUES (${org}, ${location}, ${session.id}, 100.00, 10.00, 110.00, 0, ${adminId}, '2026-03-10 12:00:00+00') RETURNING id`.execute(database)).rows[0];
    if (!sale1) throw new Error('Sale 1 missing');
    await sql`INSERT INTO pos_sale_lines(organization_id, location_id, sale_id, product_id, sku, description, quantity, unit_price, unit_cost, line_total, taxable, tax_amount)
      VALUES (${org}, ${location}, ${sale1.id}, ${product.id}, 'LDG-1', 'Ledger widget', 10, 10, 4, 100.00, true, 10.00)`.execute(database);
    await sql`INSERT INTO pos_payments(organization_id, location_id, session_id, sale_id, tender_type, amount)
      VALUES (${org}, ${location}, ${session.id}, ${sale1.id}, 'cash', 60.00), (${org}, ${location}, ${session.id}, ${sale1.id}, 'card', 50.00)`.execute(database);
    const sale1Line = (await sql<{ id: string }>`SELECT id FROM pos_sale_lines WHERE sale_id=${sale1.id}`.execute(database)).rows[0];
    if (!sale1Line) throw new Error('Sale line missing');

    // Open sale (2026-03-20): 50.00 + 5.00 tax, card 55.00, cost 20.00.
    const sale2 = (await sql<{ id: string }>`INSERT INTO pos_sales(organization_id, location_id, session_id, subtotal, tax_amount, total, change_due, created_by, created_at)
      VALUES (${org}, ${location}, ${session.id}, 50.00, 5.00, 55.00, 0, ${adminId}, '2026-03-20 12:00:00+00') RETURNING id`.execute(database)).rows[0];
    if (!sale2) throw new Error('Sale 2 missing');
    await sql`INSERT INTO pos_sale_lines(organization_id, location_id, sale_id, product_id, sku, description, quantity, unit_price, unit_cost, line_total, taxable, tax_amount)
      VALUES (${org}, ${location}, ${sale2.id}, ${product.id}, 'LDG-1', 'Ledger widget', 5, 10, 4, 50.00, true, 5.00)`.execute(database);
    await sql`INSERT INTO pos_payments(organization_id, location_id, session_id, sale_id, tender_type, amount, card_reference)
      VALUES (${org}, ${location}, ${session.id}, ${sale2.id}, 'card', 55.00, 'CARD-1')`.execute(database);

    // Open refund (2026-03-22): 20.00 base + 2.00 tax = 22.00 cash; two restocked units at cost 4.00 each.
    const refund = (await sql<{ id: string }>`INSERT INTO pos_refunds(organization_id, location_id, session_id, sale_id, total, tax_amount, created_by, created_at)
      VALUES (${org}, ${location}, ${session.id}, ${sale1.id}, 22.00, 2.00, ${adminId}, '2026-03-22 12:00:00+00') RETURNING id`.execute(database)).rows[0];
    if (!refund) throw new Error('Refund missing');
    await sql`INSERT INTO pos_refund_lines(organization_id, location_id, refund_id, sale_line_id, product_id, quantity, amount, tax_amount, disposition)
      VALUES (${org}, ${location}, ${refund.id}, ${sale1Line.id}, ${product.id}, 2, 20.00, 2.00, 'restock')`.execute(database);
    await sql`INSERT INTO pos_payments(organization_id, location_id, session_id, refund_id, tender_type, amount)
      VALUES (${org}, ${location}, ${session.id}, ${refund.id}, 'cash', 22.00)`.execute(database);

    // Invoices: one locked (2026-03-11), one locked and voided inside the closed range, one fully open with a void.
    const invoice1 = (await sql<{ id: string }>`INSERT INTO invoices(organization_id, location_id, number, customer_name, customer_tax_exempt, location_name,
        subtotal, tax_total, total, created_by, created_at)
      VALUES (${org}, ${location}, 1, 'Locked Customer', false, 'Shop', 200.00, 20.00, 220.00, ${adminId}, '2026-03-11 12:00:00+00') RETURNING id`.execute(database)).rows[0];
    if (!invoice1) throw new Error('Invoice 1 missing');
    await sql`INSERT INTO invoice_lines(organization_id, location_id, invoice_id, line_no, product_id, product_type, description, quantity, unit_price, unit_cost, line_subtotal, taxable, tax_amount)
      VALUES (${org}, ${location}, ${invoice1.id}, 1, ${product.id}, 'part_bulk', 'Ledger widget', 2, 100, 30, 200.00, true, 20.00)`.execute(database);
    await sql`INSERT INTO invoice_payments(organization_id, location_id, invoice_id, amount, method, created_by, created_at)
      VALUES (${org}, ${location}, ${invoice1.id}, 70.00, 'card', ${adminId}, '2026-03-18 12:00:00+00')`.execute(database);

    const invoice2 = (await sql<{ id: string }>`INSERT INTO invoices(organization_id, location_id, number, customer_name, customer_tax_exempt, location_name,
        subtotal, tax_total, total, created_by, created_at)
      VALUES (${org}, ${location}, 2, 'Locked Void', false, 'Shop', 40.00, 4.00, 44.00, ${adminId}, '2026-03-13 12:00:00+00') RETURNING id`.execute(database)).rows[0];
    if (!invoice2) throw new Error('Invoice 2 missing');
    await sql`INSERT INTO invoice_lines(organization_id, location_id, invoice_id, line_no, product_type, description, quantity, unit_price, unit_cost, line_subtotal, taxable, tax_amount)
      VALUES (${org}, ${location}, ${invoice2.id}, 1, 'service', 'Repair', 1, 40, 12, 40.00, true, 4.00)`.execute(database);
    await sql`INSERT INTO invoice_voids(organization_id, location_id, invoice_id, reason, voided_by, created_at)
      VALUES (${org}, ${location}, ${invoice2.id}, 'Duplicate', ${adminId}, '2026-03-14 12:00:00+00')`.execute(database);

    const invoice3 = (await sql<{ id: string }>`INSERT INTO invoices(organization_id, location_id, number, customer_name, customer_tax_exempt, location_name,
        subtotal, tax_total, total, created_by, created_at)
      VALUES (${org}, ${location}, 3, 'Open Void', false, 'Shop', 10.00, 1.00, 11.00, ${adminId}, '2026-03-16 12:00:00+00') RETURNING id`.execute(database)).rows[0];
    if (!invoice3) throw new Error('Invoice 3 missing');
    await sql`INSERT INTO invoice_lines(organization_id, location_id, invoice_id, line_no, product_type, description, quantity, unit_price, unit_cost, line_subtotal, taxable, tax_amount)
      VALUES (${org}, ${location}, ${invoice3.id}, 1, 'service', 'Small repair', 1, 10, 3, 10.00, true, 1.00)`.execute(database);
    await sql`INSERT INTO invoice_voids(organization_id, location_id, invoice_id, reason, voided_by, created_at)
      VALUES (${org}, ${location}, ${invoice3.id}, 'Wrong customer', ${adminId}, '2026-03-17 12:00:00+00')`.execute(database);

    // Deposits: received (locked 2026-03-09), applied (locked 2026-03-11), unapplied (2026-03-19), refunded (2026-03-21).
    const deposit = (await sql<{ id: string }>`INSERT INTO invoice_deposits(organization_id, location_id, amount, method, created_by, created_at)
      VALUES (${org}, ${location}, 30.00, 'bank_transfer', ${adminId}, '2026-03-09 12:00:00+00') RETURNING id`.execute(database)).rows[0];
    if (!deposit) throw new Error('Deposit missing');
    const application = (await sql<{ id: string }>`INSERT INTO invoice_deposit_applications(organization_id, location_id, deposit_id, invoice_id, amount, applied_by, created_at)
      VALUES (${org}, ${location}, ${deposit.id}, ${invoice1.id}, 30.00, ${adminId}, '2026-03-11 12:00:00+00') RETURNING id`.execute(database)).rows[0];
    if (!application) throw new Error('Deposit application missing');
    await sql`INSERT INTO invoice_deposit_unapplications(organization_id, location_id, application_id, deposit_id, invoice_id, amount, reason, unapplied_by, created_at)
      VALUES (${org}, ${location}, ${application.id}, ${deposit.id}, ${invoice1.id}, 10.00, 'Partial', ${adminId}, '2026-03-19 12:00:00+00')`.execute(database);
    await sql`INSERT INTO invoice_deposit_refunds(organization_id, location_id, deposit_id, amount, method, refunded_by, created_at)
      VALUES (${org}, ${location}, ${deposit.id}, 5.00, 'cash', ${adminId}, '2026-03-21 12:00:00+00')`.execute(database);

    // Expenses: one locked (2026-03-05), one open and voided (2026-03-18 / 2026-03-19).
    await sql`INSERT INTO expenses(organization_id, location_id, expense_date, category, description, amount, created_by)
      VALUES (${org}, ${location}, '2026-03-05', 'rent', 'Locked rent', 25.50, ${adminId})`.execute(database);
    const expense = (await sql<{ id: string }>`INSERT INTO expenses(organization_id, location_id, expense_date, category, description, amount, created_by)
      VALUES (${org}, ${location}, '2026-03-18', 'supplies', 'Duplicate supplies', 12.00, ${adminId}) RETURNING id`.execute(database)).rows[0];
    if (!expense) throw new Error('Expense missing');
    await sql`INSERT INTO expense_voids(organization_id, location_id, expense_id, reason, voided_by, created_at)
      VALUES (${org}, ${location}, ${expense.id}, 'Duplicate', ${adminId}, '2026-03-19 12:00:00+00')`.execute(database);

    // Vendor bill (locked 2026-03-08) and open bill payment (2026-03-22).
    const vendorResponse = await admin.inject({ method: 'POST', url: '/api/v1/procurement/vendors', payload: { location_id: location, name: 'Ledger supplier' } });
    expect(vendorResponse.statusCode).toBe(201);
    const vendorId: string = vendorResponse.json().id;
    const bill = (await sql<{ id: string }>`INSERT INTO vendor_bills(organization_id, location_id, vendor_id, bill_date, amount, entered_by)
      VALUES (${org}, ${location}, ${vendorId}, '2026-03-08', 80.00, ${adminId}) RETURNING id`.execute(database)).rows[0];
    if (!bill) throw new Error('Vendor bill missing');
    await sql`INSERT INTO vendor_bill_payments(organization_id, location_id, bill_id, payment_date, amount, entered_by)
      VALUES (${org}, ${location}, ${bill.id}, '2026-03-22', 30.00, ${adminId})`.execute(database);

    // Owner movement and tax remittance through the API.
    expect((await manager.inject({ method: 'POST', url: `/api/v1/reports/balance-sheet-owner-movements?location_id=${location}`,
      payload: { movement_date: '2026-03-07', kind: 'contribution', amount: '50.00' } })).statusCode).toBe(201);
    expect((await manager.inject({ method: 'POST', url: `/api/v1/reports/balance-sheet-owner-movements?location_id=${location}`,
      payload: { movement_date: '2026-03-23', kind: 'draw', amount: '20.00' } })).statusCode).toBe(201);
    expect((await manager.inject({ method: 'POST', url: `/api/v1/reports/sales-tax-remittances?location_id=${location}`,
      payload: { remittance_date: '2026-03-24', jurisdiction_level: 'state', jurisdiction_name: 'CA', amount: '15.00' } })).statusCode).toBe(201);

    // Saved opening cash 500.00 and owner equity 450.00 at 2026-03-01 (inside the upcoming close).
    expect((await manager.inject({ method: 'PUT', url: `/api/v1/reports/balance-sheet-openings?location_id=${location}`,
      payload: { as_of: '2026-03-01', cash_amount: '500.00', owner_equity_amount: '450.00' } })).statusCode).toBe(200);

    // Empty trial balance.
    const emptyTrial = await manager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}&as_of=2026-03-31` });
    expect(emptyTrial.statusCode).toBe(200);
    expect(emptyTrial.json()).toMatchObject({ balanced: true, entry_count: 0, automatic_entry_count: 0, manual_entry_count: 0,
      total_debits: '0.00', total_credits: '0.00' });
    expect(emptyTrial.json().accounts).toHaveLength(12);
    expect(emptyTrial.json().notes.length).toBeGreaterThan(0);

    // Access and validation for the new routes.
    const postingsUrl = '/api/v1/reports/ledger/postings';
    const openingUrl = '/api/v1/reports/ledger/opening';
    expect((await server.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}` })).statusCode).toBe(401);
    expect((await counter.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location } })).statusCode).toBe(403);
    expect((await branchManager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}` })).statusCode).toBe(403);
    expect((await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: '2026-02-30' } })).statusCode).toBe(400);
    expect((await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: '0000-01-01' } })).statusCode).toBe(400);
    expect((await manager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}&as_of=2026-02-30` })).statusCode).toBe(400);

    // Close the period through 2026-03-15 so earlier dates are skipped.
    expect((await manager.inject({ method: 'POST', url: '/api/v1/reports/manual-period-closes',
      payload: { location_id: location, closed_through: '2026-03-15', note: 'Mid-month close' } })).statusCode).toBe(201);

    // Branch with no saved opening rejects opening import; counter is denied.
    expect((await branchManager.inject({ method: 'POST', url: openingUrl, payload: { location_id: branch } })).statusCode).toBe(409);
    expect((await counter.inject({ method: 'POST', url: openingUrl, payload: { location_id: location } })).statusCode).toBe(403);

    const firstRun = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: '2026-03-31' } });
    expect(firstRun.statusCode).toBe(200);
    expect(firstRun.json()).toMatchObject({ location_id: location, through_date: '2026-03-31' });
    expect(firstRun.json().posted_count).toBeGreaterThan(0);
    expect(firstRun.json().skipped_locked).toBeGreaterThan(0);
    expect(firstRun.json().skipped_existing).toBe(0);
    expect(firstRun.json().entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_type: 'pos_sale', source_id: sale2.id, entry_date: '2026-03-20' }),
      expect.objectContaining({ source_type: 'pos_refund', source_id: refund.id, entry_date: '2026-03-22' }),
      expect.objectContaining({ source_type: 'invoice', source_id: invoice3.id }),
      expect.objectContaining({ source_type: 'invoice_void', entry_date: '2026-03-17' }),
      expect.objectContaining({ source_type: 'invoice_payment' }),
      expect.objectContaining({ source_type: 'deposit_unapplied' }),
      expect.objectContaining({ source_type: 'deposit_refund' }),
      expect.objectContaining({ source_type: 'expense_void' }),
      expect.objectContaining({ source_type: 'bill_payment' }),
      expect.objectContaining({ source_type: 'owner_movement', entry_date: '2026-03-23' }),
      expect.objectContaining({ source_type: 'tax_remittance' }),
    ]));
    const postedSources = firstRun.json().entries.map((entry: { source_type: string; source_id: string }) => `${entry.source_type}:${entry.source_id}`);
    expect(postedSources).toContain(`pos_sale:${sale2.id}`);
    expect(postedSources).not.toContain(`pos_sale:${sale1.id}`);
    expect(postedSources).not.toContain(`invoice:${invoice1.id}`);
    expect(postedSources).not.toContain(`invoice:${invoice2.id}`);
    expect(postedSources).not.toContain(`invoice_void:${invoice2.id}`);
    expect(postedSources).not.toContain('expense:');

    // Automatic entries are stored with source tracking and no user as the automatic flag owner.
    const automaticRows = (await sql<{ automatic: boolean; source_type: string; source_id: string | null }>`
      SELECT automatic, source_type, source_id FROM journal_entries WHERE organization_id=${org} AND location_id=${location} ORDER BY entered_at`.execute(database)).rows;
    expect(automaticRows.length).toBe(firstRun.json().posted_count);
    expect(automaticRows.every(row => row.automatic && row.source_type !== 'manual' && row.source_id !== null)).toBe(true);

    // Re-running is idempotent.
    const secondRun = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: '2026-03-31' } });
    expect(secondRun.statusCode).toBe(200);
    expect(secondRun.json()).toMatchObject({ posted_count: 0, skipped_existing: firstRun.json().posted_count, skipped_locked: firstRun.json().skipped_locked });

    // Trial balance reflects the open entries exactly and stays balanced.
    const trial = await manager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}&as_of=2026-03-31` });
    expect(trial.statusCode).toBe(200);
    expect(trial.json()).toMatchObject({ location_id: location, as_of: '2026-03-31', balanced: true,
      entry_count: firstRun.json().posted_count, automatic_entry_count: firstRun.json().posted_count, manual_entry_count: 0,
      total_debits: trial.json().total_credits, total_credits: trial.json().total_credits });
    const accountBalance = (code: string) => (trial.json().accounts as { code: string; balance: string; debits: string; credits: string }[])
      .find(account => account.code === code);
    expect(accountBalance('cash')).toMatchObject({ balance: '-47.00', debits: '12.00', credits: '59.00' });
    expect(accountBalance('bank')).toMatchObject({ balance: '80.00', debits: '125.00', credits: '45.00' });
    expect(accountBalance('income')).toMatchObject({ balance: '30.00', debits: '30.00', credits: '60.00' });
    expect(accountBalance('expenses')).toMatchObject({ balance: '12.00', debits: '35.00', credits: '23.00' });
    expect(accountBalance('customer_deposits')).toMatchObject({ balance: '5.00' });
    expect(accountBalance('accounts_payable')).toMatchObject({ balance: '-30.00' });
    expect(accountBalance('owner_equity')).toMatchObject({ balance: '-20.00' });

    // CSV and PDF downloads.
    const csv = await manager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance.csv?location_id=${location}&as_of=2026-03-31` });
    expect(csv.statusCode).toBe(200);
    expect(String(csv.headers['content-type'])).toContain('text/csv');
    expect(csv.body).toContain('code,name,type,debits,credits,debit_balance,credit_balance,balance');
    expect(csv.body).toContain('cash,Cash,asset');
    expect(csv.body).toContain('total,,,');
    const pdf = await manager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance.pdf?location_id=${location}&as_of=2026-03-31` });
    expect(pdf.statusCode).toBe(200);
    expect(String(pdf.headers['content-type'])).toContain('application/pdf');
    expect(pdf.rawPayload.subarray(0, 4).toString('utf8')).toBe('%PDF');

    // Manual account balances and entry list exclude automatic postings.
    const manualAccounts = await manager.inject({ method: 'GET', url: `/api/v1/reports/manual-accounts?location_id=${location}&as_of=2026-03-31` });
    expect(manualAccounts.statusCode).toBe(200);
    expect((manualAccounts.json().accounts as { code: string; balance: string }[]).every(account => account.balance === '0.00')).toBe(true);
    const manualEntries = await manager.inject({ method: 'GET', url: `/api/v1/reports/manual-entries?location_id=${location}` });
    expect(manualEntries.json().entries).toEqual([]);
    const manualAdd = await manager.inject({ method: 'POST', url: '/api/v1/reports/manual-entries', payload: {
      location_id: location, entry_date: '2026-03-20', note: 'Manual cash', lines: [
        { account_code: 'cash', debit: '100.00' }, { account_code: 'owner_equity', credit: '100.00' },
      ] } });
    expect(manualAdd.statusCode).toBe(201);
    const manualAfter = await manager.inject({ method: 'GET', url: `/api/v1/reports/manual-entries?location_id=${location}` });
    expect(manualAfter.json().entries).toHaveLength(1);
    const autoEntry = (await sql<{ id: string }>`SELECT id FROM journal_entries WHERE organization_id=${org} AND location_id=${location}
      AND automatic=true ORDER BY entered_at, id LIMIT 1`.execute(database)).rows[0];
    if (!autoEntry) throw new Error('Automatic entry missing');
    expect((await manager.inject({ method: 'POST', url: `/api/v1/reports/manual-entries/${autoEntry.id}/reverse`,
      payload: { reversal_date: '2026-03-21', reason: 'Not allowed' } })).statusCode).toBe(409);
    const manualStill = await manager.inject({ method: 'GET', url: `/api/v1/reports/manual-entries?location_id=${location}` });
    expect(manualStill.json().entries).toHaveLength(1);
    const trialWithManual = await manager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}&as_of=2026-03-31` });
    expect(trialWithManual.json()).toMatchObject({ balanced: true, manual_entry_count: 1,
      entry_count: trialWithManual.json().automatic_entry_count + 1 });
    const cashWithManual = (trialWithManual.json().accounts as { code: string; balance: string }[]).find(account => account.code === 'cash');
    expect(cashWithManual?.balance).toBe('53.00');

    // Opening import is blocked while the opening date is closed.
    expect((await manager.inject({ method: 'POST', url: openingUrl, payload: { location_id: location } })).statusCode).toBe(409);

    // Reopen the period and import the opening balances once.
    expect((await manager.inject({ method: 'POST', url: '/api/v1/reports/manual-period-closes/reopen',
      payload: { location_id: location, reason: 'Late import' } })).statusCode).toBe(201);
    const openingImport = await manager.inject({ method: 'POST', url: openingUrl, payload: { location_id: location } });
    expect(openingImport.statusCode).toBe(201);
    expect(openingImport.json()).toMatchObject({ location_id: location, entry_date: '2026-03-01', source_type: 'opening',
      automatic: true, difference: '50.00', opening: { as_of: '2026-03-01', cash_amount: '500.00', owner_equity_amount: '450.00' } });
    expect(openingImport.json().lines).toEqual(expect.arrayContaining([
      expect.objectContaining({ account_code: 'cash', debit: '500.00', credit: '0.00' }),
      expect.objectContaining({ account_code: 'owner_equity', debit: '0.00', credit: '500.00' }),
    ]));
    expect((await manager.inject({ method: 'POST', url: openingUrl, payload: { location_id: location } })).statusCode).toBe(409);

    // After reopen, a new run posts the previously locked entries and skips the existing ones.
    const afterReopen = await manager.inject({ method: 'POST', url: postingsUrl, payload: { location_id: location, through_date: '2026-03-31' } });
    expect(afterReopen.statusCode).toBe(200);
    expect(afterReopen.json().posted_count).toBe(firstRun.json().skipped_locked);
    expect(afterReopen.json().skipped_locked).toBe(0);
    expect(afterReopen.json().entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_type: 'pos_sale', source_id: sale1.id, entry_date: '2026-03-10' }),
      expect.objectContaining({ source_type: 'invoice', source_id: invoice1.id }),
      expect.objectContaining({ source_type: 'expense', entry_date: '2026-03-05' }),
      expect.objectContaining({ source_type: 'owner_movement', entry_date: '2026-03-07' }),
    ]));
    const finalTrial = await manager.inject({ method: 'GET', url: `/api/v1/reports/ledger-trial-balance?location_id=${location}&as_of=2026-03-31` });
    expect(finalTrial.json()).toMatchObject({ balanced: true });
    expect(finalTrial.json().total_debits).toBe(finalTrial.json().total_credits);
    expect(finalTrial.json().automatic_entry_count).toBe(firstRun.json().posted_count + firstRun.json().skipped_locked + 1);

    // Audit rows for the run and opening import.
    const audit = await sql<{ action: string; actor_type: string }>`SELECT action, actor_type FROM audit_logs
      WHERE location_id=${location} AND entity_type='journal_entry' AND action='ledger.opening.import'`.execute(database);
    expect(audit.rows).toEqual([{ action: 'ledger.opening.import', actor_type: 'user' }]);
    const runAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE location_id=${location}
      AND entity_type='location' AND action='ledger.postings.run'`.execute(database);
    expect(runAudit.rows.length).toBeGreaterThanOrEqual(2);

    // System scheduler functions are idempotent and can be started and stopped.
    const all = await postAllLedgerPostings(database, '2026-03-31');
    expect(all.posted_count).toBe(0);
    expect(all.location_count).toBeGreaterThanOrEqual(1);
    const stop = startLedgerPostingScheduler(database);
    stop();

    // Direct database check: automatic entries need a source and cannot become manual.
    await expect(sql`INSERT INTO journal_entries(organization_id, location_id, entry_date, automatic)
      VALUES (${org}, ${location}, '2026-04-01', true)`.execute(database)).rejects.toThrow();
    await expect(sql`UPDATE journal_entries SET source_type='changed' WHERE id=${autoEntry.id}`.execute(database)).rejects.toThrow(/immutable/);
  });
});
