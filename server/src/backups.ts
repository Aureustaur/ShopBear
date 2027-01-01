import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { copyFile, mkdir, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, orgId, requirePermission, type Principal } from './auth.js';
import { PlatformError } from './platform.js';
import { createAdminAlert } from './alert-delivery.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;

const MAX_OFFSITE_ATTEMPTS = 5;

export const backupSettingsInput = z.object({
  enabled: z.boolean(),
  interval_hours: z.number().int().min(1).max(168),
  keep_daily: z.number().int().min(1).max(90),
  keep_weekly: z.number().int().min(1).max(52),
  keep_monthly: z.number().int().min(1).max(24),
  offsite_enabled: z.boolean(),
}).strict();

const remoteTarget = z.string().trim().min(1).max(500).refine(value => !value.startsWith('-'), 'Use an rclone target such as remote:folder');
export const backupTargetInput = z.object({
  name: z.string().trim().min(1).max(100),
  remote_target: remoteTarget,
}).strict();
export const backupTargetUpdateInput = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  remote_target: remoteTarget.optional(),
  is_active: z.boolean().optional(),
}).strict().refine(input => input.name !== undefined || input.remote_target !== undefined || input.is_active !== undefined, 'Send at least one change');
export const backupRestoreInput = z.object({
  confirmation: z.literal('RESTORE'),
  confirm_file_name: z.string().trim().min(1).max(300).optional(),
}).strict();

export type BackupSettings = {
  organization_id: string; enabled: boolean; interval_hours: number; keep_daily: number;
  keep_weekly: number; keep_monthly: number; offsite_enabled: boolean; updated_at: string;
};

function envValue(name: string): string | null {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : null;
}

function encryptionKey(): string | null {
  const value = process.env.BACKUP_ENCRYPTION_KEY;
  return value && value.length > 0 ? value : null;
}

export function backupDirectory(): string {
  return envValue('BACKUP_DIR') ?? path.resolve(process.cwd(), 'backups');
}

// Uploaded media and receipts are stored in the database and are inside every dump.
// An optional external media folder can also be archived as a separate encrypted file.
export function mediaDirectory(): string | null {
  return envValue('MEDIA_DIR');
}

export function mediaBackupConfigured(): boolean {
  const dir = mediaDirectory();
  return Boolean(dir && existsSync(dir));
}

export function offsiteConfigured(): boolean {
  return Boolean(envValue('BACKUP_OFFSITE_TARGET') && encryptionKey());
}

type ProcessResult = { code: number | null; stdout: string; stderr: string; error?: Error };

// Runs an external tool directly with no shell, so arguments are never interpreted.
function runProcess(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<ProcessResult> {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, { shell: false, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', error: error instanceof Error ? error : new Error(String(error)) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    child.stdout?.on('data', (chunk: Buffer) => { if (stdout.length < 4000) stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { if (stderr.length < 4000) stderr += chunk.toString('utf8'); });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      resolve({ code: null, stdout, stderr, error });
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    });
  });
}

// Removes the connection URL and password from any stored or returned error text.
function sanitize(message: string, dsn: string | null): string {
  let out = message;
  if (dsn) {
    out = out.split(dsn).join('***');
    try {
      const password = new URL(dsn).password;
      if (password.length >= 4) {
        for (const value of new Set([password, decodeURIComponent(password)])) out = out.split(value).join('***');
      }
    } catch { /* Keep the original text if the URL cannot be parsed. */ }
  }
  return out.trim().slice(0, 500);
}

function hashFile(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function createAlert(db: DB, org: string, kind: 'backup_failed' | 'offsite_failed' | 'restore_failed', message: string, runId: string | null): Promise<void> {
  await createAdminAlert(db, org, kind, message, runId);
}

export async function getSettings(db: DB, org?: string): Promise<BackupSettings> {
  const organization = org ?? await orgId(db);
  await sql`INSERT INTO backup_settings(organization_id) VALUES (${organization}) ON CONFLICT(organization_id) DO NOTHING`.execute(db);
  const row = (await sql<BackupSettings>`SELECT organization_id, enabled, interval_hours, keep_daily, keep_weekly, keep_monthly, offsite_enabled,
    updated_at::text AS updated_at FROM backup_settings WHERE organization_id=${organization}`.execute(db)).rows[0];
  if (!row) throw new Error('Backup settings unavailable');
  return row;
}

export async function updateSettings(db: Kysely<unknown>, p: Principal, input: z.infer<typeof backupSettingsInput>): Promise<BackupSettings> {
  await requirePermission(db, p, 'backups.manage', null);
  await getSettings(db, p.orgId);
  const row = (await sql<BackupSettings>`UPDATE backup_settings SET enabled=${input.enabled}, interval_hours=${input.interval_hours},
    keep_daily=${input.keep_daily}, keep_weekly=${input.keep_weekly}, keep_monthly=${input.keep_monthly}, offsite_enabled=${input.offsite_enabled},
    updated_by=${p.kind === 'session' ? p.userId : null}, updated_at=now()
    WHERE organization_id=${p.orgId} RETURNING organization_id, enabled, interval_hours, keep_daily, keep_weekly, keep_monthly, offsite_enabled,
    updated_at::text AS updated_at`.execute(db)).rows[0];
  if (!row) throw new Error('Backup settings update failed');
  await auditAuth(db, p, 'backup.settings.update', 'backup_settings', p.orgId, null, input);
  return row;
}

const runColumns = sql`r.id, r.organization_id, r.trigger, r.status, r.file_name, r.size_bytes::float8 AS size_bytes, r.sha256,
  r.media_file_name, r.media_size_bytes::float8 AS media_size_bytes, r.media_sha256,
  r.verified_status, r.verified_at, r.verification_error,
  r.started_at, r.finished_at, r.error, r.offsite_status, r.offsite_attempts, r.offsite_error, r.offsite_synced_at,
  r.next_offsite_attempt_at, r.created_by, r.created_at, r.updated_at`;

async function getRun(db: DB, org: string, id: string): Promise<Row> {
  const row = (await sql<Row>`SELECT ${runColumns} FROM backup_runs r WHERE r.organization_id=${org} AND r.id=${id}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Backup run not found', 404);
  return row;
}

export async function listBackups(db: Kysely<unknown>, p: Principal | null, limit: number): Promise<Row[]> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.read', null);
  return (await sql<Row>`SELECT ${runColumns} FROM backup_runs r WHERE r.organization_id=${p.orgId}
    ORDER BY r.started_at DESC, r.id DESC LIMIT ${limit}`.execute(db)).rows;
}

export async function statusSummary(db: Kysely<unknown>, org: string): Promise<{
  status: 'ok'; database: 'connected'; migration_count: number; backup_total: number;
  last_successful_backup_at: Date | string | null; last_backup_status: string | null; pending_offsite: number;
  unacknowledged_alerts: number;
}> {
  const migrations = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM kysely_migration`.execute(db)).rows[0]?.n ?? 0;
  const totals = (await sql<{ total: number; last_successful: Date | null; pending: number }>`SELECT count(*)::int AS total,
    max(started_at) FILTER (WHERE status='succeeded') AS last_successful,
    count(*) FILTER (WHERE offsite_status='pending')::int AS pending
    FROM backup_runs WHERE organization_id=${org}`.execute(db)).rows[0];
  const last = (await sql<{ status: string }>`SELECT status FROM backup_runs WHERE organization_id=${org}
    ORDER BY started_at DESC, id DESC LIMIT 1`.execute(db)).rows[0];
  const alerts = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM admin_alerts
    WHERE organization_id=${org} AND acknowledged_at IS NULL`.execute(db)).rows[0]?.n ?? 0;
  return {
    status: 'ok', database: 'connected', migration_count: migrations, backup_total: totals?.total ?? 0,
    last_successful_backup_at: totals?.last_successful ?? null, last_backup_status: last?.status ?? null,
    pending_offsite: totals?.pending ?? 0, unacknowledged_alerts: alerts,
  };
}

async function queueTargetSyncs(db: DB, org: string, runId: string, fileName: string, mediaFileName: string | null): Promise<void> {
  const targets = (await sql<{ id: string }>`SELECT id FROM backup_targets
    WHERE organization_id=${org} AND is_active ORDER BY created_at, id`.execute(db)).rows;
  for (const target of targets) {
    await sql`INSERT INTO backup_run_targets(organization_id, backup_run_id, target_id, kind, file_name, next_attempt_at)
      VALUES (${org}, ${runId}, ${target.id}, 'dump', ${fileName}, now()) ON CONFLICT (backup_run_id, target_id, kind) DO NOTHING`.execute(db);
    if (mediaFileName) {
      await sql`INSERT INTO backup_run_targets(organization_id, backup_run_id, target_id, kind, file_name, next_attempt_at)
        VALUES (${org}, ${runId}, ${target.id}, 'media', ${mediaFileName}, now()) ON CONFLICT (backup_run_id, target_id, kind) DO NOTHING`.execute(db);
    }
  }
}

export async function runBackup(db: Kysely<unknown>, p: Principal | null, trigger: 'scheduled' | 'manual'): Promise<Row> {
  if (!p) {
    if (trigger === 'manual') throw new PlatformError('Sign in required', 401);
  } else {
    await requirePermission(db, p, 'backups.manage', null);
  }
  const org = p?.orgId ?? await orgId(db);
  const settings = await getSettings(db, org);
  // Recover a run left behind by a server crash or restart.
  await sql`UPDATE backup_runs SET status='failed', error='Backup did not finish', finished_at=now(), updated_at=now()
    WHERE organization_id=${org} AND status='running' AND started_at < now() - interval '2 hours'`.execute(db);
  const dir = backupDirectory();
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  // Two runs started in the same second get different names so retention never removes the wrong file.
  let fileName = `shopbear-${stamp}.dump`;
  if (existsSync(path.join(dir, fileName))) fileName = `shopbear-${stamp}-${randomBytes(3).toString('hex')}.dump`;
  let runId: string;
  try {
    const inserted = (await sql<{ id: string }>`INSERT INTO backup_runs(organization_id, trigger, status, file_name, created_by)
      VALUES (${org}, ${trigger}, 'running', ${fileName}, ${p?.kind === 'session' ? p.userId : null}) RETURNING id`.execute(db)).rows[0];
    if (!inserted) throw new Error('Backup run creation failed');
    runId = inserted.id;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '23505') throw new PlatformError('A backup is already running', 409);
    throw error;
  }
  const filePath = path.join(dir, fileName);
  const mediaDir = mediaDirectory();
  let mediaFileName: string | null = null;
  let mediaPath: string | null = null;
  const dsn = envValue('DATABASE_URL');
  let failure: string | null = dsn ? null : 'DATABASE_URL is not configured';
  if (!failure) {
    try { await mkdir(dir, { recursive: true }); }
    catch (error) { failure = `Cannot create the backup folder: ${error instanceof Error ? error.message : 'unknown error'}`; }
  }
  let size = 0;
  let hash = '';
  if (!failure && dsn) {
    const result = await runProcess(envValue('PG_DUMP_BIN') ?? 'pg_dump', ['--format=custom', '--no-owner', '--no-privileges', '--file', filePath, dsn]);
    if (result.code !== 0) {
      failure = sanitize(`pg_dump failed${result.code !== null ? ` with code ${result.code}` : ''}: ${result.stderr.trim() || result.error?.message || 'no error text'}`, dsn);
    } else {
      try { size = (await stat(filePath)).size; }
      catch { failure = 'pg_dump did not create the backup file'; }
      if (!failure) {
        try { hash = await hashFile(filePath); }
        catch (error) { failure = `Cannot read the backup file: ${error instanceof Error ? error.message : 'unknown error'}`; }
      }
    }
  }
  let mediaSize: number | null = null;
  let mediaHash: string | null = null;
  if (!failure && mediaDir && existsSync(mediaDir)) {
    mediaFileName = fileName.replace(/\.dump$/, '-media.tar.gz');
    mediaPath = path.join(dir, mediaFileName);
    const archived = await runProcess(envValue('TAR_BIN') ?? 'tar', ['-czf', mediaPath, '-C', mediaDir, '.']);
    if (archived.code !== 0) {
      failure = sanitize(`Media archive failed${archived.code !== null ? ` with code ${archived.code}` : ''}: ${archived.stderr.trim() || archived.error?.message || 'no error text'}`, dsn);
    } else {
      try { mediaSize = (await stat(mediaPath)).size; }
      catch { failure = 'The media archive was not created'; }
      if (!failure) {
        try { mediaHash = await hashFile(mediaPath); }
        catch (error) { failure = `Cannot read the media archive: ${error instanceof Error ? error.message : 'unknown error'}`; }
      }
    }
  }
  if (failure) {
    await unlink(filePath).catch(() => undefined);
    if (mediaPath) await unlink(mediaPath).catch(() => undefined);
    await sql`UPDATE backup_runs SET status='failed', error=${failure}, finished_at=now(), updated_at=now() WHERE id=${runId}`.execute(db);
    await createAlert(db, org, 'backup_failed', `Backup failed: ${failure}`, runId);
    if (p) await auditAuth(db, p, 'backup.run', 'backup_run', runId, null, { trigger, status: 'failed', error: failure });
    throw new PlatformError(`Backup failed: ${failure}`, 502);
  }
  const offsite = settings.offsite_enabled ? 'pending' : 'not_configured';
  await sql`UPDATE backup_runs SET status='succeeded', size_bytes=${size}, sha256=${hash},
    media_file_name=${mediaFileName}, media_size_bytes=${mediaSize}, media_sha256=${mediaHash},
    finished_at=now(), offsite_status=${offsite}, offsite_error=null, offsite_attempts=0,
    next_offsite_attempt_at=CASE WHEN ${settings.offsite_enabled} THEN now() ELSE NULL END, updated_at=now()
    WHERE id=${runId}`.execute(db);
  if (settings.offsite_enabled) await queueTargetSyncs(db, org, runId, fileName, mediaFileName);
  if (p) await auditAuth(db, p, 'backup.run', 'backup_run', runId, null, { trigger, status: 'succeeded', file_name: fileName, size_bytes: size, media_file_name: mediaFileName });
  await verifyRun(db, org, runId).catch((error: unknown) => { console.error('Backup verification failed', error instanceof Error ? error.message : error); });
  try { await applyRetention(db, settings); }
  catch (error) { console.error('Backup retention failed', error instanceof Error ? error.message : error); }
  return getRun(db, org, runId);
}

async function verifyRun(db: DB, org: string, id: string): Promise<Row> {
  const run = await getRun(db, org, id);
  if (run.status !== 'succeeded' || typeof run.file_name !== 'string') {
    await sql`UPDATE backup_runs SET verified_status='failed', verified_at=now(),
      verification_error=${'Only a succeeded backup can be verified'}, updated_at=now() WHERE id=${id}`.execute(db);
    return getRun(db, org, id);
  }
  const dumpPath = path.join(backupDirectory(), run.file_name);
  let failure: string | null = null;
  try { await stat(dumpPath); }
  catch { failure = 'Backup file is missing from local storage'; }
  if (!failure && typeof run.sha256 === 'string') {
    try {
      const actual = await hashFile(dumpPath);
      if (actual !== run.sha256) failure = 'Backup file hash does not match the recorded hash';
    } catch (error) { failure = `Cannot read the backup file: ${error instanceof Error ? error.message : 'unknown error'}`; }
  }
  if (!failure) {
    const result = await runProcess(envValue('PG_RESTORE_BIN') ?? 'pg_restore', ['--list', dumpPath]);
    if (result.code !== 0) {
      failure = `Verification failed${result.code !== null ? ` with code ${result.code}` : ''}: ${result.stderr.trim() || result.error?.message || 'no error text'}`;
    }
  }
  await sql`UPDATE backup_runs SET verified_status=${failure ? 'failed' : 'verified'}, verified_at=now(),
    verification_error=${failure}, updated_at=now() WHERE id=${id}`.execute(db);
  return getRun(db, org, id);
}

export async function verifyBackup(db: Kysely<unknown>, p: Principal | null, id: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.manage', null);
  const run = (await sql<{ status: string }>`SELECT status FROM backup_runs WHERE organization_id=${p.orgId} AND id=${id}`.execute(db)).rows[0];
  if (!run) throw new PlatformError('Backup run not found', 404);
  if (run.status !== 'succeeded') throw new PlatformError('Only a succeeded backup can be verified', 409);
  const after = await verifyRun(db, p.orgId, id);
  await auditAuth(db, p, 'backup.verify', 'backup_run', id, null, { verified_status: after.verified_status, verification_error: after.verification_error });
  return after;
}

function dayKey(date: Date): string { return date.toISOString().slice(0, 10); }
function monthKey(date: Date): string { return date.toISOString().slice(0, 7); }
function weekKey(date: Date): string {
  const copy = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = copy.getUTCDay() || 7;
  copy.setUTCDate(copy.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(copy.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((copy.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return `${copy.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

// Keeps the newest succeeded backup in each of the last daily, weekly, and monthly buckets and deletes the rest.
export async function applyRetention(db: DB, settings: BackupSettings): Promise<string[]> {
  const rows = (await sql<{ id: string; file_name: string; media_file_name: string | null; started_at: Date | string }>`SELECT id, file_name, media_file_name, started_at FROM backup_runs
    WHERE organization_id=${settings.organization_id} AND status='succeeded' AND file_name IS NOT NULL
    ORDER BY started_at DESC, id DESC`.execute(db)).rows;
  const runs = rows.map(row => ({ id: row.id, file_name: row.file_name, media_file_name: row.media_file_name, started_at: new Date(row.started_at) }));
  const kept = new Set<string>();
  if (runs[0]) kept.add(runs[0].id);
  const keepNewestPerBucket = (keyOf: (date: Date) => string, limit: number) => {
    const seen = new Set<string>();
    for (const run of runs) {
      if (seen.size >= limit) break;
      const key = keyOf(run.started_at);
      if (seen.has(key)) continue;
      seen.add(key);
      kept.add(run.id);
    }
  };
  keepNewestPerBucket(dayKey, settings.keep_daily);
  keepNewestPerBucket(weekKey, settings.keep_weekly);
  keepNewestPerBucket(monthKey, settings.keep_monthly);
  const keptNames = new Set(runs.filter(run => kept.has(run.id)).flatMap(run => [run.file_name, ...(run.media_file_name ? [run.media_file_name] : [])]));
  const dir = backupDirectory();
  const deleted: string[] = [];
  for (const run of runs) {
    if (kept.has(run.id) || keptNames.has(run.file_name)) continue;
    for (const name of [run.file_name, ...(run.media_file_name ? [run.media_file_name] : [])]) {
      if (keptNames.has(name) || path.basename(name) !== name) continue;
      try {
        await unlink(path.join(dir, name));
        deleted.push(name);
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
    }
  }
  return deleted;
}

async function recordOffsiteFailure(db: Kysely<unknown>, run: { id: string; organization_id: string; offsite_attempts: number }, message: string): Promise<void> {
  const attempts = run.offsite_attempts + 1;
  const failed = attempts >= MAX_OFFSITE_ATTEMPTS;
  const nextAttempt = failed ? null : new Date(Date.now() + Math.min(5 * 2 ** attempts, 1440) * 60_000);
  await sql`UPDATE backup_runs SET offsite_status=${failed ? 'failed' : 'pending'}, offsite_attempts=${attempts},
    offsite_error=${sanitize(message, null)}, next_offsite_attempt_at=${nextAttempt}, updated_at=now() WHERE id=${run.id}`.execute(db);
  if (failed) await createAlert(db, run.organization_id, 'offsite_failed', `Offsite upload failed for backup ${run.id}: ${message}`, run.id);
}

async function uploadEncrypted(db: Kysely<unknown>, runId: string, localPath: string, remoteFileName: string, target: string, key: string): Promise<string | null> {
  const encryptedPath = path.join(tmpdir(), `shopbear-backup-${runId}-${randomBytes(4).toString('hex')}.enc`);
  try {
    const encrypted = await runProcess(envValue('OPENSSL_BIN') ?? 'openssl',
      ['enc', '-aes-256-cbc', '-pbkdf2', '-iter', '200000', '-salt', '-pass', 'env:BACKUP_ENCRYPTION_KEY', '-in', localPath, '-out', encryptedPath],
      { ...process.env, BACKUP_ENCRYPTION_KEY: key });
    if (encrypted.code !== 0) return `Encryption failed: ${encrypted.stderr.trim() || encrypted.error?.message || 'no error text'}`;
    const remotePath = `${target.replace(/\/+$/, '')}/${remoteFileName}.enc`;
    const uploaded = await runProcess(envValue('BACKUP_OFFSITE_BIN') ?? 'rclone', ['copyto', encryptedPath, remotePath]);
    if (uploaded.code !== 0) return `Offsite upload failed: ${uploaded.stderr.trim() || uploaded.error?.message || 'no error text'}`;
    return null;
  } finally {
    await unlink(encryptedPath).catch(() => undefined);
  }
}

async function attemptOffsite(db: Kysely<unknown>, run: { id: string; organization_id: string; file_name: string | null; media_file_name: string | null; offsite_attempts: number }): Promise<void> {
  if (!run.file_name) { await recordOffsiteFailure(db, run, 'Backup file name is missing'); return; }
  const dir = backupDirectory();
  const dumpPath = path.join(dir, run.file_name);
  try { await stat(dumpPath); }
  catch { await recordOffsiteFailure(db, run, 'Backup file is missing from local storage'); return; }
  const target = envValue('BACKUP_OFFSITE_TARGET');
  const key = encryptionKey();
  if (!target) { await recordOffsiteFailure(db, run, 'Offsite target is not configured'); return; }
  if (!key) { await recordOffsiteFailure(db, run, 'Backup encryption key is not configured'); return; }
  const dumpFailure = await uploadEncrypted(db, run.id, dumpPath, run.file_name, target, key);
  if (dumpFailure) { await recordOffsiteFailure(db, run, dumpFailure); return; }
  if (run.media_file_name) {
    const mediaPath = path.join(dir, run.media_file_name);
    try { await stat(mediaPath); }
    catch { await recordOffsiteFailure(db, run, 'Media archive is missing from local storage'); return; }
    const mediaFailure = await uploadEncrypted(db, run.id, mediaPath, run.media_file_name, target, key);
    if (mediaFailure) { await recordOffsiteFailure(db, run, mediaFailure); return; }
  }
  await sql`UPDATE backup_runs SET offsite_status='synced', offsite_error=null, offsite_synced_at=now(), next_offsite_attempt_at=null, updated_at=now()
    WHERE id=${run.id}`.execute(db);
}

type TargetSync = {
  id: string; organization_id: string; backup_run_id: string; target_id: string; target_name: string;
  remote_target: string; kind: 'dump' | 'media'; file_name: string; attempts: number;
};

async function attemptTargetSync(db: Kysely<unknown>, job: TargetSync): Promise<void> {
  const localPath = path.join(backupDirectory(), job.file_name);
  let failure: string | null = null;
  try { await stat(localPath); }
  catch { failure = 'Backup file is missing from local storage'; }
  const key = encryptionKey();
  if (!failure && !key) failure = 'Backup encryption key is not configured';
  if (!failure && key) failure = await uploadEncrypted(db, job.id, localPath, job.file_name, job.remote_target, key);
  if (!failure) {
    await sql`UPDATE backup_run_targets SET status='synced', error=null, synced_at=now(), next_attempt_at=null, updated_at=now()
      WHERE id=${job.id}`.execute(db);
    return;
  }
  const attempts = job.attempts + 1;
  const failed = attempts >= MAX_OFFSITE_ATTEMPTS;
  const nextAttempt = failed ? null : new Date(Date.now() + Math.min(5 * 2 ** attempts, 1440) * 60_000);
  await sql`UPDATE backup_run_targets SET status=${failed ? 'failed' : 'pending'}, attempts=${attempts},
    error=${sanitize(failure, null)}, next_attempt_at=${nextAttempt}, updated_at=now() WHERE id=${job.id}`.execute(db);
  if (failed) {
    await createAlert(db, job.organization_id, 'offsite_failed',
      `Offsite upload to ${job.target_name} failed for backup ${job.backup_run_id}: ${failure}`, job.backup_run_id);
  }
}

export async function processOffsiteQueue(db: Kysely<unknown>): Promise<{ processed: number; synced: number; failed: number }> {
  const due = (await sql<{ id: string; organization_id: string; file_name: string | null; media_file_name: string | null; offsite_attempts: number }>`
    SELECT r.id, r.organization_id, r.file_name, r.media_file_name, r.offsite_attempts FROM backup_runs r
    JOIN backup_settings s ON s.organization_id=r.organization_id
    WHERE r.offsite_status='pending' AND s.offsite_enabled AND r.status='succeeded' AND r.file_name IS NOT NULL
      AND r.offsite_attempts < ${MAX_OFFSITE_ATTEMPTS} AND (r.next_offsite_attempt_at IS NULL OR r.next_offsite_attempt_at <= now())
    ORDER BY r.started_at LIMIT 20`.execute(db)).rows;
  let synced = 0;
  let failed = 0;
  for (const run of due) {
    await attemptOffsite(db, run);
    const row = (await sql<{ offsite_status: string }>`SELECT offsite_status FROM backup_runs WHERE id=${run.id}`.execute(db)).rows[0];
    if (row?.offsite_status === 'synced') synced += 1;
    else failed += 1;
  }
  const dueTargets = (await sql<TargetSync>`
    SELECT bt.id, bt.organization_id, bt.backup_run_id, bt.target_id, t.name AS target_name, t.remote_target,
      bt.kind, bt.file_name, bt.attempts
    FROM backup_run_targets bt
    JOIN backup_runs r ON r.organization_id=bt.organization_id AND r.id=bt.backup_run_id
    JOIN backup_targets t ON t.organization_id=bt.organization_id AND t.id=bt.target_id
    JOIN backup_settings s ON s.organization_id=bt.organization_id
    WHERE bt.status='pending' AND t.is_active AND s.offsite_enabled AND r.status='succeeded'
      AND bt.attempts < ${MAX_OFFSITE_ATTEMPTS} AND (bt.next_attempt_at IS NULL OR bt.next_attempt_at <= now())
    ORDER BY bt.created_at LIMIT 20`.execute(db)).rows;
  for (const job of dueTargets) {
    await attemptTargetSync(db, job);
    const row = (await sql<{ status: string }>`SELECT status FROM backup_run_targets WHERE id=${job.id}`.execute(db)).rows[0];
    if (row?.status === 'synced') synced += 1;
    else failed += 1;
  }
  return { processed: due.length + dueTargets.length, synced, failed };
}

export async function syncBackup(db: Kysely<unknown>, p: Principal | null, id: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.manage', null);
  const settings = await getSettings(db, p.orgId);
  const run = (await sql<{ id: string; organization_id: string; status: string; file_name: string | null; media_file_name: string | null; offsite_attempts: number }>`
    SELECT id, organization_id, status, file_name, media_file_name, offsite_attempts FROM backup_runs
    WHERE organization_id=${p.orgId} AND id=${id}`.execute(db)).rows[0];
  if (!run) throw new PlatformError('Backup run not found', 404);
  if (run.status !== 'succeeded' || !run.file_name) throw new PlatformError('Only a succeeded backup can be synced', 409);
  if (!settings.offsite_enabled) throw new PlatformError('Offsite sync is disabled', 409);
  await sql`UPDATE backup_runs SET offsite_attempts=0, offsite_status='pending', offsite_error=null, next_offsite_attempt_at=now(), updated_at=now()
    WHERE id=${id}`.execute(db);
  await sql`UPDATE backup_run_targets SET status='pending', attempts=0, error=null, next_attempt_at=now(), updated_at=now()
    WHERE backup_run_id=${id} AND status<>'synced'`.execute(db);
  await attemptOffsite(db, { ...run, offsite_attempts: 0 });
  const targets = (await sql<TargetSync>`
    SELECT bt.id, bt.organization_id, bt.backup_run_id, bt.target_id, t.name AS target_name, t.remote_target,
      bt.kind, bt.file_name, bt.attempts
    FROM backup_run_targets bt
    JOIN backup_targets t ON t.organization_id=bt.organization_id AND t.id=bt.target_id
    WHERE bt.backup_run_id=${id} AND bt.status<>'synced' AND t.is_active
    ORDER BY bt.created_at`.execute(db)).rows;
  for (const job of targets) await attemptTargetSync(db, job);
  const after = await getRun(db, p.orgId, id);
  await auditAuth(db, p, 'backup.offsite.sync', 'backup_run', id, null, { offsite_status: after.offsite_status, offsite_attempts: after.offsite_attempts });
  return after;
}

export async function restoreBackup(db: Kysely<unknown>, p: Principal | null, id: string, input: z.infer<typeof backupRestoreInput>): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  if (p.kind !== 'session') throw new PlatformError('Only a SuperAdmin can restore a backup', 403);
  await requirePermission(db, p, 'backups.manage', null);
  const isSuperAdmin = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM user_roles ur
    JOIN users u ON u.id=ur.user_id
    WHERE ur.user_id=${p.userId} AND u.organization_id=${p.orgId} AND u.is_active
      AND ur.role_code='SuperAdmin' AND ur.location_id IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!isSuperAdmin) throw new PlatformError('Only a SuperAdmin can restore a backup', 403);
  if (input.confirmation !== 'RESTORE') throw new PlatformError('Type RESTORE to confirm the restore', 400);
  const run = (await sql<{ id: string; status: string; file_name: string | null; sha256: string | null }>`
    SELECT id, status, file_name, sha256 FROM backup_runs WHERE organization_id=${p.orgId} AND id=${id}`.execute(db)).rows[0];
  if (!run) throw new PlatformError('Backup run not found', 404);
  if (run.status !== 'succeeded' || !run.file_name) throw new PlatformError('Only a succeeded backup can be restored', 409);
  if (input.confirm_file_name !== undefined && input.confirm_file_name !== run.file_name) {
    throw new PlatformError('The backup file name does not match', 400);
  }
  const dsn = envValue('DATABASE_URL');
  if (!dsn) throw new PlatformError('DATABASE_URL is not configured', 409);
  if (path.basename(run.file_name) !== run.file_name) throw new PlatformError('Backup file name is not valid', 409);
  const dumpPath = path.join(backupDirectory(), run.file_name);
  try {
    const fileInfo = await stat(dumpPath);
    if (!fileInfo.isFile()) throw new PlatformError('Backup file is missing from local storage', 409);
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw new PlatformError('Backup file is missing from local storage', 409);
  }
  if (run.sha256) {
    let actual: string;
    try { actual = await hashFile(dumpPath); }
    catch (error) { throw new PlatformError(`Cannot read the backup file: ${error instanceof Error ? error.message : 'unknown error'}`, 409); }
    if (actual !== run.sha256) throw new PlatformError('Backup file hash does not match the recorded hash', 409);
  }
  // Copy the dump before the safety backup runs retention, which may delete this older local file.
  const tempDump = path.join(tmpdir(), `shopbear-restore-${randomBytes(4).toString('hex')}-${path.basename(run.file_name)}`);
  try { await copyFile(dumpPath, tempDump); }
  catch (error) { throw new PlatformError(`Cannot prepare the backup file for restore: ${error instanceof Error ? error.message : 'unknown error'}`, 409); }
  try {
    let safety: Row;
    try {
      safety = await runBackup(db, p, 'manual');
    } catch (error) {
      const reason = sanitize(error instanceof Error ? error.message : 'unknown error', dsn);
      await auditAuth(db, p, 'backup.restore', 'backup_run', id, null, {
        status: 'failed', stage: 'safety_backup', file_name: run.file_name, error: reason,
      });
      if (error instanceof PlatformError && error.status === 409) {
        throw new PlatformError(`Restore was not started: ${reason}`, 409);
      }
      throw new PlatformError(`Safety backup before restore failed; the restore was not started: ${reason}`, 502);
    }
    const result = await runProcess(envValue('PG_RESTORE_BIN') ?? 'pg_restore',
      ['--clean', '--if-exists', '--no-owner', '--dbname', dsn, tempDump]);
    if (result.code !== 0) {
      const message = sanitize(`Restore failed${result.code !== null ? ` with code ${result.code}` : ''}: ${result.stderr.trim() || result.error?.message || 'no error text'}`, dsn);
      await createAlert(db, p.orgId, 'restore_failed', `Restore of ${run.file_name} failed`, id);
      await auditAuth(db, p, 'backup.restore', 'backup_run', id, null, { status: 'failed', file_name: run.file_name, error: message });
      throw new PlatformError(message, 502);
    }
    const outcome = { restored: true, file_name: run.file_name, safety_backup_id: safety.id, safety_backup_file_name: safety.file_name };
    await auditAuth(db, p, 'backup.restore', 'backup_run', id, null, { status: 'succeeded', ...outcome });
    return outcome;
  } finally {
    await unlink(tempDump).catch(() => undefined);
  }
}

export async function testRestoreBackup(db: Kysely<unknown>, p: Principal | null, id: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.manage', null);
  const run = (await sql<{ id: string; status: string; file_name: string | null; sha256: string | null }>`
    SELECT id, status, file_name, sha256 FROM backup_runs WHERE organization_id=${p.orgId} AND id=${id}`.execute(db)).rows[0];
  if (!run) throw new PlatformError('Backup run not found', 404);
  if (run.status !== 'succeeded' || !run.file_name) throw new PlatformError('Only a succeeded backup can be test restored', 409);
  const dsn = envValue('DATABASE_URL');
  if (!dsn) throw new PlatformError('DATABASE_URL is not configured', 409);
  if (path.basename(run.file_name) !== run.file_name) throw new PlatformError('Backup file name is not valid', 409);
  const dumpPath = path.join(backupDirectory(), run.file_name);
  try {
    const fileInfo = await stat(dumpPath);
    if (!fileInfo.isFile()) throw new PlatformError('Backup file is missing from local storage', 409);
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw new PlatformError('Backup file is missing from local storage', 409);
  }
  if (run.sha256) {
    let actual: string;
    try { actual = await hashFile(dumpPath); }
    catch (error) { throw new PlatformError(`Cannot read the backup file: ${error instanceof Error ? error.message : 'unknown error'}`, 409); }
    if (actual !== run.sha256) throw new PlatformError('Backup file hash does not match the recorded hash', 409);
  }
  let adminDsn: string; let scratchDsn: string;
  try {
    const adminUrl = new URL(dsn); adminUrl.pathname = '/postgres'; adminDsn = adminUrl.toString();
    const scratchUrl = new URL(dsn); const scratchName = `shopbear_test_restore_${randomBytes(6).toString('hex')}`;
    scratchUrl.pathname = `/${scratchName}`;
    scratchDsn = scratchUrl.toString();
  } catch {
    throw new PlatformError('DATABASE_URL is not valid for test restore', 409);
  }
  const scratchName = new URL(scratchDsn).pathname.slice(1);
  let scratchCreated = false;
  let failure: string | null = null;
  let tableCount = 0;
  let userCount = 0;
  try {
    const created = await runProcess(envValue('PG_CREATEDB_BIN') ?? 'createdb', ['--maintenance-db', adminDsn, scratchName]);
    if (created.code !== 0) {
      failure = sanitize(`Cannot create scratch database${created.code !== null ? ` (code ${created.code})` : ''}: ${created.stderr.trim() || created.error?.message || 'no error text'}`, dsn);
    } else {
      scratchCreated = true;
      const restored = await runProcess(envValue('PG_RESTORE_BIN') ?? 'pg_restore', ['--no-owner', '--dbname', scratchDsn, dumpPath]);
      if (restored.code !== 0) {
        failure = sanitize(`Restore failed${restored.code !== null ? ` with code ${restored.code}` : ''}: ${restored.stderr.trim() || restored.error?.message || 'no error text'}`, dsn);
      } else {
        const verified = await runProcess(envValue('PG_PSQL_BIN') ?? 'psql', [
          '--dbname', scratchDsn, '--tuples-only', '--no-align', '--set=ON_ERROR_STOP=1', '--command',
          "SELECT (SELECT count(*) FROM information_schema.tables WHERE table_schema='public') || ':' || (SELECT count(*) FROM users)",
        ]);
        if (verified.code !== 0) {
          failure = sanitize(`Scratch database check failed${verified.code !== null ? ` with code ${verified.code}` : ''}: ${verified.stderr.trim() || verified.error?.message || 'no error text'}`, dsn);
        } else {
          const counts = /(\d+):(\d+)/.exec(verified.stdout.trim());
          if (!counts) failure = 'Scratch database check returned no counts';
          else {
            tableCount = Number(counts[1]); userCount = Number(counts[2]);
            if (tableCount < 1) failure = 'Scratch database contains no tables';
          }
        }
      }
    }
  } catch (error) {
    failure = sanitize(`Test restore failed: ${error instanceof Error ? error.message : 'unknown error'}`, dsn);
  } finally {
    if (scratchCreated) {
      const dropped = await runProcess(envValue('PG_DROPDB_BIN') ?? 'dropdb', ['--maintenance-db', adminDsn, scratchName]);
      if (dropped.code !== 0 && !failure) {
        failure = sanitize(`Cannot drop scratch database${dropped.code !== null ? ` (code ${dropped.code})` : ''}: ${dropped.stderr.trim() || dropped.error?.message || 'no error text'}`, dsn);
      }
    }
  }
  if (failure) {
    await auditAuth(db, p, 'backup.test_restore', 'backup_run', id, null, { tested: false, file_name: run.file_name, scratch_database: scratchName, error: failure });
    throw new PlatformError(`Test restore failed: ${failure}`, 502);
  }
  const outcome = { tested: true, file_name: run.file_name, scratch_database: scratchName, table_count: tableCount, user_count: userCount, cleaned_up: true };
  await auditAuth(db, p, 'backup.test_restore', 'backup_run', id, null, outcome);
  return outcome;
}

const targetColumns = sql`t.id, t.organization_id, t.name, t.remote_target, t.is_active, t.created_by, t.created_at,
  t.updated_at, t.disabled_at, t.disabled_by`;

export async function listBackupTargets(db: Kysely<unknown>, p: Principal | null): Promise<Row[]> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.read', null);
  return (await sql<Row>`SELECT ${targetColumns} FROM backup_targets t
    WHERE t.organization_id=${p.orgId} ORDER BY t.created_at, t.id`.execute(db)).rows;
}

export async function createBackupTarget(db: Kysely<unknown>, p: Principal | null, input: z.infer<typeof backupTargetInput>): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.manage', null);
  try {
    const row = (await sql<Row>`INSERT INTO backup_targets(organization_id, name, remote_target, created_by)
      VALUES (${p.orgId}, ${input.name}, ${input.remote_target}, ${p.kind === 'session' ? p.userId : null})
      RETURNING id, organization_id, name, remote_target, is_active, created_by, created_at, updated_at, disabled_at, disabled_by`.execute(db)).rows[0];
    if (!row) throw new Error('Backup target creation failed');
    await auditAuth(db, p, 'backup_target.create', 'backup_target', String(row.id), null, input);
    return row;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '23505') throw new PlatformError('A backup target with this name already exists', 409);
    throw error;
  }
}

export async function updateBackupTarget(db: Kysely<unknown>, p: Principal | null, id: string, input: z.infer<typeof backupTargetUpdateInput>): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.manage', null);
  try {
    return await db.transaction().execute(async trx => {
      const current = (await sql<{ id: string; name: string; remote_target: string; is_active: boolean }>`SELECT id, name, remote_target, is_active
        FROM backup_targets WHERE organization_id=${p.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
      if (!current) throw new PlatformError('Backup target not found', 404);
      const name = input.name ?? current.name;
      const remote = input.remote_target ?? current.remote_target;
      const active = input.is_active ?? current.is_active;
      const userId = p.kind === 'session' ? p.userId : null;
      const row = (await sql<Row>`UPDATE backup_targets SET name=${name}, remote_target=${remote}, is_active=${active},
        disabled_at=CASE WHEN ${active} THEN NULL ELSE COALESCE(disabled_at, now()) END,
        disabled_by=CASE WHEN ${active} THEN NULL ELSE COALESCE(disabled_by, ${userId}) END,
        updated_at=now()
        WHERE organization_id=${p.orgId} AND id=${id}
        RETURNING id, organization_id, name, remote_target, is_active, created_by, created_at, updated_at, disabled_at, disabled_by`.execute(trx)).rows[0];
      if (!row) throw new Error('Backup target update failed');
      await auditAuth(trx, p, 'backup_target.update', 'backup_target', id, null, input);
      return row;
    });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === '23505') throw new PlatformError('A backup target with this name already exists', 409);
    throw error;
  }
}

export async function disableBackupTarget(db: Kysely<unknown>, p: Principal | null, id: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.manage', null);
  return db.transaction().execute(async trx => {
    const current = (await sql<{ id: string; is_active: boolean }>`SELECT id, is_active FROM backup_targets
      WHERE organization_id=${p.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!current) throw new PlatformError('Backup target not found', 404);
    if (!current.is_active) throw new PlatformError('Backup target is already disabled', 409);
    const row = (await sql<Row>`UPDATE backup_targets SET is_active=false, disabled_at=now(),
      disabled_by=${p.kind === 'session' ? p.userId : null}, updated_at=now()
      WHERE organization_id=${p.orgId} AND id=${id}
      RETURNING id, organization_id, name, remote_target, is_active, created_by, created_at, updated_at, disabled_at, disabled_by`.execute(trx)).rows[0];
    if (!row) throw new Error('Backup target update failed');
    await auditAuth(trx, p, 'backup_target.disable', 'backup_target', id, null, { is_active: false });
    return row;
  });
}

export async function listBackupTargetSyncs(db: Kysely<unknown>, p: Principal | null, limit: number): Promise<Row[]> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.read', null);
  return (await sql<Row>`SELECT bt.id, bt.organization_id, bt.backup_run_id, bt.target_id, t.name AS target_name,
      bt.kind, bt.file_name, bt.status, bt.attempts, bt.error, bt.next_attempt_at, bt.synced_at, bt.created_at, bt.updated_at
    FROM backup_run_targets bt JOIN backup_targets t ON t.organization_id=bt.organization_id AND t.id=bt.target_id
    WHERE bt.organization_id=${p.orgId} ORDER BY bt.created_at DESC, bt.id DESC LIMIT ${limit}`.execute(db)).rows;
}

const alertDeliveryColumns = sql`d.channel, d.status, d.attempts, d.last_error, d.sent_at, d.next_attempt_at`;

async function alertDeliveries(db: DB, org: string, alertId: string): Promise<Row[]> {
  return (await sql<Row>`SELECT ${alertDeliveryColumns} FROM admin_alert_deliveries d
    WHERE d.organization_id=${org} AND d.alert_id=${alertId} ORDER BY d.channel`.execute(db)).rows;
}

export async function listAlerts(db: Kysely<unknown>, p: Principal | null, limit: number): Promise<Row[]> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.read', null);
  return (await sql<Row>`SELECT a.id, a.organization_id, a.kind, a.message, a.backup_run_id, a.created_at, a.acknowledged_at, a.acknowledged_by,
      COALESCE((SELECT json_agg(json_build_object('channel', d.channel, 'status', d.status, 'attempts', d.attempts,
        'last_error', d.last_error, 'sent_at', d.sent_at, 'next_attempt_at', d.next_attempt_at) ORDER BY d.channel)
        FROM admin_alert_deliveries d WHERE d.organization_id=a.organization_id AND d.alert_id=a.id), '[]'::json) AS deliveries
    FROM admin_alerts a WHERE a.organization_id=${p.orgId} ORDER BY a.created_at DESC, a.id DESC LIMIT ${limit}`.execute(db)).rows;
}

export async function acknowledgeAlert(db: Kysely<unknown>, p: Principal | null, id: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.manage', null);
  return db.transaction().execute(async trx => {
    const current = (await sql<{ id: string; acknowledged_at: Date | null }>`SELECT id, acknowledged_at FROM admin_alerts
      WHERE organization_id=${p.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!current) throw new PlatformError('Alert not found', 404);
    if (current.acknowledged_at) throw new PlatformError('Alert is already acknowledged', 409);
    const row = (await sql<Row>`UPDATE admin_alerts SET acknowledged_at=now(),
      acknowledged_by=${p.kind === 'session' ? p.userId : null}
      WHERE organization_id=${p.orgId} AND id=${id}
      RETURNING id, organization_id, kind, message, backup_run_id, created_at, acknowledged_at, acknowledged_by`.execute(trx)).rows[0];
    if (!row) throw new Error('Alert acknowledgement failed');
    await auditAuth(trx, p, 'admin_alert.acknowledge', 'admin_alert', id, null, { kind: row.kind });
    return { ...row, deliveries: await alertDeliveries(trx, p.orgId, id) };
  });
}

// Runs one scheduler step: start a backup when due, then retry pending offsite uploads.
export async function schedulerTick(db: Kysely<unknown>): Promise<void> {
  const settings = await getSettings(db);
  if (settings.enabled) {
    const due = (await sql<{ ok: boolean }>`SELECT NOT EXISTS (SELECT 1 FROM backup_runs WHERE organization_id=${settings.organization_id} AND status='running')
      AND NOT EXISTS (SELECT 1 FROM backup_runs WHERE organization_id=${settings.organization_id} AND status IN ('succeeded','failed')
        AND started_at > now() - (${settings.interval_hours}::int * interval '1 hour')) AS ok`.execute(db)).rows[0]?.ok;
    if (due) {
      try { await runBackup(db, null, 'scheduled'); }
      catch (error) {
        if (!(error instanceof PlatformError && error.status === 409)) console.error('Scheduled backup failed', error instanceof Error ? error.message : error);
      }
    }
  }
  await processOffsiteQueue(db);
}

export function startBackupScheduler(db: Kysely<unknown>): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void schedulerTick(db)
      .catch((error: unknown) => { console.error('Backup scheduler tick failed', error instanceof Error ? error.message : error); })
      .finally(() => { busy = false; });
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
