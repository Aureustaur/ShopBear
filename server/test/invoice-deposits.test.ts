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
const databaseName = `invoice_deposits_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'invoice-deposit-test-password';

describe('invoice deposits', () => {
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
    await createFirstAdmin(db, 'Deposit Admin', 'deposit-admin@example.test', password);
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

  it('records deposits, applies them under locks, and updates balances, documents, reports, and RBAC', async () => {
    if (!app || !db) throw new Error('Invoice deposit test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'deposit-admin@example.test', password } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };

    const branchRes = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Deposit Branch', code: 'DEPBR', region: 'CA' } });
    expect(branchRes.statusCode).toBe(201);
    const branch: string = branchRes.json().id;
    const otherBranchRes = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Other Deposit Branch', code: 'OTHBR', region: 'CA' } });
    expect(otherBranchRes.statusCode).toBe(201);
    const otherBranch: string = otherBranchRes.json().id;
    for (const [name, email, role, location] of [
      ['Deposit Tech', 'deposit-tech@example.test', 'Tech', branch],
      ['Deposit Counter', 'deposit-counter@example.test', 'Counter', branch],
      ['Other Counter', 'other-counter@example.test', 'Counter', otherBranch],
    ] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const techInject = await loginAs('deposit-tech@example.test');
    const counterInject = await loginAs('deposit-counter@example.test');
    const otherCounterInject = await loginAs('other-counter@example.test');

    const customerRes = await inject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: branch, type: 'business', display_name: 'Deposit Customer' } });
    expect(customerRes.statusCode).toBe(201);
    const customerId: string = customerRes.json().id;
    const otherCustomerRes = await inject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: branch, type: 'business', display_name: 'Other Customer' } });
    expect(otherCustomerRes.statusCode).toBe(201);
    const otherCustomerId: string = otherCustomerRes.json().id;

    // Deposit RBAC and validation.
    expect((await server.inject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).statusCode).toBe(401);
    expect((await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).statusCode).toBe(200);
    expect((await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${otherBranch}` })).statusCode).toBe(403);
    expect((await techInject({ method: 'POST', url: '/api/v1/invoice-deposits', payload: { location_id: branch, customer_id: customerId, amount: '10.00', method: 'cash' } })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: '/api/v1/invoice-deposits', payload: { location_id: branch, customer_id: customerId, amount: '0.00', method: 'cash' } })).statusCode).toBe(400);
    expect((await counterInject({ method: 'POST', url: '/api/v1/invoice-deposits', payload: { location_id: branch, customer_id: customerId, amount: '-5.00', method: 'cash' } })).statusCode).toBe(400);
    expect((await counterInject({ method: 'POST', url: '/api/v1/invoice-deposits', payload: { location_id: branch, customer_id: '00000000-0000-4000-8000-000000000000', amount: '10.00', method: 'cash' } })).statusCode).toBe(404);

    const customerDepositRes = await counterInject({
      method: 'POST', url: '/api/v1/invoice-deposits',
      payload: { location_id: branch, customer_id: customerId, amount: '150.00', method: 'cash', reference: 'DEP-1' },
    });
    expect(customerDepositRes.statusCode).toBe(201);
    const customerDeposit = customerDepositRes.json();
    expect(customerDeposit).toMatchObject({
      location_id: branch, customer_id: customerId, amount: '150.00', method: 'cash', reference: 'DEP-1', applied: '0.00', remaining: '150.00',
    });
    const customerDepositId: string = customerDeposit.id;
    const listedDeposit = (await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === customerDepositId);
    expect(listedDeposit).toMatchObject({ applied: '0.00', remaining: '150.00' });

    const otherDepositRes = await otherCounterInject({
      method: 'POST', url: '/api/v1/invoice-deposits',
      payload: { location_id: otherBranch, amount: '25.00', method: 'card', reference: 'OTHER-1' },
    });
    expect(otherDepositRes.statusCode).toBe(201);
    const otherDepositId: string = otherDepositRes.json().id;

    const invoiceRes = await counterInject({
      method: 'POST', url: '/api/v1/invoices',
      payload: { location_id: branch, customer_id: customerId, apply_deposits: false, lines: [{ description: 'Repair labor', product_type: 'service', quantity: '1', unit_price: '100.00' }] },
    });
    expect(invoiceRes.statusCode).toBe(201);
    const invoice = invoiceRes.json();
    expect(invoice).toMatchObject({ total: '100.00', balance_due: '100.00', deposits: [] });
    const invoiceId: string = invoice.id;

    // Cross-location deposit cannot be applied; Tech cannot apply.
    expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/deposits`, payload: { deposit_id: otherDepositId, amount: '25.00' } })).statusCode).toBe(404);
    expect((await techInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/deposits`, payload: { deposit_id: customerDepositId, amount: '60.00' } })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/deposits`, payload: { deposit_id: customerDepositId, amount: '0.00' } })).statusCode).toBe(400);

    // Apply part of the deposit: balance due drops and the invoice list shows the paid amount.
    const appliedRes = await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/deposits`, payload: { deposit_id: customerDepositId, amount: '60.00' } });
    expect(appliedRes.statusCode).toBe(200);
    const applied = appliedRes.json();
    expect(applied).toMatchObject({ balance_due: '40.00' });
    expect(applied.deposits).toHaveLength(1);
    const applicationId: string = applied.deposits[0].id;
    expect(applied.deposits[0]).toMatchObject({
      deposit_id: customerDepositId, invoice_id: invoiceId, amount: '60.00', method: 'cash', reference: 'DEP-1',
    });
    const afterApplyDeposit = (await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === customerDepositId);
    expect(afterApplyDeposit).toMatchObject({ applied: '60.00', remaining: '90.00' });
    const listedInvoice = (await techInject({ method: 'GET', url: `/api/v1/invoices?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === invoiceId);
    expect(listedInvoice).toMatchObject({ paid: '60.00', balance_due: '40.00' });

    // A deposit cannot exceed the invoice balance; a card payment cannot exceed the balance after deposits.
    const overBalance = await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/deposits`, payload: { deposit_id: customerDepositId, amount: '40.01' } });
    expect(overBalance.statusCode).toBe(409);
    expect(overBalance.json().error).toContain('balance due');
    const overPayment = await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/payments`, payload: { amount: '40.01', method: 'card' } });
    expect(overPayment.statusCode).toBe(409);
    expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/payments`, payload: { amount: '10.00', method: 'cash' } })).statusCode).toBe(200);
    const finished = await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/deposits`, payload: { deposit_id: customerDepositId, amount: '30.00' } });
    expect(finished.statusCode).toBe(200);
    expect(finished.json()).toMatchObject({ balance_due: '0.00' });
    expect(finished.json().payments).toHaveLength(1);
    expect(finished.json().deposits).toHaveLength(2);

    // Documents include applied deposits.
    const printRes = await techInject({ method: 'GET', url: `/api/v1/invoices/${invoiceId}/print` });
    expect(printRes.statusCode).toBe(200);
    expect(printRes.body).toContain('Deposits');
    expect(printRes.body).toContain('DEP-1');
    expect(printRes.body).toContain('90.00');
    const pdfRes = await techInject({ method: 'GET', url: `/api/v1/invoices/${invoiceId}/pdf` });
    expect(pdfRes.statusCode).toBe(200);
    const pdfText = pdfRes.rawPayload.toString('latin1');
    expect(pdfText).toContain('Deposits');
    expect(pdfText).toContain('DEP-1');
    expect(pdfText).toContain('90.00');

    // Deposit remaining balance check, customer mismatch, and walk-in deposit application.
    const secondInvoiceRes = await counterInject({
      method: 'POST', url: '/api/v1/invoices',
      payload: { location_id: branch, customer_id: customerId, apply_deposits: false, lines: [{ description: 'Second repair', product_type: 'service', quantity: '1', unit_price: '200.00' }] },
    });
    expect(secondInvoiceRes.statusCode).toBe(201);
    const secondInvoiceId: string = secondInvoiceRes.json().id;
    const overDeposit = await counterInject({ method: 'POST', url: `/api/v1/invoices/${secondInvoiceId}/deposits`, payload: { deposit_id: customerDepositId, amount: '60.01' } });
    expect(overDeposit.statusCode).toBe(409);
    expect(overDeposit.json().error).toContain('remaining');
    expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${secondInvoiceId}/deposits`, payload: { deposit_id: customerDepositId, amount: '60.00' } })).statusCode).toBe(200);
    const remainingAfterSecond = (await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === customerDepositId);
    expect(remainingAfterSecond).toMatchObject({ applied: '150.00', remaining: '0.00' });

    const otherInvoiceRes = await counterInject({
      method: 'POST', url: '/api/v1/invoices',
      payload: { location_id: branch, customer_id: otherCustomerId, apply_deposits: false, lines: [{ description: 'Other customer repair', product_type: 'service', quantity: '1', unit_price: '50.00' }] },
    });
    expect(otherInvoiceRes.statusCode).toBe(201);
    const otherInvoiceId: string = otherInvoiceRes.json().id;
    const mismatch = await counterInject({ method: 'POST', url: `/api/v1/invoices/${otherInvoiceId}/deposits`, payload: { deposit_id: customerDepositId, amount: '1.00' } });
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().error).toContain('another customer');

    const walkInDepositRes = await counterInject({
      method: 'POST', url: '/api/v1/invoice-deposits',
      payload: { location_id: branch, amount: '20.00', method: 'card', reference: 'WALK-1' },
    });
    expect(walkInDepositRes.statusCode).toBe(201);
    expect(walkInDepositRes.json()).toMatchObject({ customer_id: null, amount: '20.00', remaining: '20.00' });
    const walkInApplied = await counterInject({ method: 'POST', url: `/api/v1/invoices/${otherInvoiceId}/deposits`, payload: { deposit_id: walkInDepositRes.json().id, amount: '20.00' } });
    expect(walkInApplied.statusCode).toBe(200);
    expect(walkInApplied.json()).toMatchObject({ balance_due: '30.00' });

    // A voided invoice rejects deposit applications.
    const voidInvoiceRes = await counterInject({
      method: 'POST', url: '/api/v1/invoices',
      payload: { location_id: branch, customer_id: customerId, apply_deposits: false, lines: [{ description: 'Voided repair', product_type: 'service', quantity: '1', unit_price: '16.00' }] },
    });
    expect(voidInvoiceRes.statusCode).toBe(201);
    const voidInvoiceId: string = voidInvoiceRes.json().id;
    expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${voidInvoiceId}/void`, payload: { reason: 'Cancelled' } })).statusCode).toBe(200);
    const unappliedRes = await counterInject({
      method: 'POST', url: '/api/v1/invoice-deposits',
      payload: { location_id: branch, customer_id: customerId, amount: '10.00', method: 'check', reference: 'UNUSED-1' },
    });
    expect(unappliedRes.statusCode).toBe(201);
    const voidApply = await counterInject({ method: 'POST', url: `/api/v1/invoices/${voidInvoiceId}/deposits`, payload: { deposit_id: unappliedRes.json().id, amount: '10.00' } });
    expect(voidApply.statusCode).toBe(409);
    expect(voidApply.json().error).toBe('Invoice is void');

    // Refunds only touch the unapplied deposit balance and append ledger entries.
    const refundableRes = await counterInject({
      method: 'POST', url: '/api/v1/invoice-deposits',
      payload: { location_id: branch, customer_id: customerId, amount: '50.00', method: 'cash', reference: 'REF-DEP' },
    });
    expect(refundableRes.statusCode).toBe(201);
    const refundableResBody = refundableRes.json();
    expect(refundableResBody).toMatchObject({ applied: '0.00', refunded: '0.00', remaining: '50.00', refunds: [] });
    const refundableId: string = refundableResBody.id;
    const refundUrl = `/api/v1/invoice-deposits/${refundableId}/refunds`;
    expect((await server.inject({ method: 'POST', url: refundUrl, headers: { origin: 'http://localhost:80' }, payload: { amount: '20.00', method: 'cash' } })).statusCode).toBe(401);
    expect((await techInject({ method: 'POST', url: refundUrl, payload: { amount: '20.00', method: 'cash' } })).statusCode).toBe(403);
    expect((await otherCounterInject({ method: 'POST', url: refundUrl, payload: { amount: '20.00', method: 'cash' } })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: `/api/v1/invoice-deposits/${otherDepositId}/refunds`, payload: { amount: '5.00', method: 'cash' } })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: '/api/v1/invoice-deposits/00000000-0000-4000-8000-000000000000/refunds', payload: { amount: '5.00', method: 'cash' } })).statusCode).toBe(404);
    expect((await counterInject({ method: 'POST', url: refundUrl, payload: { amount: '0.00', method: 'cash' } })).statusCode).toBe(400);
    expect((await counterInject({ method: 'POST', url: refundUrl, payload: { amount: '-5.00', method: 'cash' } })).statusCode).toBe(400);
    expect((await counterInject({ method: 'POST', url: refundUrl, payload: { amount: '5.00', method: 'bitcoin' } })).statusCode).toBe(400);

    const refundRes = await counterInject({ method: 'POST', url: refundUrl, payload: { amount: '20.00', method: 'cash', reference: 'REF-1' } });
    expect(refundRes.statusCode).toBe(201);
    const refund = refundRes.json();
    expect(refund).toMatchObject({ location_id: branch, deposit_id: refundableId, amount: '20.00', method: 'cash', reference: 'REF-1' });
    expect(refund.refunded_by).toBeTruthy();
    const refundId: string = refund.id;
    const afterFirstRefund = (await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === refundableId);
    expect(afterFirstRefund).toMatchObject({ amount: '50.00', applied: '0.00', refunded: '20.00', remaining: '30.00' });
    expect(afterFirstRefund.refunds).toHaveLength(1);
    expect(afterFirstRefund.refunds[0]).toMatchObject({ id: refundId, deposit_id: refundableId, amount: '20.00', method: 'cash', reference: 'REF-1' });

    const overRefund = await counterInject({ method: 'POST', url: refundUrl, payload: { amount: '30.01', method: 'cash' } });
    expect(overRefund.statusCode).toBe(409);
    expect(overRefund.json().error).toContain('unapplied');
    expect((await counterInject({ method: 'POST', url: refundUrl, payload: { amount: '10.00', method: 'card', reference: 'REF-2' } })).statusCode).toBe(201);
    const afterSecondRefund = (await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === refundableId);
    expect(afterSecondRefund).toMatchObject({ refunded: '30.00', remaining: '20.00' });
    expect(afterSecondRefund.refunds).toHaveLength(2);

    // Applying respects refunded money; refunding cannot touch applied money.
    const applyRefundable = await counterInject({ method: 'POST', url: `/api/v1/invoices/${secondInvoiceId}/deposits`, payload: { deposit_id: refundableId, amount: '20.00' } });
    expect(applyRefundable.statusCode).toBe(200);
    expect(applyRefundable.json()).toMatchObject({ balance_due: '120.00' });
    const afterRefundApply = (await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === refundableId);
    expect(afterRefundApply).toMatchObject({ applied: '20.00', refunded: '30.00', remaining: '0.00' });
    const refundApplied = await counterInject({ method: 'POST', url: refundUrl, payload: { amount: '0.01', method: 'cash' } });
    expect(refundApplied.statusCode).toBe(409);
    expect(refundApplied.json().error).toContain('unapplied');
    const applyAfterRefunds = await counterInject({ method: 'POST', url: `/api/v1/invoices/${secondInvoiceId}/deposits`, payload: { deposit_id: refundableId, amount: '0.01' } });
    expect(applyAfterRefunds.statusCode).toBe(409);
    expect(applyAfterRefunds.json().error).toContain('remaining balance');

    // Concurrent refunds cannot overdraw the unapplied balance.
    const concurrentDepositRes = await counterInject({
      method: 'POST', url: '/api/v1/invoice-deposits',
      payload: { location_id: branch, customer_id: customerId, amount: '50.00', method: 'cash', reference: 'CONCURRENT-REF' },
    });
    expect(concurrentDepositRes.statusCode).toBe(201);
    const concurrentDepositId: string = concurrentDepositRes.json().id;
    const concurrentRefunds = await Promise.all([0, 1].map(() => counterInject({
      method: 'POST', url: `/api/v1/invoice-deposits/${concurrentDepositId}/refunds`, payload: { amount: '30.00', method: 'cash' },
    })));
    expect(concurrentRefunds.map(response => response.statusCode).sort()).toEqual([201, 409]);
    const afterConcurrentRefunds = (await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === concurrentDepositId);
    expect(afterConcurrentRefunds).toMatchObject({ refunded: '30.00', remaining: '20.00' });
    expect(afterConcurrentRefunds.refunds).toHaveLength(1);

    // Deposits, applications, and refunds are immutable in the database.
    await expect(sql`UPDATE invoice_deposits SET amount=1 WHERE id=${customerDepositId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM invoice_deposits WHERE id=${customerDepositId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`UPDATE invoice_deposit_applications SET amount=1 WHERE id=${applicationId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM invoice_deposit_applications WHERE id=${applicationId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`UPDATE invoice_deposit_refunds SET amount=1 WHERE id=${refundId}`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM invoice_deposit_refunds WHERE id=${refundId}`.execute(database)).rejects.toThrow(/immutable/);

    // P&L counts applied deposits as invoice receipts when applied and excludes unapplied deposits.
    // Invoice1: 90.00 deposits + 10.00 payment. Invoice2: 60.00 + 20.00 deposits. Other invoice: 20.00 deposit.
    // Refunds of unapplied deposit money are not revenue and do not change the P&L. Voided invoices are excluded.
    const pnl = await inject({ method: 'GET', url: `/api/v1/reports/pnl?location_id=${branch}&from=2000-01-01&to=2100-01-01` });
    expect(pnl.statusCode).toBe(200);
    expect(pnl.json()).toMatchObject({
      revenue: '200.00', cogs: '0.00', expenses: '0.00', net: '200.00',
      detail: { invoice_payments_received: '200.00', invoice_revenue_ex_tax: '200.00' },
    });

    const audited = (await sql<{ action: string }>`SELECT action FROM audit_logs WHERE action LIKE 'invoice.deposit.%'`.execute(database)).rows.map(row => row.action);
    expect(audited).toContain('invoice.deposit.create');
    expect(audited).toContain('invoice.deposit.apply');
    expect(audited).toContain('invoice.deposit.refund');

    // Automatic deposit application on new invoices.
    const autoCustomerRes = await inject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: branch, type: 'business', display_name: 'Auto Deposit Customer' } });
    expect(autoCustomerRes.statusCode).toBe(201);
    const autoCustomerId: string = autoCustomerRes.json().id;
    const autoDeposit = async (payload: Record<string, unknown>) => {
      const response = await counterInject({ method: 'POST', url: '/api/v1/invoice-deposits', payload: { location_id: branch, method: 'cash', ...payload } });
      expect(response.statusCode).toBe(201);
      return response.json() as { id: string };
    };
    const firstAutoDeposit = await autoDeposit({ customer_id: autoCustomerId, amount: '40.00', reference: 'AUTO-1' });
    const secondAutoDeposit = await autoDeposit({ customer_id: autoCustomerId, amount: '100.00', reference: 'AUTO-2' });
    const otherCustomerAutoDeposit = await autoDeposit({ customer_id: otherCustomerId, amount: '50.00', reference: 'AUTO-OTHER' });
    const walkInAutoDeposit = await autoDeposit({ amount: '20.00', reference: 'AUTO-WALKIN' });
    const otherBranchAutoDepositRes = await otherCounterInject({ method: 'POST', url: '/api/v1/invoice-deposits',
      payload: { location_id: otherBranch, customer_id: autoCustomerId, amount: '30.00', method: 'cash', reference: 'AUTO-OTHER-BRANCH' } });
    expect(otherBranchAutoDepositRes.statusCode).toBe(201);
    const otherBranchAutoDeposit: string = otherBranchAutoDepositRes.json().id;

    const autoInvoiceRes = await counterInject({ method: 'POST', url: '/api/v1/invoices',
      payload: { location_id: branch, customer_id: autoCustomerId, lines: [{ description: 'Auto apply repair', product_type: 'service', quantity: '1', unit_price: '120.00' }] } });
    expect(autoInvoiceRes.statusCode).toBe(201);
    const autoInvoice = autoInvoiceRes.json();
    expect(autoInvoice).toMatchObject({ total: '120.00', balance_due: '0.00' });
    expect(autoInvoice.deposits).toHaveLength(2);
    expect(autoInvoice.deposits).toEqual(expect.arrayContaining([
      expect.objectContaining({ deposit_id: firstAutoDeposit.id, amount: '40.00' }),
      expect.objectContaining({ deposit_id: secondAutoDeposit.id, amount: '80.00' }),
    ]));
    const depositListAfterAuto = (await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).json() as { id: string; applied: string; remaining: string }[];
    const remainingFor = (id: string) => depositListAfterAuto.find(row => row.id === id);
    expect(remainingFor(firstAutoDeposit.id)).toMatchObject({ applied: '40.00', remaining: '0.00' });
    expect(remainingFor(secondAutoDeposit.id)).toMatchObject({ applied: '80.00', remaining: '20.00' });
    expect(remainingFor(otherCustomerAutoDeposit.id)).toMatchObject({ applied: '0.00', remaining: '50.00' });
    expect(remainingFor(walkInAutoDeposit.id)).toMatchObject({ applied: '0.00', remaining: '20.00' });
    const otherBranchList = (await otherCounterInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${otherBranch}` })).json() as { id: string; applied: string; remaining: string }[];
    expect(otherBranchList.find(row => row.id === otherBranchAutoDeposit)).toMatchObject({ applied: '0.00', remaining: '30.00' });
    const autoListedInvoice = (await techInject({ method: 'GET', url: `/api/v1/invoices?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === autoInvoice.id);
    expect(autoListedInvoice).toMatchObject({ paid: '120.00', balance_due: '0.00' });

    // A partial auto application uses only the remaining balance of the oldest deposit.
    const partialAutoRes = await counterInject({ method: 'POST', url: '/api/v1/invoices',
      payload: { location_id: branch, customer_id: autoCustomerId, lines: [{ description: 'Small auto apply repair', product_type: 'service', quantity: '1', unit_price: '10.00' }] } });
    expect(partialAutoRes.statusCode).toBe(201);
    expect(partialAutoRes.json()).toMatchObject({ balance_due: '0.00' });
    expect(partialAutoRes.json().deposits).toHaveLength(1);
    expect(partialAutoRes.json().deposits[0]).toMatchObject({ deposit_id: secondAutoDeposit.id, amount: '10.00' });
    const afterPartialAuto = (await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === secondAutoDeposit.id);
    expect(afterPartialAuto).toMatchObject({ applied: '90.00', remaining: '10.00' });

    // Opting out leaves deposits unapplied and the full balance due.
    const optOutRes = await counterInject({ method: 'POST', url: '/api/v1/invoices',
      payload: { location_id: branch, customer_id: autoCustomerId, apply_deposits: false, lines: [{ description: 'Manual deposit invoice', product_type: 'service', quantity: '1', unit_price: '15.00' }] } });
    expect(optOutRes.statusCode).toBe(201);
    expect(optOutRes.json()).toMatchObject({ balance_due: '15.00', deposits: [] });
    const afterOptOut = (await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === secondAutoDeposit.id);
    expect(afterOptOut).toMatchObject({ applied: '90.00', remaining: '10.00' });

    // Walk-in deposits stay manual and are not applied to walk-in invoices automatically.
    const walkInInvoiceRes = await counterInject({ method: 'POST', url: '/api/v1/invoices',
      payload: { location_id: branch, lines: [{ description: 'Walk-in invoice', product_type: 'service', quantity: '1', unit_price: '5.00' }] } });
    expect(walkInInvoiceRes.statusCode).toBe(201);
    expect(walkInInvoiceRes.json()).toMatchObject({ customer_name: 'Walk-in customer', balance_due: '5.00', deposits: [] });
    const afterWalkInAuto = (await techInject({ method: 'GET', url: `/api/v1/invoice-deposits?location_id=${branch}` })).json()
      .find((row: { id: string }) => row.id === walkInAutoDeposit.id);
    expect(afterWalkInAuto).toMatchObject({ applied: '0.00', remaining: '20.00' });

    // Automatic applications count as invoice receipts and audit rows.
    const pnlAfterAuto = await inject({ method: 'GET', url: `/api/v1/reports/pnl?location_id=${branch}&from=2000-01-01&to=2100-01-01` });
    expect(pnlAfterAuto.json()).toMatchObject({ revenue: '330.00', detail: { invoice_payments_received: '330.00' } });
    const autoAudit = (await sql<{ automatic: string | null }>`SELECT after->>'automatic' AS automatic FROM audit_logs
      WHERE action='invoice.deposit.apply' AND entity_id IN (SELECT id FROM invoice_deposit_applications WHERE invoice_id=${autoInvoice.id})`.execute(database)).rows;
    expect(autoAudit.length).toBeGreaterThan(0);
    expect(autoAudit.every(row => row.automatic === 'true')).toBe(true);
  }, 60_000);
});
