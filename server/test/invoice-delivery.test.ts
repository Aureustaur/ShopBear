import { randomBytes } from 'node:crypto';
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
import { processInvoiceEmailQueue } from '../src/invoice-delivery.js';
import { invoicePrintCsp } from '../src/invoice-print.js';

// A new database on the dedicated test server keeps this file independent of other workers.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `invoice_delivery_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'invoice-mail-test-password';
const ENV_KEYS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_TLS', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM'] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

type FakeMessage = { from: string; to: string; raw: string };
type FakeSmtp = {
  port: number;
  messages: FakeMessage[];
  authTokens: string[];
  failData: boolean;
  close: () => Promise<void>;
};

async function startFakeSmtp(): Promise<FakeSmtp> {
  const sockets = new Set<Socket>();
  const fake: FakeSmtp = {
    port: 0, messages: [], authTokens: [], failData: false,
    close: () => new Promise<void>(resolve => {
      for (const socket of sockets) socket.destroy();
      server.close(() => resolve());
    }),
  };
  const server: Server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    let inData = false;
    let dataLines: string[] = [];
    let from = '';
    let to = '';
    let authed = false;
    const write = (line: string) => { socket.write(`${line}\r\n`); };
    write('220 fake.local ESMTP ready');
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\r\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        index = buffer.indexOf('\r\n');
        if (inData) {
          if (line === '.') {
            inData = false;
            fake.messages.push({ from, to, raw: dataLines.join('\r\n') });
            dataLines = [];
            write('250 2.0.0 queued');
          } else {
            dataLines.push(line.startsWith('.') ? line.slice(1) : line);
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-fake.local\r\n250-AUTH PLAIN\r\n250 SIZE 10485760\r\n');
        } else if (upper.startsWith('AUTH PLAIN ')) {
          const token = line.slice('AUTH PLAIN '.length).trim();
          fake.authTokens.push(token);
          const decoded = Buffer.from(token, 'base64').toString('utf8');
          if (decoded === '\0mailer\0smtp-test-password') {
            authed = true;
            write('235 2.7.0 Authentication successful');
          } else {
            write('535 5.7.8 Authentication failed');
          }
        } else if (!authed) {
          write('530 5.7.0 Authentication required');
        } else if (upper.startsWith('MAIL FROM:')) {
          from = line.slice('MAIL FROM:'.length).trim();
          write('250 2.1.0 OK');
        } else if (upper.startsWith('RCPT TO:')) {
          to = line.slice('RCPT TO:'.length).trim();
          write('250 2.1.5 OK');
        } else if (upper === 'DATA') {
          if (fake.failData) { write('451 4.3.0 Temporary failure'); continue; }
          inData = true;
          dataLines = [];
          write('354 End data with <CR><LF>.<CR><LF>');
        } else if (upper === 'QUIT') {
          write('221 2.0.0 Bye');
          socket.end();
        } else {
          write('500 5.5.1 Unknown command');
        }
      }
    });
    socket.on('error', () => { sockets.delete(socket); });
  });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => resolve()); });
  const address = server.address();
  fake.port = typeof address === 'object' && address ? address.port : 0;
  return fake;
}

function pdfStructure(pdf: Buffer): string {
  const latin = pdf.toString('latin1');
  expect(latin.startsWith('%PDF-1.4\n')).toBe(true);
  expect(latin.endsWith('%%EOF\n')).toBe(true);
  const match = /startxref\n(\d+)\n%%EOF\n$/.exec(latin);
  expect(match).not.toBeNull();
  expect(latin.slice(Number(match?.[1]), Number(match?.[1]) + 4)).toBe('xref');
  return latin;
}

function pageCount(latin: string): number {
  const match = /\/Type \/Pages \/Kids \[[^\]]*\] \/Count (\d+)/.exec(latin);
  if (!match) throw new Error('PDF page tree missing');
  return Number(match[1]);
}

function mimePart(raw: string, contentType: RegExp): string {
  const marker = new RegExp(`Content-Type: ${contentType.source}[^\\r\\n]*\\r\\n`).exec(raw);
  if (!marker) throw new Error(`MIME part missing: ${contentType.source}`);
  const section = raw.slice(marker.index + marker[0].length);
  const headerEnd = section.indexOf('\r\n\r\n');
  if (headerEnd < 0 || !section.slice(0, headerEnd).includes('Content-Transfer-Encoding: base64')) {
    throw new Error(`MIME headers invalid: ${contentType.source}`);
  }
  const rest = section.slice(headerEnd + 4);
  const bodyEnd = rest.indexOf('\r\n\r\n');
  const encoded = (bodyEnd >= 0 ? rest.slice(0, bodyEnd) : rest).replace(/\r\n/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(encoded)) throw new Error(`MIME body invalid: ${contentType.source}`);
  return encoded;
}

describe('invoice PDF generation and email delivery', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: testUrl });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
    } finally { await admin.end(); }
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    db = createDatabase(isolatedUrl.toString());
    await migrate(db, 'up');
    await seed(db);
    await createFirstAdmin(db, 'Invoice Mail Admin', 'invoice-mail-admin@example.test', password);
    app = await buildApp(db);
  });

  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          for (let i = 0; i < 19; i++) {
            try { await migrate(db, 'down'); } catch { break; }
          }
        } finally { await db.destroy(); }
      }
    } finally {
      for (const key of ENV_KEYS) {
        const value = savedEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('downloads white-label PDFs, queues SMTP email with retries, and records delivery history', async () => {
    if (!app || !db) throw new Error('Invoice delivery test setup failed');
    const server = app;
    const database = db;
    const fake = await startFakeSmtp();
    try {
      process.env.SMTP_HOST = '127.0.0.1';
      process.env.SMTP_PORT = String(fake.port);
      process.env.SMTP_SECURE = 'false';
      process.env.SMTP_TLS = 'false';
      process.env.SMTP_USER = 'mailer';
      process.env.SMTP_PASSWORD = 'smtp-test-password';
      process.env.SMTP_FROM = 'Acme Auto Shop <billing@example.test>';

      const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'invoice-mail-admin@example.test', password } });
      expect(login.statusCode).toBe(200);
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
      const loginAs = async (email: string) => {
        const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
        expect(response.statusCode).toBe(200);
        const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
        return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
      };

      // White-label branding and a branch with an address.
      expect((await inject({
        method: 'PUT', url: '/api/v1/settings/branding',
        payload: {
          location_id: null, brand_name: 'Acme Auto Shop', invoice_header: 'Acme invoice header', invoice_footer: 'Acme invoice footer',
          email_footer: 'Acme email footer', support_email: 'help@acme.test', support_phone: '555-0100', website: 'https://acme.example', tax_id: 'TX-999',
        },
      })).statusCode).toBe(200);
      const branchRes = await inject({
        method: 'POST', url: '/api/v1/locations',
        payload: { name: 'Acme Branch', code: 'ACME', region: 'CA', county: 'Los Angeles', city: 'Los Angeles', address_line1: '1 Main St', postal_code: '90001', phone: '555-0199', email: 'branch@acme.test' },
      });
      expect(branchRes.statusCode).toBe(201);
      const branch: string = branchRes.json().id;
      for (const [name, email, role] of [['Mail Tech', 'mail-tech@example.test', 'Tech'], ['Mail Counter', 'mail-counter@example.test', 'Counter']] as const) {
        expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: branch } })).statusCode).toBe(201);
      }
      const techInject = await loginAs('mail-tech@example.test');
      const counterInject = await loginAs('mail-counter@example.test');

      const productRes = await inject({ method: 'POST', url: '/api/v1/inventory/products', payload: { sku: 'ACME-BMP', name: 'Acme bumper', product_type: 'part_bulk', default_sale_price: '100.00', default_cost: '40.0000' } });
      expect(productRes.statusCode).toBe(201);
      const productId: string = productRes.json().id;
      const customerRes = await inject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: branch, type: 'business', display_name: 'Buyer Co', email: 'buyer@example.test' } });
      expect(customerRes.statusCode).toBe(201);
      const customerId: string = customerRes.json().id;

      const invoiceRes = await counterInject({
        method: 'POST', url: '/api/v1/invoices',
        payload: {
          location_id: branch, customer_id: customerId,
          lines: [
            { product_id: productId, quantity: '2', unit_price: '100.00' },
            { description: 'Install labor', product_type: 'service', quantity: '1', unit_price: '50.00' },
          ],
        },
      });
      expect(invoiceRes.statusCode).toBe(201);
      const invoiceId: string = invoiceRes.json().id;
      expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/payments`, payload: { amount: '50.00', method: 'cash' } })).statusCode).toBe(200);

      // RBAC: server-rendered PDF needs invoices.read; emailing needs invoices.write.
      expect((await server.inject({ method: 'GET', url: `/api/v1/invoices/${invoiceId}/pdf` })).statusCode).toBe(401);
      const pdfRes = await techInject({ method: 'GET', url: `/api/v1/invoices/${invoiceId}/pdf` });
      expect(pdfRes.statusCode).toBe(200);
      expect(String(pdfRes.headers['content-type'])).toMatch(/^application\/pdf/);
      expect(pdfRes.headers['content-disposition']).toBe('attachment; filename="invoice-1.pdf"');
      const pdf = pdfRes.rawPayload;
      const pdfText = pdfStructure(pdf);
      expect(pageCount(pdfText)).toBe(1);
      expect(pdfText.match(/\/Type \/Page /g)).toHaveLength(1);
      expect(pdfText).toContain('Acme Auto Shop');
      expect(pdfText).toContain('Acme invoice header');
      expect(pdfText).toContain('Acme invoice footer');
      expect(pdfText).toContain('TX-999');
      expect(pdfText).toContain('Acme bumper');
      expect(pdfText).toContain('Install labor');
      expect(pdfText).toContain('No. 1');
      expect(pdfText).toContain('200.00');
      expect(pdfText).toContain('Page 1 of 1');
      expect(pdfText).not.toContain('ShopBear');

      // Printable HTML view uses the same snapshot and branding with safe headers.
      expect((await server.inject({ method: 'GET', url: `/api/v1/invoices/${invoiceId}/print` })).statusCode).toBe(401);
      const printRes = await techInject({ method: 'GET', url: `/api/v1/invoices/${invoiceId}/print` });
      expect(printRes.statusCode).toBe(200);
      expect(String(printRes.headers['content-type'])).toMatch(/^text\/html; charset=utf-8/);
      expect(printRes.headers['content-disposition']).toBe('inline; filename="invoice-1.html"');
      expect(printRes.headers['content-security-policy']).toBe(invoicePrintCsp);
      expect(printRes.headers['x-content-type-options']).toBe('nosniff');
      expect(printRes.headers['cache-control']).toBe('private, no-store');
      expect(invoicePrintCsp).toContain("default-src 'none'");
      expect(invoicePrintCsp).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
      const printHtml = printRes.body;
      expect(printHtml).toContain('<!doctype html>');
      expect(printHtml).toContain('@media print');
      expect(printHtml).toContain('Acme Auto Shop');
      expect(printHtml).toContain('Acme invoice header');
      expect(printHtml).toContain('Acme invoice footer');
      expect(printHtml).toContain('Acme email footer');
      expect(printHtml).toContain('TX-999');
      expect(printHtml).toContain('1 Main St');
      expect(printHtml).toContain('Buyer Co');
      expect(printHtml).toContain('Acme bumper');
      expect(printHtml).toContain('Install labor');
      expect(printHtml).toContain('No. 1');
      expect(printHtml).toContain('250.00');
      expect(printHtml).toContain('Payments');
      expect(printHtml).toContain('Subtotal');
      expect(printHtml).toContain('Balance due');
      expect(printHtml).toContain('Print invoice');
      expect(printHtml).not.toContain('ShopBear');

      // HTML output escapes snapshot text and shows the void reason.
      const escapeInvoice = await counterInject({
        method: 'POST', url: '/api/v1/invoices',
        payload: { location_id: branch, lines: [{ description: '<script>alert(1)</script> & "quote"', product_type: 'service', quantity: '1', unit_price: '10.00' }] },
      });
      expect(escapeInvoice.statusCode).toBe(201);
      const escapeId: string = escapeInvoice.json().id;
      expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${escapeId}/void`, payload: { reason: '<b>mistake</b>' } })).statusCode).toBe(200);
      const escapedRes = await techInject({ method: 'GET', url: `/api/v1/invoices/${escapeId}/print` });
      expect(escapedRes.statusCode).toBe(200);
      const escapedHtml = escapedRes.body;
      expect(escapedHtml).not.toContain('<script>alert(1)</script>');
      expect(escapedHtml).not.toContain('<b>mistake</b>');
      expect(escapedHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;quote&quot;');
      expect(escapedHtml).toContain('&lt;b&gt;mistake&lt;/b&gt;');
      expect(escapedHtml).toContain('VOID');

      expect((await techInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/email`, payload: {} })).statusCode).toBe(403);
      expect((await techInject({ method: 'GET', url: `/api/v1/invoices/${invoiceId}/deliveries` })).statusCode).toBe(200);
      expect((await server.inject({ method: 'GET', url: `/api/v1/invoices/${invoiceId}/deliveries` })).statusCode).toBe(401);

      // Invalid recipients and missing customer email are rejected before queueing.
      expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/email`, payload: { to: 'not-an-email' } })).statusCode).toBe(400);
      expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/email`, payload: { to: 'a@b.test\r\nBcc: x@y.test' } })).statusCode).toBe(400);
      expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/email`, payload: { note: 'x'.repeat(2001) } })).statusCode).toBe(400);
      const walkIn = await counterInject({ method: 'POST', url: '/api/v1/invoices', payload: { location_id: branch, lines: [{ description: 'Walk-in fee', product_type: 'service', quantity: '1', unit_price: '10.00' }] } });
      expect(walkIn.statusCode).toBe(201);
      expect((await counterInject({ method: 'POST', url: `/api/v1/invoices/${walkIn.json().id}/email`, payload: {} })).statusCode).toBe(409);

      // No SMTP settings: queueing is rejected with a clear message.
      delete process.env.SMTP_HOST;
      const unconfigured = await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/email`, payload: {} });
      expect(unconfigured.statusCode).toBe(409);
      expect(unconfigured.json().error).toContain('not configured');
      process.env.SMTP_HOST = '127.0.0.1';

      // Queue to the customer email, then send in the background worker.
      const queued = await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/email`, payload: {} });
      expect(queued.statusCode).toBe(202);
      const delivery = queued.json();
      expect(delivery).toMatchObject({
        invoice_id: invoiceId, location_id: branch, to_email: 'buyer@example.test', subject: 'Invoice 1 from Acme Auto Shop',
        note: null, status: 'pending', attempts: 0, last_error: null, sent_at: null, message_id: null,
      });
      expect(await processInvoiceEmailQueue(database)).toEqual({ processed: 1, sent: 1, failed: 0 });
      expect(fake.messages).toHaveLength(1);
      const sentMessage = fake.messages[0];
      if (!sentMessage) throw new Error('Fake SMTP did not receive the message');
      expect(sentMessage.from).toBe('<billing@example.test>');
      expect(sentMessage.to).toBe('<buyer@example.test>');
      const sentRaw = sentMessage.raw;
      expect(sentRaw).toContain('From: Acme Auto Shop <billing@example.test>');
      expect(sentRaw).toContain('To: <buyer@example.test>');
      expect(sentRaw).toContain('Subject: Invoice 1 from Acme Auto Shop');
      expect(sentRaw).toContain('Content-Type: multipart/mixed;');
      expect(sentRaw).not.toContain('ShopBear');
      const sentText = Buffer.from(mimePart(sentRaw, /text\/plain; charset=UTF-8/), 'base64').toString('utf8');
      const sentHtml = Buffer.from(mimePart(sentRaw, /text\/html; charset=UTF-8/), 'base64').toString('utf8');
      const attachedPdf = Buffer.from(mimePart(sentRaw, /application\/pdf; name="invoice-1\.pdf"/), 'base64');
      for (const body of [sentText, sentHtml]) {
        expect(body).toContain('Acme Auto Shop');
        expect(body).toContain('Acme invoice footer');
        expect(body).toContain('Acme email footer');
        expect(body).toContain('help@acme.test');
        expect(body).toContain('TX-999');
        expect(body).toContain('Install labor');
        expect(body).toContain('200.00');
        expect(body).not.toContain('ShopBear');
      }
      const attachedText = pdfStructure(attachedPdf);
      expect(attachedText).toContain('Acme bumper');
      expect(attachedText).toContain('Balance due');
      expect(attachedText).not.toContain('ShopBear');
      expect(fake.authTokens.length).toBeGreaterThan(0);
      expect(Buffer.from(fake.authTokens[0] ?? '', 'base64').toString('utf8')).toBe('\0mailer\0smtp-test-password');
      const messageIdMatch = /Message-ID: <([^>]+)>/.exec(sentRaw);
      expect(messageIdMatch?.[1]).toMatch(/^[0-9a-f]{24}@example\.test$/);

      const history = await counterInject({ method: 'GET', url: `/api/v1/invoices/${invoiceId}/deliveries` });
      expect(history.statusCode).toBe(200);
      expect(history.json()).toHaveLength(1);
      expect(history.json()[0]).toMatchObject({
        id: delivery.id, status: 'sent', attempts: 1, last_error: null, message_id: messageIdMatch?.[1], to_email: 'buyer@example.test',
      });
      expect(history.json()[0].sent_at).not.toBeNull();
      const auditRows = (await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_id=${delivery.id} ORDER BY created_at`.execute(database)).rows.map(row => row.action);
      expect(auditRows).toContain('invoice.email.queue');
      expect(auditRows).toContain('invoice.email.sent');

      // A custom recipient and note get queued, fail once, retry later, and send.
      const custom = await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/email`, payload: { to: 'other@example.test', note: 'Thanks for your order' } });
      expect(custom.statusCode).toBe(202);
      expect(custom.json()).toMatchObject({ to_email: 'other@example.test', note: 'Thanks for your order', status: 'pending', attempts: 0 });
      const customId: string = custom.json().id;
      fake.failData = true;
      expect(await processInvoiceEmailQueue(database)).toEqual({ processed: 1, sent: 0, failed: 1 });
      type Row = { status: string; attempts: number; last_error: string | null; next_attempt_at: Date | null; sent_at: Date | null };
      const readDelivery = async (id: string) => (await sql<Row>`SELECT status, attempts, last_error, next_attempt_at, sent_at FROM invoice_deliveries WHERE id=${id}`.execute(database)).rows[0];
      let row = await readDelivery(customId);
      expect(row?.status).toBe('pending');
      expect(row?.attempts).toBe(1);
      expect(row?.last_error).toContain('451');
      expect(row?.last_error).not.toContain('smtp-test-password');
      expect(new Date(row?.next_attempt_at ?? 0).getTime()).toBeGreaterThan(Date.now());
      expect((await processInvoiceEmailQueue(database)).processed).toBe(0);
      await sql`UPDATE invoice_deliveries SET next_attempt_at=now() WHERE id=${customId}`.execute(database);
      fake.failData = false;
      expect(await processInvoiceEmailQueue(database)).toEqual({ processed: 1, sent: 1, failed: 0 });
      row = await readDelivery(customId);
      expect(row?.status).toBe('sent');
      expect(row?.attempts).toBe(2);
      expect(row?.last_error).toBeNull();
      const customMessage = fake.messages[fake.messages.length - 1];
      if (!customMessage) throw new Error('Fake SMTP did not receive the retried message');
      expect(customMessage.to).toBe('<other@example.test>');
      const customHtml = Buffer.from(mimePart(customMessage.raw, /text\/html; charset=UTF-8/), 'base64').toString('utf8');
      const customText = Buffer.from(mimePart(customMessage.raw, /text\/plain; charset=UTF-8/), 'base64').toString('utf8');
      expect(customHtml).toContain('Thanks for your order');
      expect(customText).toContain('Thanks for your order');

      // After five failures the delivery is marked failed and is not retried again.
      const doomed = await counterInject({ method: 'POST', url: `/api/v1/invoices/${invoiceId}/email`, payload: { to: 'fail@example.test' } });
      expect(doomed.statusCode).toBe(202);
      const doomedId: string = doomed.json().id;
      fake.failData = true;
      for (let attempt = 1; attempt <= 5; attempt++) {
        await sql`UPDATE invoice_deliveries SET next_attempt_at=now() WHERE id=${doomedId}`.execute(database);
        expect(await processInvoiceEmailQueue(database)).toEqual({ processed: 1, sent: 0, failed: 1 });
      }
      row = await readDelivery(doomedId);
      expect(row?.status).toBe('failed');
      expect(row?.attempts).toBe(5);
      expect(row?.last_error).toContain('451');
      expect(row?.last_error).not.toContain('smtp-test-password');
      expect(row?.next_attempt_at).toBeNull();
      expect((await processInvoiceEmailQueue(database)).processed).toBe(0);
      fake.failData = false;
      const failedAudit = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM audit_logs WHERE action='invoice.email.failed' AND entity_id=${doomedId}`.execute(database)).rows[0]?.n;
      expect(failedAudit).toBe(1);

      // A long invoice produces a valid multi-page PDF.
      const longLines = Array.from({ length: 70 }, (_, index) => ({
        description: `Service line ${index + 1} with enough words to wrap across more than one line in the PDF table column`,
        product_type: 'service', quantity: '1', unit_price: '10.00',
      }));
      const longInvoice = await counterInject({ method: 'POST', url: '/api/v1/invoices', payload: { location_id: branch, customer_id: customerId, lines: longLines } });
      expect(longInvoice.statusCode).toBe(201);
      const longPdfRes = await techInject({ method: 'GET', url: `/api/v1/invoices/${longInvoice.json().id}/pdf` });
      expect(longPdfRes.statusCode).toBe(200);
      const longPdfText = pdfStructure(longPdfRes.rawPayload);
      const longPages = pageCount(longPdfText);
      expect(longPages).toBeGreaterThan(1);
      expect(longPdfText.match(/\/Type \/Page /g)).toHaveLength(longPages);
      expect(longPdfText).toContain(`Page ${longPages} of ${longPages}`);
    } finally {
      await fake.close();
    }
  }, 60_000);
});
