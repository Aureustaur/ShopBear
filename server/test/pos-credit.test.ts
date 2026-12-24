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
const databaseName = `pos_credit_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'pos-credit-test-password';

describe('POS store credit, cash drawer kick, and receipts', () => {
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
    await createFirstAdmin(db, 'Credit Admin', 'credit-admin@example.test', password);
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

  it('issues and redeems store credit, logs drawer kicks, builds receipts, and enforces access rules', async () => {
    if (!app || !db) throw new Error('POS credit test setup failed');
    const server = app;
    const database = db;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'credit-admin@example.test', password } });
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
    expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Credit Tech', email: 'credit-tech@example.test', password, role: 'Tech', location_id: location } })).statusCode).toBe(201);
    const otherLocation = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Other credit location', code: 'CR-OTHER', timezone: 'UTC' } });
    expect(otherLocation.statusCode).toBe(201);
    const otherLocationId: string = otherLocation.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Credit Other Manager', email: 'credit-other-manager@example.test', password, role: 'Manager', location_id: otherLocationId } })).statusCode).toBe(201);
    const techInject = await loginAs('credit-tech@example.test');
    const otherManagerInject = await loginAs('credit-other-manager@example.test');

    // Product, stock, register, and open session. No tax rules, so totals are simple.
    const belt = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'CR-BELT', name: 'Credit belt', product_type: 'part_bulk', default_sale_price: '25.00', default_cost: '5.0000' } });
    expect(belt.statusCode).toBe(201);
    const beltId: string = belt.json().id;
    expect((await inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: { location_id: location, product_id: beltId, quantity: '10', unit_cost: '5.0000', reason: 'opening' } })).statusCode).toBe(201);
    const register = await inject({ method: 'POST', url: '/api/v1/pos/registers', payload: { location_id: location, code: 'CR1', name: 'Credit register' } });
    expect(register.statusCode).toBe(201);
    const session = await inject({ method: 'POST', url: '/api/v1/pos/sessions', payload: { location_id: location, register_id: register.json().id, opening_cash: '100.00' } });
    expect(session.statusCode).toBe(201);
    const sessionId: string = session.json().id;

    // Sale 1: 1 belt at 25.00 paid in cash.
    const sale1 = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'cash', amount: '25.00' }] } });
    expect(sale1.statusCode).toBe(201);
    expect(sale1.json()).toMatchObject({ subtotal: '25.00', tax_amount: '0.00', total: '25.00', change_due: '0.00' });
    const sale1LineId: string = sale1.json().lines[0].id;

    // Refund to store credit: wrong tender amount is rejected, then the right amount issues a credit.
    const wrongTender = await inject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds`, payload: { session_id: sessionId, lines: [{ sale_line_id: sale1LineId, quantity: '1', disposition: 'restock', amount: '25.00' }], tender: { type: 'store_credit', amount: '20.00' } } });
    expect(wrongTender.statusCode).toBe(400);
    const refund = await inject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds`, payload: { session_id: sessionId, lines: [{ sale_line_id: sale1LineId, quantity: '1', disposition: 'restock', amount: '25.00' }], tender: { type: 'store_credit', amount: '25.00' } } });
    expect(refund.statusCode).toBe(201);
    expect(refund.json()).toMatchObject({ total: '25.00', tax_amount: '0.00' });
    const code: string = refund.json().store_credit_code;
    expect(code).toMatch(/^SC-[0-9A-F]{8}$/);
    const credit = (await sql<{ id: string; original_amount: string; balance: string; is_active: boolean }>`SELECT id, original_amount::text, balance::text, is_active FROM store_credits WHERE organization_id=(SELECT organization_id FROM pos_sales WHERE id=${sale1.json().id}) AND code=${code}`.execute(database)).rows[0];
    expect(credit).toMatchObject({ original_amount: '25.00', balance: '25.00', is_active: true });
    const issueTx = (await sql<{ kind: string; amount: string; refund_id: string }>`SELECT kind, amount::text, refund_id FROM store_credit_transactions WHERE credit_id=${credit?.id ?? ''}`.execute(database)).rows;
    expect(issueTx).toEqual([{ kind: 'issue', amount: '25.00', refund_id: refund.json().id }]);
    const issuePayment = (await sql<{ tender_type: string; amount: string; store_credit_id: string }>`SELECT tender_type, amount::text, store_credit_id FROM pos_payments WHERE refund_id=${refund.json().id}`.execute(database)).rows;
    expect(issuePayment).toEqual([{ tender_type: 'store_credit', amount: '25.00', store_credit_id: credit?.id }]);

    // Second refund on the same sale is rejected (quantity exhausted).
    const secondRefund = await inject({ method: 'POST', url: `/api/v1/pos/sales/${sale1.json().id}/refunds`, payload: { session_id: sessionId, lines: [{ sale_line_id: sale1LineId, quantity: '1', disposition: 'restock', amount: '25.00' }], tender: { type: 'store_credit', amount: '25.00' } } });
    expect(secondRefund.statusCode).toBe(409);

    // Sale 2: redeem 15.00 store credit and 10.00 cash on a 25.00 sale.
    const sale2 = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'store_credit', amount: '15.00', store_credit_code: code }, { type: 'cash', amount: '10.00' }] } });
    expect(sale2.statusCode).toBe(201);
    expect(sale2.json()).toMatchObject({ total: '25.00', change_due: '0.00' });
    const balanceAfter = (await sql<{ balance: string }>`SELECT balance::text FROM store_credits WHERE id=${credit?.id ?? ''}`.execute(database)).rows[0]?.balance;
    expect(balanceAfter).toBe('10.00');
    const redeemTx = (await sql<{ kind: string; amount: string; sale_id: string }>`SELECT kind, amount::text, sale_id FROM store_credit_transactions WHERE credit_id=${credit?.id ?? ''} AND kind='redeem'`.execute(database)).rows;
    expect(redeemTx).toEqual([{ kind: 'redeem', amount: '15.00', sale_id: sale2.json().id }]);
    const redeemPayment = (await sql<{ tender_type: string; amount: string }>`SELECT tender_type, amount::text FROM pos_payments WHERE sale_id=${sale2.json().id} AND tender_type='store_credit'`.execute(database)).rows;
    expect(redeemPayment).toEqual([{ tender_type: 'store_credit', amount: '15.00' }]);

    // Tender rejections.
    const tooLow = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'store_credit', amount: '15.00', store_credit_code: code }, { type: 'cash', amount: '10.00' }] } });
    expect(tooLow.statusCode).toBe(409);
    const unknownCode = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'store_credit', amount: '5.00', store_credit_code: 'SC-NOPE0000' }, { type: 'cash', amount: '20.00' }] } });
    expect(unknownCode.statusCode).toBe(404);
    const missingCode = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'store_credit', amount: '5.00' }, { type: 'cash', amount: '20.00' }] } });
    expect(missingCode.statusCode).toBe(400);
    const overTotal = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'store_credit', amount: '10.00', store_credit_code: code }, { type: 'card', amount: '20.00', card_reference: 'AUTH-1' }] } });
    expect(overTotal.statusCode).toBe(400);
    const twoCredits = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'store_credit', amount: '5.00', store_credit_code: code }, { type: 'store_credit', amount: '5.00', store_credit_code: code }, { type: 'cash', amount: '15.00' }] } });
    expect(twoCredits.statusCode).toBe(400);

    // Sale 4 redeems the remaining 10.00 store credit and 15.00 cash.
    const sale4 = await inject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'store_credit', amount: '10.00', store_credit_code: code }, { type: 'cash', amount: '15.00' }] } });
    expect(sale4.statusCode).toBe(201);
    expect((await sql<{ balance: string }>`SELECT balance::text FROM store_credits WHERE id=${credit?.id ?? ''}`.execute(database)).rows[0]?.balance).toBe('0.00');

    // Store credit list and RBAC.
    const list = await inject({ method: 'GET', url: `/api/v1/pos/store-credits?location_id=${location}` });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual([expect.objectContaining({ code, original_amount: '25.00', balance: '0.00' })]);
    expect((await techInject({ method: 'GET', url: `/api/v1/pos/store-credits?location_id=${location}` })).statusCode).toBe(200);
    expect((await otherManagerInject({ method: 'GET', url: `/api/v1/pos/store-credits?location_id=${location}` })).statusCode).toBe(403);

    // Drawer kick: logged on an open session, denied without pos.write, and immutable.
    const kick = await inject({ method: 'POST', url: `/api/v1/pos/sessions/${sessionId}/drawer-kick`, payload: { reason: 'Make change' } });
    expect(kick.statusCode).toBe(201);
    expect(kick.json()).toMatchObject({ session_id: sessionId, reason: 'Make change', escpos_command: Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]).toString('base64') });
    expect((await techInject({ method: 'POST', url: `/api/v1/pos/sessions/${sessionId}/drawer-kick`, payload: { reason: 'Denied' } })).statusCode).toBe(403);
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM pos_drawer_kicks WHERE session_id=${sessionId}`.execute(database)).rows[0]?.n).toBe(1);
    await expect(sql`UPDATE pos_drawer_kicks SET reason='changed'`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM pos_drawer_kicks`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`UPDATE store_credit_transactions SET amount=1`.execute(database)).rejects.toThrow(/immutable/);
    await expect(sql`DELETE FROM store_credit_transactions`.execute(database)).rejects.toThrow(/immutable/);

    // Receipt: uses stored rows and effective branding.
    expect((await inject({ method: 'PUT', url: '/api/v1/settings/branding', payload: { location_id: null, receipt_header: 'Thanks for shopping', receipt_footer: 'No refunds after 30 days' } })).statusCode).toBe(200);
    const receiptRes = await inject({ method: 'GET', url: `/api/v1/pos/sales/${sale2.json().id}/receipt` });
    expect(receiptRes.statusCode).toBe(200);
    const receipt = receiptRes.json() as { number: string; text: string; branding: { brand_name: string }; payments: { tender_type: string; amount: string; store_credit_code: string | null }[] };
    expect(receipt.number).toBe(sale2.json().number);
    expect(receipt.text).toContain(receipt.branding.brand_name);
    expect(receipt.text).toContain('Sale #');
    expect(receipt.text).toContain('Credit belt');
    expect(receipt.text).toContain('25.00');
    expect(receipt.text).toContain('Store credit');
    expect(receipt.text).toContain(code);
    expect(receipt.text).toContain('Thanks for shopping');
    expect(receipt.text).toContain('No refunds after 30 days');
    expect(receipt.payments).toEqual(expect.arrayContaining([
      expect.objectContaining({ tender_type: 'store_credit', amount: '15.00', store_credit_code: code }),
      expect.objectContaining({ tender_type: 'cash', amount: '10.00' }),
    ]));
    expect((await techInject({ method: 'GET', url: `/api/v1/pos/sales/${sale2.json().id}/receipt` })).statusCode).toBe(200);
    expect((await otherManagerInject({ method: 'GET', url: `/api/v1/pos/sales/${sale2.json().id}/receipt` })).statusCode).toBe(403);

    // Refund receipt: store credit code and tender from stored rows, branding, RBAC, and list.
    const refundReceiptRes = await inject({ method: 'GET', url: `/api/v1/pos/refunds/${refund.json().id}/receipt` });
    expect(refundReceiptRes.statusCode).toBe(200);
    const refundReceipt = refundReceiptRes.json() as { refund_id: string; sale_number: string; subtotal: string; tax_amount: string; total: string; text: string; payments: { tender_type: string; amount: string; store_credit_code: string | null }[] };
    expect(refundReceipt).toMatchObject({
      refund_id: refund.json().id, sale_number: String(sale1.json().number), subtotal: '25.00', tax_amount: '0.00', total: '25.00',
    });
    expect(refundReceipt.text).toContain('Credit belt');
    expect(refundReceipt.text).toContain('Refund for Sale #');
    expect(refundReceipt.text).toContain('Refund store credit');
    expect(refundReceipt.text).toContain(code);
    expect(refundReceipt.text).toContain('Thanks for shopping');
    expect(refundReceipt.text).toContain('No refunds after 30 days');
    expect(refundReceipt.payments).toEqual([expect.objectContaining({ tender_type: 'store_credit', amount: '25.00', store_credit_code: code })]);
    expect((await techInject({ method: 'GET', url: `/api/v1/pos/refunds/${refund.json().id}/receipt` })).statusCode).toBe(200);
    expect((await otherManagerInject({ method: 'GET', url: `/api/v1/pos/refunds/${refund.json().id}/receipt` })).statusCode).toBe(403);
    const refundList = await inject({ method: 'GET', url: `/api/v1/pos/refunds?location_id=${location}` });
    expect(refundList.statusCode).toBe(200);
    expect(refundList.json()).toEqual([expect.objectContaining({
      id: refund.json().id, sale_number: String(sale1.json().number), total: '25.00', tax_amount: '0.00', tender_type: 'store_credit', store_credit_code: code,
    })]);
    expect(refundList.json()[0].lines).toEqual([expect.objectContaining({ description: 'Credit belt', quantity: '1', amount: '25.00', disposition: 'restock' })]);
    expect((await otherManagerInject({ method: 'GET', url: `/api/v1/pos/refunds?location_id=${location}` })).statusCode).toBe(403);

    // Z-report includes store credit tenders and drawer kicks.
    const z = await inject({ method: 'GET', url: `/api/v1/pos/sessions/${sessionId}/z-report` });
    expect(z.statusCode).toBe(200);
    expect(z.json()).toMatchObject({
      sales_count: 3, gross_sales: '75.00', refunds: '25.00', tax_amount: '0.00', net_sales: '50.00', drawer_kicks: 1,
      tenders: { cash_sales: '50.00', card_sales: '0', store_credit_sales: '25.00', store_credit_refunds: '25.00' },
    });

    // Close session (opening 100 + cash sales 50 = 150), then drawer kick is rejected.
    const close = await inject({ method: 'POST', url: `/api/v1/pos/sessions/${sessionId}/close`, payload: { counted_cash: '150.00' } });
    expect(close.statusCode).toBe(200);
    expect(close.json()).toMatchObject({ expected_cash: '150.00', variance: '0.00' });
    expect((await inject({ method: 'POST', url: `/api/v1/pos/sessions/${sessionId}/drawer-kick`, payload: { reason: 'After close' } })).statusCode).toBe(409);

    // Audit rows exist for the new actions.
    const audited = (await sql<{ action: string }>`SELECT action FROM audit_logs`.execute(database)).rows.map(row => row.action);
    for (const action of ['pos.store_credit.issue', 'pos.store_credit.redeem', 'pos.drawer.kick']) {
      expect(audited).toContain(action);
    }
  }, 60_000);
});
