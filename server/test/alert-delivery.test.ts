import { createHmac, randomBytes } from 'node:crypto';
import { createServer as createHttpServer, type IncomingHttpHeaders, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/database.js';
import { migrate } from '../src/migrations.js';
import { seed } from '../src/seed.js';
import { createFirstAdmin } from '../src/first-admin.js';
import { createAdminAlert, processAlertDeliveryQueue } from '../src/alert-delivery.js';

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `alert_delivery_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let orgId = '';

const ENV_KEYS = [
  'AUTH_SECRET', 'ALERT_EMAIL_TO', 'ALERT_WEBHOOK_URL', 'ALERT_WEBHOOK_SECRET',
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_TLS', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM',
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

const smtpMessages: { to: string; raw: string }[] = [];
let smtpServer: NetServer | undefined;
let smtpPort = 0;

const webhookRequests: { headers: IncomingHttpHeaders; body: string }[] = [];
let webhookStatus = 200;
let webhookServer: HttpServer | undefined;
let webhookUrl = '';

async function startFakeSmtp(): Promise<void> {
  const sockets = new Set<Socket>();
  smtpServer = createNetServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let buffer = '';
    let inData = false;
    let dataLines: string[] = [];
    let to = '';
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
            smtpMessages.push({ to, raw: dataLines.join('\r\n') });
            dataLines = [];
            write('250 2.0.0 queued');
          } else {
            dataLines.push(line.startsWith('.') ? line.slice(1) : line);
          }
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) write('250 fake.local');
        else if (upper.startsWith('MAIL FROM:')) write('250 2.1.0 OK');
        else if (upper.startsWith('RCPT TO:')) { to = line.slice('RCPT TO:'.length).trim(); write('250 2.1.5 OK'); }
        else if (upper === 'DATA') { inData = true; dataLines = []; write('354 End data'); }
        else if (upper === 'QUIT') { write('221 2.0.0 Bye'); socket.end(); }
        else write('500 5.5.1 Unknown command');
      }
    });
    socket.on('error', () => { sockets.delete(socket); });
  });
  await new Promise<void>(resolve => smtpServer?.listen(0, '127.0.0.1', () => resolve()));
  const address = smtpServer.address();
  smtpPort = typeof address === 'object' && address ? address.port : 0;
}

function decodeTextPart(raw: string): string {
  const marker = 'Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n';
  const start = raw.indexOf(marker);
  if (start < 0) throw new Error('Plain text MIME part is missing');
  const rest = raw.slice(start + marker.length);
  const end = rest.indexOf('\r\n\r\n--');
  const encoded = (end >= 0 ? rest.slice(0, end) : rest).replace(/\r\n/g, '');
  return Buffer.from(encoded, 'base64').toString('utf8');
}

describe('alert email and webhook delivery', () => {
  beforeAll(async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    const admin = new pg.Client({ connectionString: testUrl });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
    } finally { await admin.end(); }
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    await startFakeSmtp();
    webhookServer = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        webhookRequests.push({ headers: request.headers, body: Buffer.concat(chunks).toString('utf8') });
        response.statusCode = webhookStatus;
        response.end(webhookStatus === 200 ? 'ok' : 'webhook down');
      });
    });
    await new Promise<void>(resolve => webhookServer?.listen(0, '127.0.0.1', () => resolve()));
    const address = webhookServer.address();
    if (!address || typeof address === 'string') throw new Error('Test webhook server did not start');
    webhookUrl = `http://127.0.0.1:${address.port}/alerts`;

    db = createDatabase(isolatedUrl.toString());
    await migrate(db, 'up');
    await seed(db);
    await createFirstAdmin(db, 'Alert Admin', 'alert-admin@example.test', 'alert-test-password');
    app = await buildApp(db);
    orgId = (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(db)).rows[0]?.id ?? '';
    expect(orgId).toBeTruthy();
  });

  afterAll(async () => {
    try {
      for (const socket of [smtpServer, webhookServer]) {
        if (socket) await new Promise<void>(resolve => socket.close(() => resolve()));
      }
      if (app) await app.close();
      if (db) await db.destroy();
    } finally {
      for (const key of ENV_KEYS) {
        const value = savedEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try {
          await admin.connect();
          await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${databaseName}' AND pid<>pg_backend_pid()`);
          await admin.query(`DROP DATABASE "${databaseName}"`);
        } finally { await admin.end(); }
      }
    }
  });

  it('queues and sends backup and restore alerts by email and signed webhook, and lists delivery state', async () => {
    if (!db || !app) throw new Error('Alert delivery test setup failed');
    const database = db;
    const server = app;
    smtpMessages.length = 0;
    webhookRequests.length = 0;
    webhookStatus = 200;
    process.env.ALERT_EMAIL_TO = 'owner@example.test';
    process.env.ALERT_WEBHOOK_URL = webhookUrl;
    process.env.ALERT_WEBHOOK_SECRET = 'alert-signing-secret';
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String(smtpPort);
    process.env.SMTP_SECURE = 'false';
    process.env.SMTP_TLS = 'false';
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASSWORD;
    process.env.SMTP_FROM = 'ShopBear <alerts@example.test>';

    const backupAlertId = await createAdminAlert(database, orgId, 'backup_failed', 'Backup failed: disk full', '00000000-0000-4000-8000-000000000101');
    const restoreAlertId = await createAdminAlert(database, orgId, 'restore_failed', 'Restore failed: bad backup file', null);
    const queued = (await sql<{ alert_id: string; channel: string; status: string; attempts: number }>`SELECT alert_id, channel, status, attempts
      FROM admin_alert_deliveries WHERE alert_id IN (${backupAlertId}, ${restoreAlertId}) ORDER BY alert_id, channel`.execute(database)).rows;
    expect(queued).toHaveLength(4);
    expect(queued.every(row => row.status === 'pending' && row.attempts === 0)).toBe(true);

    const result = await processAlertDeliveryQueue(database);
    expect(result).toEqual({ processed: 4, sent: 4, failed: 0 });
    expect(smtpMessages).toHaveLength(2);
    expect(smtpMessages.every(message => message.to === '<owner@example.test>')).toBe(true);
    const emailTexts = smtpMessages.map(message => decodeTextPart(message.raw));
    expect(emailTexts.some(text => text.includes('Backup failed: disk full') && text.includes('backup_failed'))).toBe(true);
    expect(emailTexts.some(text => text.includes('Restore failed: bad backup file') && text.includes('restore_failed'))).toBe(true);

    expect(webhookRequests).toHaveLength(2);
    for (const request of webhookRequests) {
      expect(request.headers['x-shopbear-event']).toBe('admin_alert');
      expect(request.headers['x-shopbear-signature']).toBe(createHmac('sha256', 'alert-signing-secret').update(request.body).digest('hex'));
      const payload = JSON.parse(request.body) as Record<string, unknown>;
      expect(payload).toMatchObject({ event: 'admin_alert', organization_id: orgId });
      expect(['backup_failed', 'restore_failed']).toContain(payload.kind);
    }
    const payloads = webhookRequests.map(request => JSON.parse(request.body) as Record<string, unknown>);
    expect(payloads).toContainEqual(expect.objectContaining({ alert_id: backupAlertId, kind: 'backup_failed', backup_run_id: '00000000-0000-4000-8000-000000000101' }));
    expect(payloads).toContainEqual(expect.objectContaining({ alert_id: restoreAlertId, kind: 'restore_failed' }));

    const rows = (await sql<{ status: string; attempts: number; last_error: string | null; sent_at: string | null }>`SELECT status, attempts, last_error, sent_at::text AS sent_at
      FROM admin_alert_deliveries WHERE alert_id IN (${backupAlertId}, ${restoreAlertId})`.execute(database)).rows;
    expect(rows).toHaveLength(4);
    expect(rows.every(row => row.status === 'sent' && row.attempts === 1 && row.last_error === null && row.sent_at !== null)).toBe(true);

    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'alert-admin@example.test', password: 'alert-test-password' } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const listed = await server.inject({ method: 'GET', url: '/api/v1/admin/alerts?limit=50', headers: { cookie, origin: 'http://localhost:80' } });
    expect(listed.statusCode).toBe(200);
    const backupAlert = (listed.json() as { id: string; deliveries: { channel: string; status: string; attempts: number; last_error: string | null; sent_at: string | null }[] }[])
      .find(row => row.id === backupAlertId);
    expect(backupAlert?.deliveries).toHaveLength(2);
    expect(backupAlert?.deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({ channel: 'email', status: 'sent', attempts: 1, last_error: null }),
      expect.objectContaining({ channel: 'webhook', status: 'sent', attempts: 1, last_error: null }),
    ]));
  });

  it('retries a failed commerce sync alert webhook and stops after five attempts', async () => {
    if (!db) throw new Error('Alert delivery test setup failed');
    const database = db;
    delete process.env.ALERT_EMAIL_TO;
    process.env.ALERT_WEBHOOK_URL = webhookUrl;
    process.env.ALERT_WEBHOOK_SECRET = 'retry-signing-secret';
    webhookStatus = 500;
    webhookRequests.length = 0;
    const alertId = await createAdminAlert(database, orgId, 'commerce_sync_failed', 'Commerce sync job job-1 failed: store returned 500', null);
    const queued = (await sql<{ channel: string }>`SELECT channel FROM admin_alert_deliveries WHERE alert_id=${alertId}`.execute(database)).rows;
    expect(queued).toEqual([{ channel: 'webhook' }]);

    const first = await processAlertDeliveryQueue(database);
    expect(first).toEqual({ processed: 1, sent: 0, failed: 1 });
    const afterFirst = (await sql<{ status: string; attempts: number; last_error: string | null; next_attempt_at: string | null; sent_at: string | null }>`SELECT status, attempts, last_error, next_attempt_at::text AS next_attempt_at, sent_at
      FROM admin_alert_deliveries WHERE alert_id=${alertId}`.execute(database)).rows[0];
    expect(afterFirst).toMatchObject({ status: 'pending', attempts: 1, sent_at: null });
    expect(afterFirst?.last_error).toContain('status 500');
    expect(afterFirst?.next_attempt_at).not.toBeNull();
    expect(await processAlertDeliveryQueue(database)).toEqual({ processed: 0, sent: 0, failed: 0 });

    for (let attempt = 2; attempt <= 5; attempt++) {
      await sql`UPDATE admin_alert_deliveries SET next_attempt_at=now() - interval '1 second' WHERE alert_id=${alertId}`.execute(database);
      expect(await processAlertDeliveryQueue(database)).toEqual({ processed: 1, sent: 0, failed: 1 });
    }
    const failed = (await sql<{ status: string; attempts: number; last_error: string | null; next_attempt_at: string | null; sent_at: string | null }>`SELECT status, attempts, last_error, next_attempt_at::text AS next_attempt_at, sent_at
      FROM admin_alert_deliveries WHERE alert_id=${alertId}`.execute(database)).rows[0];
    expect(failed).toMatchObject({ status: 'failed', attempts: 5, next_attempt_at: null, sent_at: null });
    expect(failed?.last_error).toContain('status 500');
    expect(webhookRequests).toHaveLength(5);
    expect(webhookRequests.every(request => request.headers['x-shopbear-signature'] === createHmac('sha256', 'retry-signing-secret').update(request.body).digest('hex'))).toBe(true);

    webhookStatus = 200;
    await sql`UPDATE admin_alert_deliveries SET next_attempt_at=now() - interval '1 second' WHERE alert_id=${alertId}`.execute(database);
    expect(await processAlertDeliveryQueue(database)).toEqual({ processed: 0, sent: 0, failed: 0 });
    expect(webhookRequests).toHaveLength(5);
  });
});
