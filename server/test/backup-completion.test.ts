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
import { processOffsiteQueue } from '../src/backups.js';

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `backup_completion_${randomBytes(8).toString('hex')}_test`;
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
let restoreLog = '';
let dumpFailMarker = '';
let restoreFailMarker = '';
let restoreListFailMarker = '';
let tarFailMarker = '';
let offsiteFailMarker = '';
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['DATABASE_URL', 'BACKUP_DIR', 'MEDIA_DIR', 'PG_DUMP_BIN', 'PG_RESTORE_BIN', 'PG_CREATEDB_BIN',
  'PG_DROPDB_BIN', 'PG_PSQL_BIN', 'TAR_BIN', 'BACKUP_ENCRYPTION_KEY', 'BACKUP_OFFSITE_BIN', 'BACKUP_OFFSITE_TARGET',
  'OPENSSL_BIN', 'FAKE_REMOTE_ROOT', 'FAKE_RESTORE_LOG', 'FAKE_RESTORE_FAIL', 'FAKE_RESTORE_LIST_FAIL', 'FAKE_TAR_FAIL',
  'FAKE_OFFSITE_FAIL_MARKER', 'FAKE_DUMP_FAIL_MARKER'] as const;

const asAdmin = (options: InjectOptions) => {
  if (!app) throw new Error('App not ready');
  return app.inject({ ...options, headers: { ...options.headers, cookie: adminCookie, origin: 'http://localhost:80' } });
};
const asManager = (options: InjectOptions) => {
  if (!app) throw new Error('App not ready');
  return app.inject({ ...options, headers: { ...options.headers, cookie: managerCookie, origin: 'http://localhost:80' } });
};
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const backupSettings = { enabled: true, interval_hours: 24, keep_daily: 7, keep_weekly: 4, keep_monthly: 6 };

describe('backup completion', () => {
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
    await createFirstAdmin(db, 'Backup Completion Admin', 'backup-completion-admin@example.test', 'backup-completion-password');
    app = await buildApp(db);

    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'backup-completion-admin@example.test', password: 'backup-completion-password' } });
    expect(login.statusCode).toBe(200);
    adminCookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
    const location: string = login.json().active_location_id;
    const org = (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(db)).rows[0];
    if (!org) throw new Error('Organization missing');
    organizationId = org.id;
    const manager = await asAdmin({ method: 'POST', url: '/api/v1/users', payload: { display_name: 'Completion Manager', email: 'completion-manager@example.test', password: 'backup-completion-password', role: 'Manager', location_id: location } });
    expect(manager.statusCode).toBe(201);
    const managerLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'completion-manager@example.test', password: 'backup-completion-password' } });
    expect(managerLogin.statusCode).toBe(200);
    managerCookie = String(managerLogin.headers['set-cookie']).split(';')[0] ?? '';

    tempRoot = mkdtempSync(path.join(tmpdir(), 'shopbear-backup-completion-'));
    backupDirPath = path.join(tempRoot, 'local');
    remoteRoot = path.join(tempRoot, 'remote');
    const mediaDir = path.join(tempRoot, 'media');
    const binDir = path.join(tempRoot, 'bin');
    mkdirSync(remoteRoot, { recursive: true });
    mkdirSync(mediaDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(path.join(mediaDir, 'receipt.txt'), 'receipt-content');
    restoreLog = path.join(tempRoot, 'restore.log');
    dumpFailMarker = path.join(tempRoot, 'fail-dump');
    restoreFailMarker = path.join(tempRoot, 'fail-restore');
    restoreListFailMarker = path.join(tempRoot, 'fail-restore-list');
    tarFailMarker = path.join(tempRoot, 'fail-tar');
    offsiteFailMarker = path.join(tempRoot, 'fail-offsite');

    const pgDumpScript = path.join(binDir, 'fake-pg-dump.sh');
    const pgRestoreScript = path.join(binDir, 'fake-pg-restore.sh');
    const pgCreateDbScript = path.join(binDir, 'fake-createdb.sh');
    const pgDropDbScript = path.join(binDir, 'fake-dropdb.sh');
    const pgPsqlScript = path.join(binDir, 'fake-psql.sh');
    const tarScript = path.join(binDir, 'fake-tar.sh');
    const offsiteScript = path.join(binDir, 'fake-offsite.sh');
    writeFileSync(pgDumpScript, ['#!/bin/sh', 'out=""', 'while [ "$#" -gt 0 ]; do', '  if [ "$1" = "--file" ]; then out="$2"; shift 2; else shift; fi', 'done', 'if [ -f "$FAKE_DUMP_FAIL_MARKER" ]; then echo "fake dump failed" >&2; exit 1; fi', 'printf "FAKE-PG-DUMP-DATA\\n" > "$out"', ''].join('\n'));
    writeFileSync(pgRestoreScript, [
      '#!/bin/sh',
      'if [ "$1" = "--list" ]; then',
      '  if [ -f "$FAKE_RESTORE_LIST_FAIL" ]; then echo "fake restore list failed" >&2; exit 1; fi',
      '  echo "FAKE TOC"',
      '  exit 0',
      'fi',
      'echo "$@" >> "$FAKE_RESTORE_LOG"',
      'if [ -f "$FAKE_RESTORE_FAIL" ]; then echo "fake restore failed" >&2; exit 1; fi',
      'exit 0',
      '',
    ].join('\n'));
    writeFileSync(pgCreateDbScript, ['#!/bin/sh', 'echo "createdb:$@" >> "$FAKE_RESTORE_LOG"', 'exit 0', ''].join('\n'));
    writeFileSync(pgDropDbScript, ['#!/bin/sh', 'echo "dropdb:$@" >> "$FAKE_RESTORE_LOG"', 'exit 0', ''].join('\n'));
    writeFileSync(pgPsqlScript, ['#!/bin/sh', 'echo "psql:$@" >> "$FAKE_RESTORE_LOG"', 'echo "42:1"', 'exit 0', ''].join('\n'));
    writeFileSync(tarScript, ['#!/bin/sh', 'if [ -f "$FAKE_TAR_FAIL" ]; then echo "fake tar failed" >&2; exit 1; fi', 'exec /usr/bin/tar "$@"', ''].join('\n'));
    writeFileSync(offsiteScript, [
      '#!/bin/sh',
      'if [ -f "$FAKE_OFFSITE_FAIL_MARKER" ]; then echo "fake offsite upload failed" >&2; exit 1; fi',
      'src="$2"', 'dst="$3"', 'rel="${dst#*:}"',
      'mkdir -p "$FAKE_REMOTE_ROOT/$(dirname "$rel")"',
      'cp "$src" "$FAKE_REMOTE_ROOT/$rel"',
      '',
    ].join('\n'));
    for (const script of [pgDumpScript, pgRestoreScript, pgCreateDbScript, pgDropDbScript, pgPsqlScript, tarScript, offsiteScript]) chmodSync(script, 0o755);

    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.DATABASE_URL = isolatedUrl.toString();
    process.env.BACKUP_DIR = backupDirPath;
    process.env.MEDIA_DIR = mediaDir;
    process.env.PG_DUMP_BIN = pgDumpScript;
    process.env.PG_RESTORE_BIN = pgRestoreScript;
    process.env.PG_CREATEDB_BIN = pgCreateDbScript;
    process.env.PG_DROPDB_BIN = pgDropDbScript;
    process.env.PG_PSQL_BIN = pgPsqlScript;
    process.env.TAR_BIN = tarScript;
    process.env.BACKUP_ENCRYPTION_KEY = 'completion-test-passphrase';
    process.env.BACKUP_OFFSITE_BIN = offsiteScript;
    process.env.BACKUP_OFFSITE_TARGET = 'fake:shopbear-backups';
    process.env.OPENSSL_BIN = '/usr/bin/openssl';
    process.env.FAKE_REMOTE_ROOT = remoteRoot;
    process.env.FAKE_RESTORE_LOG = restoreLog;
    process.env.FAKE_RESTORE_FAIL = restoreFailMarker;
    process.env.FAKE_RESTORE_LIST_FAIL = restoreListFailMarker;
    process.env.FAKE_TAR_FAIL = tarFailMarker;
    process.env.FAKE_OFFSITE_FAIL_MARKER = offsiteFailMarker;
    process.env.FAKE_DUMP_FAIL_MARKER = dumpFailMarker;
  });

  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) await db.destroy();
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

  it('archives the media folder and verifies the backup file', async () => {
    if (!db || !app) throw new Error('Test setup failed');
    const database = db;
    expect((await asManager({ method: 'GET', url: '/api/v1/admin/backup-targets' })).statusCode).toBe(403);
    expect((await asManager({ method: 'GET', url: '/api/v1/admin/alerts' })).statusCode).toBe(403);
    const settings = await asAdmin({ method: 'GET', url: '/api/v1/admin/backups/settings' });
    expect(settings.statusCode).toBe(200);
    expect(settings.json()).toMatchObject({ media_directory_configured: true, offsite_enabled: false });

    const run = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(run.statusCode).toBe(201);
    const body = run.json();
    expect(body.status).toBe('succeeded');
    expect(body.verified_status).toBe('verified');
    expect(body.verified_at).not.toBeNull();
    expect(body.media_file_name).toMatch(/^shopbear-\d{8}T\d{6}Z(-[0-9a-f]{6})?-media\.tar\.gz$/);
    const mediaPath = path.join(backupDirPath, body.media_file_name);
    expect(existsSync(mediaPath)).toBe(true);
    const mediaBytes = readFileSync(mediaPath);
    expect(body.media_size_bytes).toBe(mediaBytes.length);
    expect(body.media_sha256).toBe(sha256(mediaBytes));
    const listing = spawnSync('/usr/bin/tar', ['-tzf', mediaPath]);
    expect(listing.status).toBe(0);
    expect(listing.stdout.toString()).toContain('receipt.txt');

    // A tampered file fails verification until the original content is back.
    const dumpPath = path.join(backupDirPath, body.file_name);
    const original = readFileSync(dumpPath);
    writeFileSync(dumpPath, 'TAMPERED');
    const tampered = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${body.id}/verify` });
    expect(tampered.statusCode).toBe(200);
    expect(tampered.json()).toMatchObject({ verified_status: 'failed' });
    expect(tampered.json().verification_error).toContain('hash does not match');
    writeFileSync(dumpPath, original);
    const verified = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${body.id}/verify` });
    expect(verified.statusCode).toBe(200);
    expect(verified.json()).toMatchObject({ verified_status: 'verified', verification_error: null });
    expect((await asManager({ method: 'POST', url: `/api/v1/admin/backups/${body.id}/verify` })).statusCode).toBe(403);
    const audit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE organization_id=${organizationId} AND action='backup.verify'`.execute(database);
    expect(audit.rows.length).toBeGreaterThan(0);
  });

  it('test restores a backup into a scratch database and drops it', async () => {
    if (!db || !app) throw new Error('Test setup failed');
    const database = db;
    const run = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(run.statusCode).toBe(201);
    const body = run.json();
    const logLines = () => (existsSync(restoreLog) ? readFileSync(restoreLog, 'utf8').trim().split('\n').filter(Boolean) : []);
    const before = logLines().length;
    expect((await asManager({ method: 'POST', url: `/api/v1/admin/backups/${body.id}/test-restore` })).statusCode).toBe(403);
    const tested = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${body.id}/test-restore` });
    expect(tested.statusCode).toBe(200);
    const result = tested.json();
    expect(result).toMatchObject({ tested: true, file_name: body.file_name, table_count: 42, user_count: 1, cleaned_up: true });
    expect(result.scratch_database).toMatch(/^shopbear_test_restore_[0-9a-f]{12}$/);
    const after = logLines().slice(before);
    expect(after).toHaveLength(4);
    expect(after[0]).toContain('createdb:--maintenance-db');
    expect(after[0]).toContain(result.scratch_database);
    expect(after[1]).not.toContain('--clean');
    expect(after[1]).toContain(`/${result.scratch_database}`);
    expect(after[2]).toContain('psql:--dbname');
    expect(after[2]).toContain('ON_ERROR_STOP=1');
    expect(after[3]).toContain('dropdb:--maintenance-db');
    expect(after[3]).toContain(result.scratch_database);

    // A tampered file fails before any scratch database is created.
    const dumpPath = path.join(backupDirPath, body.file_name);
    const original = readFileSync(dumpPath);
    writeFileSync(dumpPath, 'TAMPERED');
    const beforeTampered = logLines().length;
    const tampered = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${body.id}/test-restore` });
    expect(tampered.statusCode).toBe(409);
    expect(tampered.json().error).toContain('hash does not match');
    expect(logLines().slice(beforeTampered)).toHaveLength(0);
    writeFileSync(dumpPath, original);

    // A failed restore still drops the scratch database.
    writeFileSync(restoreFailMarker, 'fail');
    const beforeFailed = logLines().length;
    const failed = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${body.id}/test-restore` });
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error).toContain('Test restore failed');
    rmSync(restoreFailMarker, { force: true });
    const failedLines = logLines().slice(beforeFailed);
    expect(failedLines).toHaveLength(3);
    expect(failedLines[0]).toContain('createdb:');
    expect(failedLines[1]).not.toContain('--clean');
    expect(failedLines[2]).toContain('dropdb:');
    const scratch = /shopbear_test_restore_[0-9a-f]{12}/.exec(failedLines[0] ?? '')?.[0];
    expect(scratch).toBeTruthy();
    expect(failedLines[2]).toContain(scratch);
    const audit = await sql<{ after: { tested: boolean } }>`SELECT after FROM audit_logs
      WHERE organization_id=${organizationId} AND action='backup.test_restore' AND entity_id=${body.id}`.execute(database);
    expect(audit.rows.map(row => row.after.tested)).toEqual(expect.arrayContaining([true, false]));
  });

  it('uploads the dump and media archive to the default and extra offsite targets', async () => {
    if (!db) throw new Error('Test setup failed');
    const database = db;
    expect((await asAdmin({ method: 'PUT', url: '/api/v1/admin/backups/settings', payload: { ...backupSettings, offsite_enabled: true } })).statusCode).toBe(200);

    expect((await asAdmin({ method: 'POST', url: '/api/v1/admin/backup-targets', payload: { name: '', remote_target: 'fake:a' } })).statusCode).toBe(400);
    expect((await asAdmin({ method: 'POST', url: '/api/v1/admin/backup-targets', payload: { name: 'Bad', remote_target: '--bad' } })).statusCode).toBe(400);
    expect((await asManager({ method: 'POST', url: '/api/v1/admin/backup-targets', payload: { name: 'Nope', remote_target: 'fake:nope' } })).statusCode).toBe(403);
    const targetA = await asAdmin({ method: 'POST', url: '/api/v1/admin/backup-targets', payload: { name: 'Offsite A', remote_target: 'fake:target-a' } });
    expect(targetA.statusCode).toBe(201);
    expect(targetA.json()).toMatchObject({ name: 'Offsite A', remote_target: 'fake:target-a', is_active: true, disabled_at: null });
    const targetB = await asAdmin({ method: 'POST', url: '/api/v1/admin/backup-targets', payload: { name: 'Offsite B', remote_target: 'fake:target-b' } });
    expect(targetB.statusCode).toBe(201);
    expect((await asAdmin({ method: 'POST', url: '/api/v1/admin/backup-targets', payload: { name: 'Offsite A', remote_target: 'fake:dup' } })).statusCode).toBe(409);
    const targetList = await asAdmin({ method: 'GET', url: '/api/v1/admin/backup-targets' });
    expect(targetList.statusCode).toBe(200);
    expect(targetList.json().map((row: { name: string }) => row.name)).toEqual(['Offsite A', 'Offsite B']);

    const run = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(run.statusCode).toBe(201);
    const body = run.json();
    expect(body.offsite_status).toBe('pending');
    // One default upload plus dump and media jobs for each of two targets.
    expect(await processOffsiteQueue(database)).toEqual({ processed: 5, synced: 5, failed: 0 });
    expect(existsSync(path.join(remoteRoot, 'shopbear-backups', `${body.file_name}.enc`))).toBe(true);
    expect(existsSync(path.join(remoteRoot, 'shopbear-backups', `${body.media_file_name}.enc`))).toBe(true);
    for (const root of ['target-a', 'target-b']) {
      expect(existsSync(path.join(remoteRoot, root, `${body.file_name}.enc`))).toBe(true);
      expect(existsSync(path.join(remoteRoot, root, `${body.media_file_name}.enc`))).toBe(true);
    }
    const syncs = await asAdmin({ method: 'GET', url: '/api/v1/admin/backup-target-syncs?limit=50' });
    expect(syncs.statusCode).toBe(200);
    const forRun = syncs.json().filter((row: { backup_run_id: string }) => row.backup_run_id === body.id);
    expect(forRun).toHaveLength(4);
    expect(forRun.every((row: { status: string }) => row.status === 'synced')).toBe(true);
    const targetAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE organization_id=${organizationId} AND action='backup_target.create'`.execute(database);
    expect(targetAudit.rows).toHaveLength(2);

    // Disable one target: it gets no queue rows for the next backup, then re-enable it.
    const bId: string = targetB.json().id;
    const disabled = await asAdmin({ method: 'DELETE', url: `/api/v1/admin/backup-targets/${bId}` });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toMatchObject({ id: bId, is_active: false });
    expect(disabled.json().disabled_at).not.toBeNull();
    expect((await asAdmin({ method: 'DELETE', url: `/api/v1/admin/backup-targets/${bId}` })).statusCode).toBe(409);
    expect((await asAdmin({ method: 'PATCH', url: '/api/v1/admin/backup-targets/00000000-0000-4000-8000-000000000000', payload: { is_active: true } })).statusCode).toBe(404);
    expect((await asAdmin({ method: 'PATCH', url: `/api/v1/admin/backup-targets/${bId}`, payload: {} })).statusCode).toBe(400);

    const secondRun = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(secondRun.statusCode).toBe(201);
    const second = secondRun.json();
    expect(await processOffsiteQueue(database)).toEqual({ processed: 3, synced: 3, failed: 0 });
    expect(existsSync(path.join(remoteRoot, 'target-b', `${second.file_name}.enc`))).toBe(false);
    const secondSyncs = await sql<{ target_id: string }>`SELECT target_id FROM backup_run_targets WHERE backup_run_id=${second.id}`.execute(database);
    expect(secondSyncs.rows.map(row => row.target_id)).toEqual([targetA.json().id, targetA.json().id]);

    const reenabled = await asAdmin({ method: 'PATCH', url: `/api/v1/admin/backup-targets/${bId}`, payload: { is_active: true, name: 'Offsite B renamed' } });
    expect(reenabled.statusCode).toBe(200);
    expect(reenabled.json()).toMatchObject({ id: bId, name: 'Offsite B renamed', is_active: true, disabled_at: null });
  });

  it('retries failed target uploads, records alerts, and supports manual sync retry', async () => {
    if (!db) throw new Error('Test setup failed');
    const database = db;
    writeFileSync(offsiteFailMarker, 'fail');
    const run = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(run.statusCode).toBe(201);
    const runId: string = run.json().id;
    for (let attempt = 1; attempt <= 5; attempt++) {
      await sql`UPDATE backup_runs SET next_offsite_attempt_at=now() WHERE id=${runId}`.execute(database);
      await sql`UPDATE backup_run_targets SET next_attempt_at=now() WHERE backup_run_id=${runId}`.execute(database);
      const result = await processOffsiteQueue(database);
      expect(result.processed).toBe(5);
      expect(result.synced).toBe(0);
      expect(result.failed).toBe(5);
    }
    const failedRun = (await sql<{ offsite_status: string; offsite_attempts: number; offsite_error: string | null }>`
      SELECT offsite_status, offsite_attempts, offsite_error FROM backup_runs WHERE id=${runId}`.execute(database)).rows[0];
    expect(failedRun?.offsite_status).toBe('failed');
    expect(failedRun?.offsite_attempts).toBe(5);
    expect(failedRun?.offsite_error).toContain('fake offsite upload failed');
    const failedTargets = (await sql<{ status: string; attempts: number }>`SELECT status, attempts FROM backup_run_targets WHERE backup_run_id=${runId}`.execute(database)).rows;
    expect(failedTargets).toHaveLength(4);
    expect(failedTargets.every(row => row.status === 'failed' && row.attempts === 5)).toBe(true);

    const alerts = await asAdmin({ method: 'GET', url: '/api/v1/admin/alerts?limit=50' });
    expect(alerts.statusCode).toBe(200);
    const offsiteAlerts = alerts.json().filter((row: { kind: string; backup_run_id: string | null }) => row.kind === 'offsite_failed' && row.backup_run_id === runId);
    expect(offsiteAlerts.length).toBe(5);
    const status = await asAdmin({ method: 'GET', url: '/api/v1/admin/status' });
    expect(status.json().unacknowledged_alerts).toBeGreaterThanOrEqual(5);

    const alertId: string = offsiteAlerts[0].id;
    expect((await asManager({ method: 'POST', url: `/api/v1/admin/alerts/${alertId}/acknowledge` })).statusCode).toBe(403);
    expect((await asAdmin({ method: 'POST', url: '/api/v1/admin/alerts/00000000-0000-4000-8000-000000000000/acknowledge' })).statusCode).toBe(404);
    const acknowledged = await asAdmin({ method: 'POST', url: `/api/v1/admin/alerts/${alertId}/acknowledge` });
    expect(acknowledged.statusCode).toBe(200);
    expect(acknowledged.json().acknowledged_at).not.toBeNull();
    expect((await asAdmin({ method: 'POST', url: `/api/v1/admin/alerts/${alertId}/acknowledge` })).statusCode).toBe(409);
    const alertAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE organization_id=${organizationId} AND action='admin_alert.acknowledge'`.execute(database);
    expect(alertAudit.rows).toHaveLength(1);

    // Manual sync retry resets the run and target jobs, then uploads everything.
    rmSync(offsiteFailMarker, { force: true });
    const synced = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${runId}/sync` });
    expect(synced.statusCode).toBe(200);
    expect(synced.json()).toMatchObject({ offsite_status: 'synced', offsite_attempts: 0, offsite_error: null });
    const targetStatuses = (await sql<{ status: string; attempts: number }>`SELECT status, attempts FROM backup_run_targets WHERE backup_run_id=${runId}`.execute(database)).rows;
    expect(targetStatuses.every(row => row.status === 'synced' && row.attempts === 0)).toBe(true);
    expect(existsSync(path.join(remoteRoot, 'target-b', `${run.json().file_name}.enc`))).toBe(true);
  });

  it('fails a backup when the media archive fails and records an alert', async () => {
    if (!db) throw new Error('Test setup failed');
    const database = db;
    writeFileSync(tarFailMarker, 'fail');
    const failed = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(failed.statusCode).toBe(502);
    expect(failed.json().error).toContain('Media archive failed');
    rmSync(tarFailMarker, { force: true });
    const list = await asAdmin({ method: 'GET', url: '/api/v1/admin/backups?limit=5' });
    expect(list.json()[0]).toMatchObject({ status: 'failed' });
    expect(list.json()[0].error).toContain('Media archive failed');
    expect(list.json()[0].media_file_name).toBeNull();
    const alerts = (await sql<{ kind: string; message: string }>`SELECT kind, message FROM admin_alerts
      WHERE organization_id=${organizationId} AND kind='backup_failed' ORDER BY created_at DESC`.execute(database)).rows;
    expect(alerts[0]?.message).toContain('Media archive failed');
  });

  it('restores a backup after a safety backup and validates confirmation', async () => {
    if (!db) throw new Error('Test setup failed');
    const database = db;
    const source = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(source.statusCode).toBe(201);
    const sourceRun = source.json();
    const before = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM backup_runs WHERE organization_id=${organizationId}`.execute(database)).rows[0]?.n ?? 0;

    expect((await asManager({ method: 'POST', url: `/api/v1/admin/backups/${sourceRun.id}/restore`, payload: { confirmation: 'RESTORE' } })).statusCode).toBe(403);
    expect((await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${sourceRun.id}/restore`, payload: { confirmation: 'restore' } })).statusCode).toBe(400);
    expect((await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${sourceRun.id}/restore`, payload: { confirmation: 'RESTORE', confirm_file_name: 'wrong.dump' } })).statusCode).toBe(400);
    expect((await asAdmin({ method: 'POST', url: '/api/v1/admin/backups/00000000-0000-4000-8000-000000000000/restore', payload: { confirmation: 'RESTORE' } })).statusCode).toBe(404);
    expect((await asAdmin({ method: 'POST', url: '/api/v1/admin/backups/not-a-uuid/restore', payload: { confirmation: 'RESTORE' } })).statusCode).toBe(400);

    const restored = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${sourceRun.id}/restore`, payload: { confirmation: 'RESTORE', confirm_file_name: sourceRun.file_name } });
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ restored: true, file_name: sourceRun.file_name });
    expect(typeof restored.json().safety_backup_id).toBe('string');
    expect(restored.json().safety_backup_id).not.toBe(sourceRun.id);
    const after = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM backup_runs WHERE organization_id=${organizationId}`.execute(database)).rows[0]?.n ?? 0;
    expect(after).toBe(before + 1);
    const safety = await sql<{ status: string; file_name: string | null }>`SELECT status, file_name FROM backup_runs WHERE id=${restored.json().safety_backup_id}`.execute(database);
    expect(safety.rows[0]?.status).toBe('succeeded');
    const log = readFileSync(restoreLog, 'utf8');
    expect(log).toContain('--clean');
    expect(log).toContain(sourceRun.file_name);
    expect(log).toContain('--dbname');
    expect(log).not.toContain('http://'); // Only the connection URL was passed; password stays out of messages.
    const restoreAudit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE organization_id=${organizationId} AND action='backup.restore'`.execute(database);
    expect(restoreAudit.rows.length).toBeGreaterThan(0);

    // A failed restore records an alert and returns 502. Use a fresh backup because retention may remove older dumps.
    const retrySource = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(retrySource.statusCode).toBe(201);
    writeFileSync(restoreFailMarker, 'fail');
    const failedRestore = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${retrySource.json().id}/restore`, payload: { confirmation: 'RESTORE' } });
    expect(failedRestore.statusCode).toBe(502);
    expect(failedRestore.json().error).toContain('Restore failed');
    expect(failedRestore.json().error).not.toContain('completion-test');
    rmSync(restoreFailMarker, { force: true });
    const restoreAlerts = (await sql<{ kind: string }>`SELECT kind FROM admin_alerts WHERE organization_id=${organizationId} AND kind='restore_failed'`.execute(database)).rows;
    expect(restoreAlerts).toHaveLength(1);

    // Restoring a failed run is rejected.
    const failedRun = await sql<{ id: string }>`SELECT id FROM backup_runs WHERE organization_id=${organizationId} AND status='failed' AND error NOT LIKE 'Restore%' ORDER BY started_at DESC LIMIT 1`.execute(database);
    if (failedRun.rows[0]) {
      expect((await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${failedRun.rows[0].id}/restore`, payload: { confirmation: 'RESTORE' } })).statusCode).toBe(409);
    }
    // Missing sign-in.
    expect((await app?.inject({ method: 'POST', url: `/api/v1/admin/backups/${sourceRun.id}/restore`, headers: { origin: 'http://localhost:80' }, payload: { confirmation: 'RESTORE' } }))?.statusCode).toBe(401);
    expect((await app?.inject({ method: 'GET', url: '/api/v1/admin/alerts' }))?.statusCode).toBe(401);
  });

  it('blocks restore for missing or changed files, safety backup failures, busy backups, and PIN sessions', async () => {
    if (!db || !app) throw new Error('Test setup failed');
    const database = db;
    const restoreLogText = () => existsSync(restoreLog) ? readFileSync(restoreLog, 'utf8') : '';
    const runCount = async () => (await sql<{ n: number }>`SELECT count(*)::int AS n FROM backup_runs WHERE organization_id=${organizationId}`.execute(database)).rows[0]?.n ?? 0;

    // A changed backup file is rejected before any safety backup or restore command runs.
    const source = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(source.statusCode).toBe(201);
    const sourceRun = source.json();
    const dumpPath = path.join(backupDirPath, sourceRun.file_name);
    const original = readFileSync(dumpPath);
    writeFileSync(dumpPath, 'TAMPERED');
    let beforeRuns = await runCount();
    let beforeLog = restoreLogText();
    const tampered = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${sourceRun.id}/restore`, payload: { confirmation: 'RESTORE' } });
    expect(tampered.statusCode).toBe(409);
    expect(tampered.json().error).toContain('hash does not match');
    expect(await runCount()).toBe(beforeRuns);
    expect(restoreLogText()).toBe(beforeLog);
    writeFileSync(dumpPath, original);

    // A missing backup file is rejected before any safety backup or restore command runs.
    rmSync(dumpPath, { force: true });
    beforeRuns = await runCount();
    beforeLog = restoreLogText();
    const missing = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${sourceRun.id}/restore`, payload: { confirmation: 'RESTORE' } });
    expect(missing.statusCode).toBe(409);
    expect(missing.json().error).toContain('missing from local storage');
    expect(await runCount()).toBe(beforeRuns);
    expect(restoreLogText()).toBe(beforeLog);

    // A failed safety backup stops the restore and leaves an audit row.
    const clean = await asAdmin({ method: 'POST', url: '/api/v1/admin/backups' });
    expect(clean.statusCode).toBe(201);
    const cleanRun = clean.json();
    writeFileSync(dumpFailMarker, 'fail');
    beforeRuns = await runCount();
    beforeLog = restoreLogText();
    const failedSafety = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${cleanRun.id}/restore`, payload: { confirmation: 'RESTORE' } });
    expect(failedSafety.statusCode).toBe(502);
    expect(failedSafety.json().error).toContain('Safety backup before restore failed; the restore was not started');
    expect(failedSafety.json().error).not.toContain('completion-test');
    expect(await runCount()).toBe(beforeRuns + 1);
    expect(restoreLogText()).toBe(beforeLog);
    const safetyAudit = await sql<{ after: { status: string; stage: string } }>`SELECT after FROM audit_logs
      WHERE organization_id=${organizationId} AND action='backup.restore' ORDER BY created_at DESC LIMIT 1`.execute(database);
    expect(safetyAudit.rows[0]?.after).toMatchObject({ status: 'failed', stage: 'safety_backup' });
    rmSync(dumpFailMarker, { force: true });

    // A running backup blocks the restore with a clear 409 instead of starting a restore.
    const running = await sql<{ id: string }>`INSERT INTO backup_runs(organization_id, trigger, status, file_name)
      VALUES (${organizationId}, 'manual', 'running', 'synthetic-running.dump') RETURNING id`.execute(database);
    try {
      beforeLog = restoreLogText();
      const busy = await asAdmin({ method: 'POST', url: `/api/v1/admin/backups/${cleanRun.id}/restore`, payload: { confirmation: 'RESTORE' } });
      expect(busy.statusCode).toBe(409);
      expect(busy.json().error).toContain('Restore was not started');
      expect(busy.json().error).toContain('backup is already running');
      expect(restoreLogText()).toBe(beforeLog);
    } finally {
      await sql`DELETE FROM backup_runs WHERE id=${running.rows[0]?.id}`.execute(database);
    }

    // A SuperAdmin signed in with a PIN cannot restore; the password session is required.
    const adminUser = (await sql<{ id: string }>`SELECT id FROM users WHERE email='backup-completion-admin@example.test'`.execute(database)).rows[0];
    expect(adminUser?.id).toBeTruthy();
    expect((await asAdmin({ method: 'POST', url: `/api/v1/users/${adminUser?.id}/pin`, payload: { pin: '1234' } })).statusCode).toBe(200);
    const pinLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/pin', headers: { origin: 'http://localhost:80' }, payload: { pin: '1234' } });
    expect(pinLogin.statusCode).toBe(200);
    const pinCookie = String(pinLogin.headers['set-cookie']).split(';')[0] ?? '';
    const pinRestore = await app.inject({ method: 'POST', url: `/api/v1/admin/backups/${cleanRun.id}/restore`,
      headers: { cookie: pinCookie, origin: 'http://localhost:80' }, payload: { confirmation: 'RESTORE' } });
    expect(pinRestore.statusCode).toBe(403);
  });
});
