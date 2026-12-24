import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { requirePermission } from './auth.js';
import { PlatformError, uuid } from './platform.js';
import {
  backupSettingsInput, getSettings, updateSettings, listBackups, runBackup, syncBackup, statusSummary, offsiteConfigured,
} from './backups.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableId = { type: ['string', 'null'], format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
const nullableTimestamp = { type: ['string', 'null'], format: 'date-time' };
const timestamp = { type: 'string', format: 'date-time' };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 502: error, 503: error };
const arrayOf = (items: object) => ({ type: 'array', items });
const params = obj({ id }, ['id']);
const parsedId = (request: FastifyRequest) => z.object({ id: uuid }).parse(request.params).id;

const backupRunResponse = obj({
  id, organization_id: id, trigger: { type: 'string', enum: ['scheduled', 'manual'] },
  status: { type: 'string', enum: ['running', 'succeeded', 'failed'] },
  file_name: nullableString, size_bytes: { type: ['number', 'null'] }, sha256: nullableString,
  started_at: timestamp, finished_at: nullableTimestamp, error: nullableString,
  offsite_status: { type: 'string', enum: ['not_configured', 'pending', 'synced', 'failed'] },
  offsite_attempts: { type: 'integer' }, offsite_error: nullableString, offsite_synced_at: nullableTimestamp,
  next_offsite_attempt_at: nullableTimestamp, created_by: nullableId, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'trigger', 'status', 'file_name', 'size_bytes', 'sha256', 'started_at', 'finished_at', 'error',
  'offsite_status', 'offsite_attempts', 'offsite_error', 'offsite_synced_at', 'next_offsite_attempt_at', 'created_by', 'created_at', 'updated_at']);

const settingsResponse = obj({
  organization_id: id, enabled: { type: 'boolean' }, interval_hours: { type: 'integer' }, keep_daily: { type: 'integer' },
  keep_weekly: { type: 'integer' }, keep_monthly: { type: 'integer' }, offsite_enabled: { type: 'boolean' },
  offsite_configured: { type: 'boolean' }, updated_at: timestamp,
}, ['organization_id', 'enabled', 'interval_hours', 'keep_daily', 'keep_weekly', 'keep_monthly', 'offsite_enabled', 'offsite_configured', 'updated_at']);

const statusResponse = obj({
  status: { type: 'string', enum: ['ok', 'unavailable'] }, database: { type: 'string', enum: ['connected', 'unavailable'] },
  migration_count: { type: 'integer' }, backup_total: { type: 'integer' }, last_successful_backup_at: nullableTimestamp,
  last_backup_status: nullableString, pending_offsite: { type: 'integer' }, server_time: timestamp,
}, ['status', 'database', 'migration_count', 'backup_total', 'last_successful_backup_at', 'last_backup_status', 'pending_offsite', 'server_time']);

const settingsBody = obj({
  enabled: { type: 'boolean' }, interval_hours: { type: 'integer', minimum: 1, maximum: 168 },
  keep_daily: { type: 'integer', minimum: 1, maximum: 90 }, keep_weekly: { type: 'integer', minimum: 1, maximum: 52 },
  keep_monthly: { type: 'integer', minimum: 1, maximum: 24 }, offsite_enabled: { type: 'boolean' },
}, ['enabled', 'interval_hours', 'keep_daily', 'keep_weekly', 'keep_monthly', 'offsite_enabled']);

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
        last_successful_backup_at: null, last_backup_status: null, pending_offsite: 0, server_time: serverTime,
      });
    }
  });

  app.get('/api/v1/admin/backups', {
    schema: {
      summary: 'List backup runs, newest first',
      querystring: obj({ limit: { type: 'integer', minimum: 1, maximum: 100 } }),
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

  app.get('/api/v1/admin/backups/settings', {
    schema: { summary: 'Get backup schedule, retention, and offsite settings', response: { 200: settingsResponse, ...errors } },
  }, async request => {
    const p = await requirePermission(db, principal(request), 'backups.read', null);
    const settings = await getSettings(db, p.orgId);
    return { ...settings, offsite_configured: offsiteConfigured() };
  });

  app.put('/api/v1/admin/backups/settings', {
    schema: { summary: 'Update backup schedule, retention, and offsite settings', body: settingsBody, response: { 200: settingsResponse, ...errors } },
  }, async request => {
    const p = actorOf(request);
    const updated = await updateSettings(db, p, backupSettingsInput.parse(request.body));
    return { ...updated, offsite_configured: offsiteConfigured() };
  });
}
