import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, orgId, requirePermission, type Principal } from './auth.js';
import { PlatformError } from './platform.js';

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
}> {
  const migrations = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM kysely_migration`.execute(db)).rows[0]?.n ?? 0;
  const totals = (await sql<{ total: number; last_successful: Date | null; pending: number }>`SELECT count(*)::int AS total,
    max(started_at) FILTER (WHERE status='succeeded') AS last_successful,
    count(*) FILTER (WHERE offsite_status='pending')::int AS pending
    FROM backup_runs WHERE organization_id=${org}`.execute(db)).rows[0];
  const last = (await sql<{ status: string }>`SELECT status FROM backup_runs WHERE organization_id=${org}
    ORDER BY started_at DESC, id DESC LIMIT 1`.execute(db)).rows[0];
  return {
    status: 'ok', database: 'connected', migration_count: migrations, backup_total: totals?.total ?? 0,
    last_successful_backup_at: totals?.last_successful ?? null, last_backup_status: last?.status ?? null,
    pending_offsite: totals?.pending ?? 0,
  };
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
  if (failure) {
    await unlink(filePath).catch(() => undefined);
    await sql`UPDATE backup_runs SET status='failed', error=${failure}, finished_at=now(), updated_at=now() WHERE id=${runId}`.execute(db);
    if (p) await auditAuth(db, p, 'backup.run', 'backup_run', runId, null, { trigger, status: 'failed', error: failure });
    throw new PlatformError(`Backup failed: ${failure}`, 502);
  }
  const offsite = settings.offsite_enabled ? 'pending' : 'not_configured';
  await sql`UPDATE backup_runs SET status='succeeded', size_bytes=${size}, sha256=${hash}, finished_at=now(),
    offsite_status=${offsite}, offsite_error=null, offsite_attempts=0,
    next_offsite_attempt_at=CASE WHEN ${settings.offsite_enabled} THEN now() ELSE NULL END, updated_at=now()
    WHERE id=${runId}`.execute(db);
  if (p) await auditAuth(db, p, 'backup.run', 'backup_run', runId, null, { trigger, status: 'succeeded', file_name: fileName, size_bytes: size });
  try { await applyRetention(db, settings); }
  catch (error) { console.error('Backup retention failed', error instanceof Error ? error.message : error); }
  return getRun(db, org, runId);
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
  const rows = (await sql<{ id: string; file_name: string; started_at: Date | string }>`SELECT id, file_name, started_at FROM backup_runs
    WHERE organization_id=${settings.organization_id} AND status='succeeded' AND file_name IS NOT NULL
    ORDER BY started_at DESC, id DESC`.execute(db)).rows;
  const runs = rows.map(row => ({ id: row.id, file_name: row.file_name, started_at: new Date(row.started_at) }));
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
  const keptNames = new Set(runs.filter(run => kept.has(run.id)).map(run => run.file_name));
  const dir = backupDirectory();
  const deleted: string[] = [];
  for (const run of runs) {
    if (kept.has(run.id) || keptNames.has(run.file_name)) continue;
    if (path.basename(run.file_name) !== run.file_name) continue;
    try {
      await unlink(path.join(dir, run.file_name));
      deleted.push(run.file_name);
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  return deleted;
}

async function recordOffsiteFailure(db: Kysely<unknown>, run: { id: string; offsite_attempts: number }, message: string): Promise<void> {
  const attempts = run.offsite_attempts + 1;
  const failed = attempts >= MAX_OFFSITE_ATTEMPTS;
  const nextAttempt = failed ? null : new Date(Date.now() + Math.min(5 * 2 ** attempts, 1440) * 60_000);
  await sql`UPDATE backup_runs SET offsite_status=${failed ? 'failed' : 'pending'}, offsite_attempts=${attempts},
    offsite_error=${sanitize(message, null)}, next_offsite_attempt_at=${nextAttempt}, updated_at=now() WHERE id=${run.id}`.execute(db);
}

async function attemptOffsite(db: Kysely<unknown>, run: { id: string; organization_id: string; file_name: string | null; offsite_attempts: number }): Promise<void> {
  if (!run.file_name) { await recordOffsiteFailure(db, run, 'Backup file name is missing'); return; }
  const dumpPath = path.join(backupDirectory(), run.file_name);
  try { await stat(dumpPath); }
  catch { await recordOffsiteFailure(db, run, 'Backup file is missing from local storage'); return; }
  const target = envValue('BACKUP_OFFSITE_TARGET');
  const key = encryptionKey();
  if (!target) { await recordOffsiteFailure(db, run, 'Offsite target is not configured'); return; }
  if (!key) { await recordOffsiteFailure(db, run, 'Backup encryption key is not configured'); return; }
  const encryptedPath = path.join(tmpdir(), `shopbear-backup-${run.id}.enc`);
  try {
    const encrypted = await runProcess(envValue('OPENSSL_BIN') ?? 'openssl',
      ['enc', '-aes-256-cbc', '-pbkdf2', '-iter', '200000', '-salt', '-pass', 'env:BACKUP_ENCRYPTION_KEY', '-in', dumpPath, '-out', encryptedPath],
      { ...process.env, BACKUP_ENCRYPTION_KEY: key });
    if (encrypted.code !== 0) {
      await recordOffsiteFailure(db, run, `Encryption failed: ${encrypted.stderr.trim() || encrypted.error?.message || 'no error text'}`);
      return;
    }
    const remotePath = `${target.replace(/\/+$/, '')}/${run.file_name}.enc`;
    const uploaded = await runProcess(envValue('BACKUP_OFFSITE_BIN') ?? 'rclone', ['copyto', encryptedPath, remotePath]);
    if (uploaded.code !== 0) {
      await recordOffsiteFailure(db, run, `Offsite upload failed: ${uploaded.stderr.trim() || uploaded.error?.message || 'no error text'}`);
      return;
    }
    await sql`UPDATE backup_runs SET offsite_status='synced', offsite_error=null, offsite_synced_at=now(), next_offsite_attempt_at=null, updated_at=now()
      WHERE id=${run.id}`.execute(db);
  } finally {
    await unlink(encryptedPath).catch(() => undefined);
  }
}

export async function processOffsiteQueue(db: Kysely<unknown>): Promise<{ processed: number; synced: number; failed: number }> {
  const due = (await sql<{ id: string; organization_id: string; file_name: string | null; offsite_attempts: number }>`
    SELECT r.id, r.organization_id, r.file_name, r.offsite_attempts FROM backup_runs r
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
  return { processed: due.length, synced, failed };
}

export async function syncBackup(db: Kysely<unknown>, p: Principal | null, id: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'backups.manage', null);
  const settings = await getSettings(db, p.orgId);
  const run = (await sql<{ id: string; organization_id: string; status: string; file_name: string | null; offsite_attempts: number }>`
    SELECT id, organization_id, status, file_name, offsite_attempts FROM backup_runs
    WHERE organization_id=${p.orgId} AND id=${id}`.execute(db)).rows[0];
  if (!run) throw new PlatformError('Backup run not found', 404);
  if (run.status !== 'succeeded' || !run.file_name) throw new PlatformError('Only a succeeded backup can be synced', 409);
  if (!settings.offsite_enabled) throw new PlatformError('Offsite sync is disabled', 409);
  await sql`UPDATE backup_runs SET offsite_attempts=0, offsite_status='pending', offsite_error=null, next_offsite_attempt_at=now(), updated_at=now()
    WHERE id=${id}`.execute(db);
  await attemptOffsite(db, { ...run, offsite_attempts: 0 });
  const after = await getRun(db, p.orgId, id);
  await auditAuth(db, p, 'backup.offsite.sync', 'backup_run', id, null, { offsite_status: after.offsite_status, offsite_attempts: after.offsite_attempts });
  return after;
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
