import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { requirePermission } from './auth.js';
import { PlatformError, uuid } from './platform.js';
import {
  backupSettingsInput, getSettings, updateSettings, listBackups, runBackup, syncBackup, statusSummary, offsiteConfigured,
  verifyBackup, restoreBackup, testRestoreBackup, backupTargetInput, backupTargetUpdateInput, backupRestoreInput, listBackupTargets,
  createBackupTarget, updateBackupTarget, disableBackupTarget, listBackupTargetSyncs, listAlerts, acknowledgeAlert,
  mediaBackupConfigured,
} from './backups.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableId = { type: ['string', 'null'], format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
const nullableTimestamp = { type: ['string', 'null'], format: 'date-time' };
const timestamp = { type: 'string', format: 'date-time' };
const nullableNumber = { type: ['number', 'null'] };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 502: error, 503: error };
const arrayOf = (items: object) => ({ type: 'array', items });
const params = obj({ id }, ['id']);
const parsedId = (request: FastifyRequest) => z.object({ id: uuid }).parse(request.params).id;
const limitQuery = obj({ limit: { type: 'integer', minimum: 1, maximum: 100 } }, []);

const backupRunResponse = obj({
  id, organization_id: id, trigger: { type: 'string', enum: ['scheduled', 'manual'] },
  status: { type: 'string', enum: ['running', 'succeeded', 'failed'] },
  file_name: nullableString, size_bytes: nullableNumber, sha256: nullableString,
  media_file_name: nullableString, media_size_bytes: nullableNumber, media_sha256: nullableString,
  verified_status: { type: 'string', enum: ['unverified', 'verified', 'failed'] },
  verified_at: nullableTimestamp, verification_error: nullableString,
  started_at: timestamp, finished_at: nullableTimestamp, error: nullableString,
  offsite_status: { type: 'string', enum: ['not_configured', 'pending', 'synced', 'failed'] },
  offsite_attempts: { type: 'integer' }, offsite_error: nullableString, offsite_synced_at: nullableTimestamp,
  next_offsite_attempt_at: nullableTimestamp, created_by: nullableId, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'trigger', 'status', 'file_name', 'size_bytes', 'sha256',
  'media_file_name', 'media_size_bytes', 'media_sha256', 'verified_status', 'verified_at', 'verification_error',
  'started_at', 'finished_at', 'error', 'offsite_status', 'offsite_attempts', 'offsite_error', 'offsite_synced_at',
  'next_offsite_attempt_at', 'created_by', 'created_at', 'updated_at']);

const settingsResponse = obj({
  organization_id: id, enabled: { type: 'boolean' }, interval_hours: { type: 'integer' }, keep_daily: { type: 'integer' },
  keep_weekly: { type: 'integer' }, keep_monthly: { type: 'integer' }, offsite_enabled: { type: 'boolean' },
  offsite_configured: { type: 'boolean' }, media_directory_configured: { type: 'boolean' }, updated_at: timestamp,
}, ['organization_id', 'enabled', 'interval_hours', 'keep_daily', 'keep_weekly', 'keep_monthly', 'offsite_enabled',
  'offsite_configured', 'media_directory_configured', 'updated_at']);

const statusResponse = obj({
  status: { type: 'string', enum: ['ok', 'unavailable'] }, database: { type: 'string', enum: ['connected', 'unavailable'] },
  migration_count: { type: 'integer' }, backup_total: { type: 'integer' }, last_successful_backup_at: nullableTimestamp,
  last_backup_status: nullableString, pending_offsite: { type: 'integer' }, unacknowledged_alerts: { type: 'integer' },
  server_time: timestamp,
}, ['status', 'database', 'migration_count', 'backup_total', 'last_successful_backup_at', 'last_backup_status',
  'pending_offsite', 'unacknowledged_alerts', 'server_time']);

const settingsBody = obj({
  enabled: { type: 'boolean' }, interval_hours: { type: 'integer', minimum: 1, maximum: 168 },
  keep_daily: { type: 'integer', minimum: 1, maximum: 90 }, keep_weekly: { type: 'integer', minimum: 1, maximum: 52 },
  keep_monthly: { type: 'integer', minimum: 1, maximum: 24 }, offsite_enabled: { type: 'boolean' },
}, ['enabled', 'interval_hours', 'keep_daily', 'keep_weekly', 'keep_monthly', 'offsite_enabled']);

const targetResponse = obj({
  id, organization_id: id, name: str, remote_target: str, is_active: { type: 'boolean' },
  created_by: nullableId, created_at: timestamp, updated_at: timestamp, disabled_at: nullableTimestamp, disabled_by: nullableId,
}, ['id', 'organization_id', 'name', 'remote_target', 'is_active', 'created_by', 'created_at', 'updated_at', 'disabled_at', 'disabled_by']);

const targetBody = obj({
  name: { type: 'string', minLength: 1, maxLength: 100 },
  remote_target: { type: 'string', minLength: 1, maxLength: 500 },
}, ['name', 'remote_target']);

const targetUpdateBody = obj({
  name: { type: 'string', minLength: 1, maxLength: 100 },
  remote_target: { type: 'string', minLength: 1, maxLength: 500 },
  is_active: { type: 'boolean' },
}, []);

const targetSyncResponse = obj({
  id, organization_id: id, backup_run_id: id, target_id: id, target_name: str, kind: { type: 'string', enum: ['dump', 'media'] },
  file_name: str, status: { type: 'string', enum: ['pending', 'synced', 'failed'] }, attempts: { type: 'integer' },
  error: nullableString, next_attempt_at: nullableTimestamp, synced_at: nullableTimestamp, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'backup_run_id', 'target_id', 'target_name', 'kind', 'file_name', 'status', 'attempts',
  'error', 'next_attempt_at', 'synced_at', 'created_at', 'updated_at']);

const alertDeliveryResponse = obj({
  channel: { type: 'string', enum: ['email', 'webhook'] },
  status: { type: 'string', enum: ['pending', 'sending', 'sent', 'failed'] },
  attempts: { type: 'integer' }, last_error: nullableString,
  sent_at: nullableTimestamp, next_attempt_at: nullableTimestamp,
}, ['channel', 'status', 'attempts', 'last_error', 'sent_at', 'next_attempt_at']);

const alertResponse = obj({
  id, organization_id: id, kind: { type: 'string', enum: ['backup_failed', 'offsite_failed', 'restore_failed', 'commerce_sync_failed'] },
  message: str, backup_run_id: nullableId, created_at: timestamp, acknowledged_at: nullableTimestamp, acknowledged_by: nullableId,
  deliveries: arrayOf(alertDeliveryResponse),
}, ['id', 'organization_id', 'kind', 'message', 'backup_run_id', 'created_at', 'acknowledged_at', 'acknowledged_by', 'deliveries']);

const restoreBody = obj({
  confirmation: { type: 'string', enum: ['RESTORE'] },
  confirm_file_name: { type: 'string', minLength: 1, maxLength: 300 },
}, ['confirmation']);

const restoreResponse = obj({
  restored: { type: 'boolean' }, file_name: str, safety_backup_id: id, safety_backup_file_name: nullableString,
}, ['restored', 'file_name', 'safety_backup_id', 'safety_backup_file_name']);

const testRestoreResponse = obj({
  tested: { type: 'boolean' }, file_name: str, scratch_database: str, table_count: { type: 'integer' },
  user_count: { type: 'integer' }, cleaned_up: { type: 'boolean' },
}, ['tested', 'file_name', 'scratch_database', 'table_count', 'user_count', 'cleaned_up']);

export async function registerBackupRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  app.get('/api/v1/admin/status', {
    schema: { summary: 'Admin console status: database health, schema version, and backup summary', response: { 200: statusResponse, ...errors } },
  }, async (request, reply) => {
    const p = await requirePermission(db, principal(request), 'backups.read', null);
    const serverTime = new Date().toISOString();
    try {
      return { ...(await statusSummary(db, p.orgId)), server_time: serverTime };
    } catch (caught) {
      request.log.error(caught, 'Admin status check failed');
      return reply.code(503).send({
        status: 'unavailable', database: 'unavailable', migration_count: 0, backup_total: 0,
        last_successful_backup_at: null, last_backup_status: null, pending_offsite: 0, unacknowledged_alerts: 0, server_time: serverTime,
      });
    }
  });

  app.get('/api/v1/admin/backups', {
    schema: {
      summary: 'List backup runs, newest first',
      querystring: limitQuery,
      response: { 200: arrayOf(backupRunResponse), ...errors },
    },
  }, async request => {
    const limit = z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }).strict().parse(request.query).limit ?? 20;
    return listBackups(db, actorOf(request), limit);
  });

  app.post('/api/v1/admin/backups', {
    schema: { summary: 'Run a local pg_dump backup now', response: { 201: backupRunResponse, ...errors } },
  }, async (request, reply) => {
    return reply.code(201).send(await runBackup(db, actorOf(request), 'manual'));
  });

  app.post('/api/v1/admin/backups/:id/sync', {
    schema: { summary: 'Retry the encrypted offsite upload for a succeeded backup', params, response: { 200: backupRunResponse, ...errors } },
  }, async request => {
    return syncBackup(db, actorOf(request), parsedId(request));
  });

  app.post('/api/v1/admin/backups/:id/verify', {
    schema: { summary: 'Verify a backup file hash and check that pg_restore can read it (manager only)', params, response: { 200: backupRunResponse, ...errors } },
  }, async request => {
    return verifyBackup(db, actorOf(request), parsedId(request));
  });

  app.post('/api/v1/admin/backups/:id/test-restore', {
    schema: { summary: 'Test-restore a succeeded backup into a separate scratch database and drop it (manager only)', params, response: { 200: testRestoreResponse, ...errors } },
  }, async request => {
    return testRestoreBackup(db, actorOf(request), parsedId(request));
  });

  app.post('/api/v1/admin/backups/:id/restore', {
    schema: { summary: 'Restore a succeeded backup after a safety backup; SuperAdmin only and requires confirmation', params, body: restoreBody, response: { 200: restoreResponse, ...errors } },
  }, async request => {
    return restoreBackup(db, actorOf(request), parsedId(request), backupRestoreInput.parse(request.body));
  });

  app.get('/api/v1/admin/backups/settings', {
    schema: { summary: 'Get backup schedule, retention, and offsite settings', response: { 200: settingsResponse, ...errors } },
  }, async request => {
    const p = await requirePermission(db, principal(request), 'backups.read', null);
    const settings = await getSettings(db, p.orgId);
    return { ...settings, offsite_configured: offsiteConfigured(), media_directory_configured: mediaBackupConfigured() };
  });

  app.put('/api/v1/admin/backups/settings', {
    schema: { summary: 'Update backup schedule, retention, and offsite settings', body: settingsBody, response: { 200: settingsResponse, ...errors } },
  }, async request => {
    const p = actorOf(request);
    const updated = await updateSettings(db, p, backupSettingsInput.parse(request.body));
    return { ...updated, offsite_configured: offsiteConfigured(), media_directory_configured: mediaBackupConfigured() };
  });

  app.get('/api/v1/admin/backup-targets', {
    schema: { summary: 'List extra offsite backup targets', response: { 200: arrayOf(targetResponse), ...errors } },
  }, async request => {
    return listBackupTargets(db, actorOf(request));
  });

  app.post('/api/v1/admin/backup-targets', {
    schema: { summary: 'Add an offsite backup target (manager only)', body: targetBody, response: { 201: targetResponse, ...errors } },
  }, async (request, reply) => {
    return reply.code(201).send(await createBackupTarget(db, actorOf(request), backupTargetInput.parse(request.body)));
  });

  app.patch('/api/v1/admin/backup-targets/:id', {
    schema: { summary: 'Change or re-enable an offsite backup target (manager only)', params, body: targetUpdateBody, response: { 200: targetResponse, ...errors } },
  }, async request => {
    return updateBackupTarget(db, actorOf(request), parsedId(request), backupTargetUpdateInput.parse(request.body));
  });

  app.delete('/api/v1/admin/backup-targets/:id', {
    schema: { summary: 'Disable an offsite backup target (manager only)', params, response: { 200: targetResponse, ...errors } },
  }, async request => {
    return disableBackupTarget(db, actorOf(request), parsedId(request));
  });

  app.get('/api/v1/admin/backup-target-syncs', {
    schema: { summary: 'List recent offsite sync jobs for extra backup targets', querystring: limitQuery, response: { 200: arrayOf(targetSyncResponse), ...errors } },
  }, async request => {
    const limit = z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }).strict().parse(request.query).limit ?? 50;
    return listBackupTargetSyncs(db, actorOf(request), limit);
  });

  app.get('/api/v1/admin/alerts', {
    schema: { summary: 'List admin alerts, newest first', querystring: limitQuery, response: { 200: arrayOf(alertResponse), ...errors } },
  }, async request => {
    const limit = z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }).strict().parse(request.query).limit ?? 50;
    return listAlerts(db, actorOf(request), limit);
  });

  app.post('/api/v1/admin/alerts/:id/acknowledge', {
    schema: { summary: 'Acknowledge an admin alert (manager only)', params, response: { 200: alertResponse, ...errors } },
  }, async request => {
    return acknowledgeAlert(db, actorOf(request), parsedId(request));
  });
}
