import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InjectOptions } from 'light-my-request';
import pg from 'pg';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/database.js';
import { migrate } from '../src/migrations.js';
import { seed } from '../src/seed.js';
import { createFirstAdmin } from '../src/first-admin.js';
import { discoverPrinterDevices, encodePrinterText, receiptEscpos, sendDevice } from '../src/printer.js';

// A new database on the dedicated test server keeps this file independent of other workers.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `pos_printer_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'printer-test-password';

type FakePrinter = {
  port: number;
  buffers: Buffer[];
  connectionCount: () => number;
  close: () => Promise<void>;
};
async function startFakePrinter(): Promise<FakePrinter> {
  const buffers: Buffer[] = [];
  let connections = 0;
  const sockets = new Set<Socket>();
  const server: Server = createServer(socket => {
    connections++;
    sockets.add(socket);
    const chunks: Buffer[] = [];
    socket.on('data', chunk => chunks.push(chunk));
    socket.on('end', () => {
      buffers.push(Buffer.concat(chunks));
      sockets.delete(socket);
      socket.end();
    });
    socket.on('error', () => { sockets.delete(socket); });
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => resolve()); });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    port, buffers, connectionCount: () => connections,
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
}
async function waitForNewBuffer(printer: FakePrinter, previousCount: number, timeoutMs = 2500): Promise<Buffer> {
  const start = Date.now();
  while (printer.buffers.length <= previousCount) {
    if (Date.now() - start > timeoutMs) throw new Error('Fake printer did not receive data');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return printer.buffers[previousCount] ?? Buffer.alloc(0);
}
const CUT = Buffer.from([0x1d, 0x56, 0x42, 0x00]);
const PULSE = Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]);

describe('receipt printer encoding and local devices', () => {
  it('encodes latin characters in each code page and selects the code page', () => {
    expect([...encodePrinterText('Café', 'PC437')]).toEqual([0x43, 0x61, 0x66, 0x82]);
    expect([...encodePrinterText('Café', 'CP1252')]).toEqual([0x43, 0x61, 0x66, 0xe9]);
    expect([...encodePrinterText('5€', 'PC858')]).toEqual([0x35, 0xd5]);
    expect([...encodePrinterText('5€', 'PC850')]).toEqual([0x35, 0x3f]);
    expect([...encodePrinterText('Å', 'PC850')]).toEqual([0x8f]);
    expect([...encodePrinterText('ö', 'PC437')]).toEqual([0x94]);
    const receipt = receiptEscpos('Hi', 'PC858');
    expect([...receipt.subarray(0, 5)]).toEqual([0x1b, 0x40, 0x1b, 0x74, 19]);
  });

  it('writes to a device path, reports missing devices, and discovers local devices', async () => {
    const temp = await mkdtemp(join(tmpdir(), 'shopbear-printer-'));
    try {
      const file = join(temp, 'device');
      await writeFile(file, '');
      await sendDevice(file, Buffer.from([1, 2, 3]));
      expect([...(await readFile(file))]).toEqual([1, 2, 3]);
      await expect(sendDevice(join(temp, 'missing'), Buffer.from([1]))).rejects.toMatchObject({ status: 502 });
      await mkdir(join(temp, 'usb'));
      await mkdir(join(temp, 'serial', 'by-id'), { recursive: true });
      await writeFile(join(temp, 'usb', 'lp0'), '');
      await writeFile(join(temp, 'ttyUSB0'), '');
      await writeFile(join(temp, 'ttyACM0'), '');
      await writeFile(join(temp, 'serial', 'by-id', 'usb-printer-1'), '');
      expect(await discoverPrinterDevices(temp)).toEqual([
        { path: '/dev/serial/by-id/usb-printer-1', connection_type: 'serial', label: 'Serial printer usb-printer-1' },
        { path: '/dev/ttyACM0', connection_type: 'serial', label: 'Serial printer ttyACM0' },
        { path: '/dev/ttyUSB0', connection_type: 'serial', label: 'Serial printer ttyUSB0' },
        { path: '/dev/usb/lp0', connection_type: 'usb', label: 'USB printer lp0' },
      ]);
    } finally {
      await rm(temp, { recursive: true, force: true });
    }
  });
});

describe('POS receipt printer integration', () => {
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
    await createFirstAdmin(db, 'Printer Admin', 'printer-admin@example.test', password);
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

  it('configures printers, sends drawer pulses and receipts, and reports failures', async () => {
    if (!app || !db) throw new Error('Printer test setup failed');
    const server = app;
    const database = db;
    const fake = await startFakePrinter();
    try {
      const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'printer-admin@example.test', password } });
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
      for (const [name, email, role] of [['Printer Manager', 'printer-manager@example.test', 'Manager'], ['Printer Counter', 'printer-counter@example.test', 'Counter'], ['Printer Tech', 'printer-tech@example.test', 'Tech']] as const) {
        expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
      }
      const managerInject = await loginAs('printer-manager@example.test');
      const counterInject = await loginAs('printer-counter@example.test');
      const techInject = await loginAs('printer-tech@example.test');

      // RBAC and defaults: anyone with pos.read can view, only pos.registers.manage can change.
      const defaults = await counterInject({ method: 'GET', url: `/api/v1/pos/printer?location_id=${location}` });
      expect(defaults.statusCode).toBe(200);
      expect(defaults.json()).toMatchObject({ location_id: location, host: null, port: 9100, is_enabled: true, connection_type: 'network', device_path: null, code_page: 'PC437', configured: false });
      const discovered = await managerInject({ method: 'GET', url: `/api/v1/pos/printers/discover?location_id=${location}` });
      expect(discovered.statusCode).toBe(200);
      expect(Array.isArray(discovered.json().devices)).toBe(true);
      expect((await counterInject({ method: 'GET', url: `/api/v1/pos/printers/discover?location_id=${location}` })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: `/api/v1/pos/printers/discover?location_id=${location}` })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: `/api/v1/pos/printer?location_id=${location}` })).statusCode).toBe(200);
      expect((await counterInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: '127.0.0.1', port: fake.port, is_enabled: true } })).statusCode).toBe(403);
      expect((await counterInject({ method: 'POST', url: '/api/v1/pos/printer/test', payload: { location_id: location } })).statusCode).toBe(403);
      expect((await managerInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: 'bad host', port: fake.port, is_enabled: true } })).statusCode).toBe(400);
      expect((await managerInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: '192.168.1.50/24', port: fake.port, is_enabled: true } })).statusCode).toBe(400);

      const saved = await managerInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: '127.0.0.1', port: fake.port, is_enabled: true } });
      expect(saved.statusCode).toBe(200);
      expect(saved.json()).toMatchObject({ location_id: location, host: '127.0.0.1', port: fake.port, is_enabled: true, connection_type: 'network', device_path: null, code_page: 'PC437', configured: true });

      // The selected code page is sent with ESC t before the receipt text.
      const cpSaved = await managerInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: '127.0.0.1', port: fake.port, is_enabled: true, code_page: 'CP1252' } });
      expect(cpSaved.statusCode).toBe(200);
      expect(cpSaved.json()).toMatchObject({ connection_type: 'network', code_page: 'CP1252', configured: true });
      const beforeCp = fake.buffers.length;
      expect((await managerInject({ method: 'POST', url: '/api/v1/pos/printer/test', payload: { location_id: location } })).statusCode).toBe(200);
      const cpBytes = await waitForNewBuffer(fake, beforeCp);
      expect([...cpBytes.subarray(0, 5)]).toEqual([0x1b, 0x40, 0x1b, 0x74, 0x10]);

      // Test print sends ESC/POS init, text, and cut.
      const beforeTest = fake.buffers.length;
      const test = await managerInject({ method: 'POST', url: '/api/v1/pos/printer/test', payload: { location_id: location } });
      expect(test.statusCode).toBe(200);
      expect(test.json()).toMatchObject({ sent: true });
      const testBytes = await waitForNewBuffer(fake, beforeTest);
      expect([...testBytes.subarray(0, 2)]).toEqual([0x1b, 0x40]);
      expect(testBytes.toString('latin1')).toContain('ShopBear printer test');
      expect(testBytes.subarray(testBytes.length - CUT.length).equals(CUT)).toBe(true);

      // Product, stock, register, session, and a simple sale with no tax rules.
      const belt = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'PR-BELT', name: 'Print belt', product_type: 'part_bulk', default_sale_price: '25.00', default_cost: '5.0000' } });
      expect(belt.statusCode).toBe(201);
      const beltId: string = belt.json().id;
      expect((await inject({ method: 'POST', url: '/api/v1/inventory/adjustments', payload: { location_id: location, product_id: beltId, quantity: '5', unit_cost: '5.0000', reason: 'opening' } })).statusCode).toBe(201);
      const register = await inject({ method: 'POST', url: '/api/v1/pos/registers', payload: { location_id: location, code: 'PR1', name: 'Printer register' } });
      expect(register.statusCode).toBe(201);
      const session = await inject({ method: 'POST', url: '/api/v1/pos/sessions', payload: { location_id: location, register_id: register.json().id, opening_cash: '0.00' } });
      expect(session.statusCode).toBe(201);
      const sessionId: string = session.json().id;
      // With the printer enabled, a sale prints its receipt automatically after it is saved.
      const beforeSale = fake.buffers.length;
      const sale = await counterInject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'cash', amount: '25.00' }] } });
      expect(sale.statusCode).toBe(201);
      expect(sale.json()).toMatchObject({ print_status: 'sent', print_error: null });
      const saleId: string = sale.json().id;
      const saleLineId: string = sale.json().lines[0].id;
      const autoBytes = await waitForNewBuffer(fake, beforeSale);
      expect([...autoBytes.subarray(0, 2)]).toEqual([0x1b, 0x40]);
      const autoText = autoBytes.toString('latin1');
      expect(autoText).toContain('Print belt');
      expect(autoText).toContain('Sale #');
      expect(autoText).toContain('25.00');
      expect(autoBytes.subarray(autoBytes.length - CUT.length).equals(CUT)).toBe(true);
      const autoPrintAudit = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='pos.receipt.auto_print' AND after->>'sent'='true' AND after->>'automatic'='true'`.execute(database)).rows[0]?.n;
      expect(autoPrintAudit).toBe(1);

      // Refund one unit so the refund receipt and printer paths can be checked.
      const refund = await counterInject({ method: 'POST', url: `/api/v1/pos/sales/${saleId}/refunds`, payload: {
        session_id: sessionId, lines: [{ sale_line_id: saleLineId, quantity: '1', disposition: 'restock', amount: '25.00' }], tender: { type: 'cash', amount: '25.00' },
      } });
      expect(refund.statusCode).toBe(201);
      const refundId: string = refund.json().id;
      expect((await server.inject({ method: 'GET', url: `/api/v1/pos/refunds/${refundId}/receipt`, headers: { origin: 'http://localhost:80' } })).statusCode).toBe(401);
      expect((await counterInject({ method: 'GET', url: '/api/v1/pos/refunds/00000000-0000-4000-8000-000000000000/receipt' })).statusCode).toBe(404);
      const refundReceiptRes = await techInject({ method: 'GET', url: `/api/v1/pos/refunds/${refundId}/receipt` });
      expect(refundReceiptRes.statusCode).toBe(200);
      const refundReceipt = refundReceiptRes.json();
      expect(refundReceipt).toMatchObject({
        refund_id: refundId, sale_id: saleId, sale_number: sale.json().number, subtotal: '25.00', tax_amount: '0.00', total: '25.00',
      });
      expect(refundReceipt.lines).toEqual([expect.objectContaining({ description: 'Print belt', quantity: '1', amount: '25.00', tax_amount: '0.00', disposition: 'restock' })]);
      expect(refundReceipt.payments).toEqual([expect.objectContaining({ tender_type: 'cash', amount: '25.00' })]);
      expect(refundReceipt.text).toContain('Print belt');
      expect(refundReceipt.text).toContain('Refund for Sale #');
      expect(refundReceipt.text).toContain('Refund total');
      expect(refundReceipt.text).toContain('Refund cash');
      expect(refundReceipt.text).toContain('25.00');
      const refundList = await techInject({ method: 'GET', url: `/api/v1/pos/refunds?location_id=${location}` });
      expect(refundList.statusCode).toBe(200);
      expect(refundList.json()).toEqual([expect.objectContaining({
        id: refundId, sale_id: saleId, sale_number: sale.json().number, total: '25.00', tax_amount: '0.00', tender_type: 'cash', store_credit_code: null,
      })]);
      expect(refundList.json()[0].lines).toHaveLength(1);

      // Drawer kick sends exactly the pulse bytes when the printer is configured.
      const beforeKick = fake.buffers.length;
      const kick = await counterInject({ method: 'POST', url: `/api/v1/pos/sessions/${sessionId}/drawer-kick`, payload: { reason: 'Make change' } });
      expect(kick.statusCode).toBe(201);
      expect(kick.json()).toMatchObject({ print_status: 'sent', print_error: null, escpos_command: PULSE.toString('base64') });
      const kickBytes = await waitForNewBuffer(fake, beforeKick);
      expect(kickBytes.equals(PULSE)).toBe(true);

      // Receipt print sends init, sale text, and cut; tech without pos.write is denied.
      const beforePrint = fake.buffers.length;
      const printed = await counterInject({ method: 'POST', url: `/api/v1/pos/sales/${saleId}/print` });
      expect(printed.statusCode).toBe(200);
      expect(printed.json()).toMatchObject({ printed: true, sale_id: saleId, number: sale.json().number });
      const receiptBytes = await waitForNewBuffer(fake, beforePrint);
      expect([...receiptBytes.subarray(0, 2)]).toEqual([0x1b, 0x40]);
      const receiptText = receiptBytes.toString('latin1');
      expect(receiptText).toContain('Print belt');
      expect(receiptText).toContain('Sale #');
      expect(receiptText).toContain('25.00');
      expect(receiptBytes.subarray(receiptBytes.length - CUT.length).equals(CUT)).toBe(true);
      expect((await techInject({ method: 'POST', url: `/api/v1/pos/sales/${saleId}/print` })).statusCode).toBe(403);
      const printedAudit = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='pos.receipt.print' AND after->>'sent'='true'`.execute(database)).rows[0]?.n;
      expect(printedAudit).toBe(1);

      // Refund receipt print sends init, refund text, and cut; tech without pos.write is denied.
      const beforeRefundPrint = fake.buffers.length;
      const printedRefund = await counterInject({ method: 'POST', url: `/api/v1/pos/refunds/${refundId}/print` });
      expect(printedRefund.statusCode).toBe(200);
      expect(printedRefund.json()).toMatchObject({ printed: true, refund_id: refundId, sale_id: saleId, number: sale.json().number });
      const refundBytes = await waitForNewBuffer(fake, beforeRefundPrint);
      expect([...refundBytes.subarray(0, 2)]).toEqual([0x1b, 0x40]);
      const refundText = refundBytes.toString('latin1');
      expect(refundText).toContain('Print belt');
      expect(refundText).toContain('Refund for Sale #');
      expect(refundText).toContain('Refund total');
      expect(refundText).toContain('25.00');
      expect(refundBytes.subarray(refundBytes.length - CUT.length).equals(CUT)).toBe(true);
      expect((await techInject({ method: 'POST', url: `/api/v1/pos/refunds/${refundId}/print` })).statusCode).toBe(403);
      const refundPrintedAudit = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='pos.refund_receipt.print' AND after->>'sent'='true'`.execute(database)).rows[0]?.n;
      expect(refundPrintedAudit).toBe(1);

      // Disabled printer: drawer kick is logged but not sent; receipt print is rejected; sales skip automatic print.
      expect((await managerInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: '127.0.0.1', port: fake.port, is_enabled: false } })).statusCode).toBe(200);
      const connectionsBefore = fake.connectionCount();
      const disabledKick = await counterInject({ method: 'POST', url: `/api/v1/pos/sessions/${sessionId}/drawer-kick`, payload: { reason: 'Disabled printer' } });
      expect(disabledKick.statusCode).toBe(201);
      expect(disabledKick.json()).toMatchObject({ print_status: 'not_configured', print_error: null });
      const disabledSale = await counterInject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'cash', amount: '25.00' }] } });
      expect(disabledSale.statusCode).toBe(201);
      expect(disabledSale.json()).toMatchObject({ print_status: 'not_configured', print_error: null });
      expect(fake.connectionCount()).toBe(connectionsBefore);
      expect((await counterInject({ method: 'POST', url: `/api/v1/pos/sales/${saleId}/print` })).statusCode).toBe(409);
      expect((await counterInject({ method: 'POST', url: `/api/v1/pos/refunds/${refundId}/print` })).statusCode).toBe(409);

      // Printer failure: point settings at a port with no listener.
      const closedServer = createServer();
      await new Promise<void>(resolve => { closedServer.listen(0, '127.0.0.1', () => resolve()); });
      const closedAddress = closedServer.address();
      const closedPort = typeof closedAddress === 'object' && closedAddress ? closedAddress.port : 0;
      await new Promise<void>(resolve => { closedServer.close(() => resolve()); });
      expect((await managerInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: '127.0.0.1', port: closedPort, is_enabled: true } })).statusCode).toBe(200);
      const failedPrint = await counterInject({ method: 'POST', url: `/api/v1/pos/sales/${saleId}/print` });
      expect(failedPrint.statusCode).toBe(502);
      expect((await counterInject({ method: 'POST', url: `/api/v1/pos/refunds/${refundId}/print` })).statusCode).toBe(502);
      const failedKick = await counterInject({ method: 'POST', url: `/api/v1/pos/sessions/${sessionId}/drawer-kick`, payload: { reason: 'Offline printer' } });
      expect(failedKick.statusCode).toBe(201);
      expect(failedKick.json().print_status).toBe('failed');
      expect(typeof failedKick.json().print_error).toBe('string');
      expect(failedKick.json().print_error.length).toBeGreaterThan(0);
      // An offline printer does not fail the sale; the sale is saved and the print error is returned.
      const failedSale = await counterInject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'cash', amount: '25.00' }] } });
      expect(failedSale.statusCode).toBe(201);
      expect(failedSale.json().print_status).toBe('failed');
      expect(failedSale.json().print_error.length).toBeGreaterThan(0);
      const failedAutoAudit = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='pos.receipt.auto_print' AND after->>'sent'='false' AND after->>'automatic'='true'`.execute(database)).rows[0]?.n;
      expect(failedAutoAudit).toBe(1);
      const failedAudit = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='pos.receipt.print' AND after->>'sent'='false'`.execute(database)).rows[0]?.n;
      expect(failedAudit).toBe(1);
      const failedRefundAudit = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='pos.refund_receipt.print' AND after->>'sent'='false'`.execute(database)).rows[0]?.n;
      expect(failedRefundAudit).toBe(1);

      // Cleared host: not configured.
      expect((await managerInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: null, port: 9100, is_enabled: true } })).statusCode).toBe(200);
      expect((await counterInject({ method: 'POST', url: `/api/v1/pos/sales/${saleId}/print` })).statusCode).toBe(409);
      expect((await counterInject({ method: 'POST', url: `/api/v1/pos/refunds/${refundId}/print` })).statusCode).toBe(409);
      const clearedKick = await counterInject({ method: 'POST', url: `/api/v1/pos/sessions/${sessionId}/drawer-kick`, payload: { reason: 'No printer' } });
      expect(clearedKick.statusCode).toBe(201);
      expect(clearedKick.json().print_status).toBe('not_configured');
      const clearedSale = await counterInject({ method: 'POST', url: '/api/v1/pos/sales', payload: { session_id: sessionId, lines: [{ product_id: beltId, quantity: '1', unit_price: '25.00' }], tenders: [{ type: 'cash', amount: '25.00' }] } });
      expect(clearedSale.statusCode).toBe(201);
      expect(clearedSale.json()).toMatchObject({ print_status: 'not_configured', print_error: null });

      // Serial and USB connections use a local device path; bad paths are rejected.
      expect((await managerInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: null, port: 9100, is_enabled: true, connection_type: 'usb', device_path: '/etc/passwd' } })).statusCode).toBe(400);
      expect((await managerInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: null, port: 9100, is_enabled: true, connection_type: 'serial', device_path: '/dev/ttyUSB0/../etc' } })).statusCode).toBe(400);
      expect((await managerInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: null, port: 9100, is_enabled: true, connection_type: 'serial', device_path: '/dev/ttyUSB99', code_page: 'PC858' } })).statusCode).toBe(200);
      const serialSaved = await managerInject({ method: 'GET', url: `/api/v1/pos/printer?location_id=${location}` });
      expect(serialSaved.json()).toMatchObject({ connection_type: 'serial', device_path: '/dev/ttyUSB99', code_page: 'PC858', configured: true });
      expect((await counterInject({ method: 'POST', url: `/api/v1/pos/sales/${saleId}/print` })).statusCode).toBe(502);
      const serialKick = await counterInject({ method: 'POST', url: `/api/v1/pos/sessions/${sessionId}/drawer-kick`, payload: { reason: 'Serial offline' } });
      expect(serialKick.statusCode).toBe(201);
      expect(serialKick.json().print_status).toBe('failed');
      expect(serialKick.json().print_error.length).toBeGreaterThan(0);
      const usbNull = await managerInject({ method: 'PUT', url: '/api/v1/pos/printer', payload: { location_id: location, host: null, port: 9100, is_enabled: true, connection_type: 'usb', device_path: null } });
      expect(usbNull.json()).toMatchObject({ connection_type: 'usb', device_path: null, configured: false });
      expect((await counterInject({ method: 'POST', url: `/api/v1/pos/sales/${saleId}/print` })).statusCode).toBe(409);
    } finally {
      await fake.close();
    }
  }, 60_000);
});
