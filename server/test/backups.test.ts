import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InjectOptions } from 'light-my-request';
import pg from 'pg';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/database.js';
import { migrate } from '../src/migrations.js';
import { seed } from '../src/seed.js';
import { createFirstAdmin } from '../src/first-admin.js';
import { applyRetention, getSettings, processOffsiteQueue } from '../src/backups.js';

// A new database on the dedicated test server keeps this file independent of other workers.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `backups_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;

let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let adminCookie = '';
let managerCookie = '';
let organizationId = '';
let tempRoot = '';
let backupDirPath = '';
let remoteRoot = '';
let dumpFailMarker = '';
let offsiteFailMarker = '';
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['DATABASE_URL', 'BACKUP_DIR', 'PG_DUMP_BIN', 'BACKUP_ENCRYPTION_KEY', 'BACKUP_OFFSITE_BIN', 'BACKUP_OFFSITE_TARGET',
  'OPENSSL_BIN', 'FAKE_DUMP_FAIL_MARKER', 'FAKE_OFFSITE_FAIL_MARKER', 'FAKE_REMOTE_ROOT'] as const;

const asAdmin = (options: InjectOptions) => {
  if (!app) throw new Error('App not ready');
  return app.inject({ ...options, headers: { ...options.headers, cookie: adminCookie, origin: 'http://localhost:80' } });
};
const asManager = (options: InjectOptions) => {
  if (!app) throw new Error('App not ready');
  return app.inject({ ...options, headers: { ...options.headers, cookie: managerCookie, origin: 'http://localhost:80' } });
};

describe('automated backups and admin console', () => {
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
    await createFirstAdmin(db, 'Backup Admin', 'backup-admin@example.test', 'backup-test-password');
    app = await buildApp(db);

    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'backup-admin@example.test', password: 'backup-test-password' } });
    expect(login.statusCode).toBe(200);
    adminCookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
    const location: string = login.json().active_location_id;
    const org = (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(db)).rows[0];
    if (!org) throw new Error('Organization missing');
    organizationId = org.id;

    const createdManager = await asAdmin({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Backup Manager', email: 'backup-manager@example.test', password: 'backup-test-password', role: 'Manager', location_id: location } });
    expect(createdManager.statusCode).toBe(201);
    const managerLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'backup-manager@example.test', password: 'backup-test-password' } });
    expect(managerLogin.statusCode).toBe(200);
    managerCookie = String(managerLogin.headers['set-cookie']).split(';')[0] ?? '';

    tempRoot = mkdtempSync(path.join(tmpdir(), 'shopbear-backup-test-'));
    backupDirPath = path.join(tempRoot, 'local');
    remoteRoot = path.join(tempRoot, 'remote');
    const binDir = path.join(tempRoot, 'bin');
    mkdirSync(remoteRoot, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    dumpFailMarker = path.join(tempRoot, 'fail-dump');
    offsiteFailMarker = path.join(tempRoot, 'fail-offsite');
    const pgDumpScript = path.join(binDir, 'fake-pg-dump.sh');
    const offsiteScript = path.join(binDir, 'fake-offsite.sh');
    writeFileSync(pgDumpScript, [
      '#!/bin/sh',
      'out=""',
      'dsn="$6"',
      'while [ "$#" -gt 0 ]; do',
      '  if [ "$1" = "--file" ]; then out="$2"; shift 2; else shift; fi',
      'done',
      'if [ -f "$FAKE_DUMP_FAIL_MARKER" ]; then echo "fake dump failed for $dsn" >&2; exit 1; fi',
      'printf "FAKE-PG-DUMP-DATA\\n" > "$out"',
      '',
    ].join('\n'));
    writeFileSync(offsiteScript, [
      '#!/bin/sh',
      'if [ -f "$FAKE_OFFSITE_FAIL_MARKER" ]; then echo "fake offsite upload failed" >&2; exit 1; fi',
      'src="$2"',
      'dst="$3"',
      'rel="${dst#*:}"',
      'mkdir -p "$FAKE_REMOTE_ROOT/$(dirname "$rel")"',
      'cp "$src" "$FAKE_REMOTE_ROOT/$rel"',
      '',
    ].join('\n'));
    chmodSync(pgDumpScript, 0o755);
    chmodSync(offsiteScript, 0o755);

    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.DATABASE_URL = isolatedUrl.toString();
    process.env.BACKUP_DIR = backupDirPath;
    process.env.PG_DUMP_BIN = pgDumpScript;
    process.env.BACKUP_ENCRYPTION_KEY = 'backup-test-passphrase';
    process.env.BACKUP_OFFSITE_BIN = offsiteScript;
    process.env.BACKUP_OFFSITE_TARGET = 'fake:shopbear-backups';
    process.env.OPENSSL_BIN = '/usr/bin/openssl';
    process.env.FAKE_DUMP_FAIL_MARKER = dumpFailMarker;
    process.env.FAKE_OFFSITE_FAIL_MARKER = offsiteFailMarker;
    process.env.FAKE_REMOTE_ROOT = remoteRoot;
  });

  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          for (let i = 0; i < 17; i++) await migrate(db, 'down');
        } finally { await db.destroy(); }
      }
    } finally {
      for (const key of ENV_KEYS) {
        const value = savedEnv[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('enforces admin RBAC and returns settings and status', async () => {
    if (!db || !app) throw new Error('Backup test setup failed');
    const database = db;
    const payload = { enabled: true, interval_hours: 24, keep_daily: 7, keep_weekly: 4, keep_monthly: 6, offsite_enabled: false };
    expect((await app.inject({ method: 'GET', url: '/api/v1/admin/backups' })).statusCode).toBe(401);
    expect((await asManager({ method: 'GET', url: '/api/v1/admin/backups' })).statusCode).toBe(403);
    expect((await asManager({ method: 'GET', url: '/api/v1/admin/status' })).statusCode).toBe(403);
    expect((await asManager({ method: 'POST', url: '/api/v1/admin/backups' })).statusCode).toBe(403);
    expect((await asManager({ method: 'GET', url: '/api/v1/admin/backups/settings' })).statusCode).toBe(403);
    expect((await asManager({ method: 'PUT', url: '/api/v1/admin/backups/settings', payload })).statusCode).toBe(403);
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM role_permissions WHERE role_code='SuperAdmin' AND permission_code IN ('backups.read','backups.manage')`.execute(database)).rows[0]?.n).toBe(2);
    expect((await sql<{ n: number }>`SELECT count(*)::int AS n FROM role_permissions WHERE role_code<>'SuperAdmin' AND permission_code IN ('backups.read','backups.manage')`.execute(database)).rows[0]?.n).toBe(0);

    const settings = await asAdmin({ method: 'GET', url: '/api/v1/admin/backups/settings' });
    expect(settings.statusCode).toBe(200);
    expect(settings.json()).toMatchObject({ enabled: true, interval_hours: 24, keep_daily: 7, keep_weekly: 4, keep_monthly: 6, offsite_enabled: false, offsite_configured: true });
    const status = await asAdmin({ method: 'GET', url: '/api/v1/admin/status' });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ status: 'ok', database: 'connected', migration_count: 17, backup_total: 0, last_successful_backup_at: null, last_backup_status: null, pending_offsite: 0 });
  });

  it('runs a manual backup and uploads an encrypted copy offsite', async () => {
    if (!db) throw new Error('Backup test setup failed');
    const database = db;
    const updated = await asAdmin({ method: 'PUT', url: '/api/v1/admin/backups/settings', payload: { enabled: true, interval_hours: 24, keep_daily: 7, keep_weekly: 4, keep_monthly: 6, offsite_enabled: true } });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().offsite_enabled).toBe(true);

    const run = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(run.statusCode).toBe(201);
    const body = run.json();
    expect(body.status).toBe('succeeded');
    expect(body.offsite_status).toBe('pending');
    expect(body.file_name).toMatch(/^shopbear-\d{8}T\d{6}Z(-[0-9a-f]{6})?\.dump$/);
    const localPath = path.join(backupDirPath, body.file_name);
    expect(existsSync(localPath)).toBe(true);
    const localBytes = readFileSync(localPath);
    expect(localBytes.toString('utf8')).toBe('FAKE-PG-DUMP-DATA\n');
    expect(body.size_bytes).toBe(localBytes.length);
    expect(body.sha256).toBe(createHash('sha256').update(localBytes).digest('hex'));

    expect(await processOffsiteQueue(database)).toEqual({ processed: 1, synced: 1, failed: 0 });
    const list = await asAdmin({ method: 'GET', url: '/api/v1/admin/backups' });
    expect(list.statusCode).toBe(200);
    const synced = list.json().find((row: { id: string }) => row.id === body.id);
    expect(synced.offsite_status).toBe('synced');
    expect(synced.offsite_synced_at).not.toBeNull();
    expect(synced.offsite_attempts).toBe(0);

    const remotePath = path.join(remoteRoot, 'shopbear-backups', `${body.file_name}.enc`);
    expect(existsSync(remotePath)).toBe(true);
    expect(readFileSync(remotePath).subarray(0, 8).toString('binary')).toBe('Salted__');
    const decrypted = spawnSync('/usr/bin/openssl', ['enc', '-d', '-aes-256-cbc', '-pbkdf2', '-iter', '200000', '-pass', 'env:BACKUP_ENCRYPTION_KEY', '-in', remotePath], {
      env: { ...process.env, BACKUP_ENCRYPTION_KEY: 'backup-test-passphrase' },
    });
    expect(decrypted.status).toBe(0);
    expect(decrypted.stdout.equals(localBytes)).toBe(true);

    const summary = await asAdmin({ method: 'GET', url: '/api/v1/admin/status' });
    expect(summary.statusCode).toBe(200);
    expect(summary.json().backup_total).toBe(1);
    expect(summary.json().last_backup_status).toBe('succeeded');
    expect(summary.json().last_successful_backup_at).not.toBeNull();
  });

  it('retries a failed offsite upload and supports a manual sync retry', async () => {
    if (!db) throw new Error('Backup test setup failed');
    const database = db;
    type Row = { offsite_status: string; offsite_attempts: number; offsite_error: string | null; next_offsite_attempt_at: Date | null };
    const readRun = async (id: string) => (await sql<Row>`SELECT offsite_status, offsite_attempts, offsite_error, next_offsite_attempt_at
      FROM backup_runs WHERE id=${id}`.execute(database)).rows[0];

    writeFileSync(offsiteFailMarker, 'fail');
    const run = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(run.statusCode).toBe(201);
    const runId: string = run.json().id;
    expect(await processOffsiteQueue(database)).toEqual({ processed: 1, synced: 0, failed: 1 });
    let row = await readRun(runId);
    expect(row?.offsite_status).toBe('pending');
    expect(row?.offsite_attempts).toBe(1);
    expect(row?.offsite_error).toContain('fake offsite upload failed');
    expect(row?.next_offsite_attempt_at).not.toBeNull();
    expect(new Date(row?.next_offsite_attempt_at ?? 0).getTime()).toBeGreaterThan(Date.now());
    // Not due yet, so another queue pass does nothing.
    expect((await processOffsiteQueue(database)).processed).toBe(0);

    rmSync(offsiteFailMarker, { force: true });
    await sql`UPDATE backup_runs SET next_offsite_attempt_at=now() WHERE id=${runId}`.execute(database);
    expect(await processOffsiteQueue(database)).toEqual({ processed: 1, synced: 1, failed: 0 });
    row = await readRun(runId);
    expect(row?.offsite_status).toBe('synced');
    expect(row?.offsite_attempts).toBe(1);

    // Manual retry endpoint tries again immediately and clears the attempt count.
    writeFileSync(offsiteFailMarker, 'fail');
    const failedSync = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${runId}/sync` });
    expect(failedSync.statusCode).toBe(200);
    expect(failedSync.json().offsite_status).toBe('pending');
    rmSync(offsiteFailMarker, { force: true });
    const okSync = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${runId}/sync` });
    expect(okSync.statusCode).toBe(200);
    expect(okSync.json().offsite_status).toBe('synced');
    expect(okSync.json().offsite_attempts).toBe(0);
    expect((await asAdmin({ method: 'POST', url: '/api/v1/admin/backups/00000000-0000-4000-8000-000000000000/sync' })).statusCode).toBe(404);
  });

  it('records a failed dump and hides the database password', async () => {
    writeFileSync(dumpFailMarker, 'fail');
    const failed = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error).toContain('Backup failed');
    expect(failed.json().error).not.toContain('shopbear-test-only');
    rmSync(dumpFailMarker, { force: true });

    const list = await asAdmin({ method: 'GET', url: '/api/v1/admin/backups' });
    expect(list.statusCode).toBe(200);
    const row = list.json()[0];
    expect(row.status).toBe('failed');
    expect(row.offsite_status).toBe('not_configured');
    expect(row.error).toContain('***');
    expect(row.error).not.toContain('shopbear-test-only');
    expect(row.sha256).toBeNull();
    expect(existsSync(path.join(backupDirPath, row.file_name))).toBe(false);
  });

  it('rotates local backups by daily, weekly, and monthly buckets', async () => {
    if (!db) throw new Error('Backup test setup failed');
    const database = db;
    const put = await asAdmin({ method: 'PUT', url: '/api/v1/admin/backups/settings', payload: { enabled: true, interval_hours: 24, keep_daily: 2, keep_weekly: 1, keep_monthly: 1, offsite_enabled: true } });
    expect(put.statusCode).toBe(200);
    const settings = await getSettings(database, organizationId);
    expect(settings.keep_daily).toBe(2);
    // Start from a clean run list and anchor timestamps to UTC noon so the buckets do not depend on the current time.
    await sql`DELETE FROM backup_runs`.execute(database);
    const current = new Date();
    const midnight = Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate());
    const at = (days: number, hours: number) => new Date(midnight + days * 86400000 + hours * 3600000);
    const makeRun = async (name: string, startedAt: Date, createFile = true) => {
      if (createFile) writeFileSync(path.join(backupDirPath, name), `content-${name}`);
      await sql`INSERT INTO backup_runs(organization_id, trigger, status, file_name, started_at, finished_at, offsite_status)
        VALUES (${organizationId}, 'scheduled', 'succeeded', ${name}, ${startedAt}, now(), 'not_configured')`.execute(database);
    };
    await makeRun('keep-a.dump', at(0, 12));
    await makeRun('drop-b.dump', at(0, 11));
    await makeRun('keep-c.dump', at(-1, 12));
    await makeRun('drop-d.dump', at(-9, 12));
    await makeRun('drop-e.dump', at(-40, 12));
    await makeRun('drop-f.dump', at(-400, 12));
    await makeRun('missing-g.dump', at(-500, 12), false);

    const deleted = await applyRetention(database, settings);
    expect(deleted).toEqual(expect.arrayContaining(['drop-b.dump', 'drop-d.dump', 'drop-e.dump', 'drop-f.dump']));
    expect(existsSync(path.join(backupDirPath, 'keep-a.dump'))).toBe(true);
    expect(existsSync(path.join(backupDirPath, 'keep-c.dump'))).toBe(true);
    for (const name of ['drop-b.dump', 'drop-d.dump', 'drop-e.dump', 'drop-f.dump']) {
      expect(existsSync(path.join(backupDirPath, name))).toBe(false);
    }
  });
});
