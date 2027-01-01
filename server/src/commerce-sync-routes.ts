import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import {
  connectorInput, syncJobsQuery, syncLocationInput, getCommerceConnector, saveCommerceConnector,
  queueStockSnapshot, listCommerceSyncJobs, processDueCommerceSync,
} from './commerce-sync.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableId = { type: ['string', 'null'], format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
const nullableTimestamp = { type: ['string', 'null'], format: 'date-time' };
const timestamp = { type: 'string', format: 'date-time' };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 503: error };
const result = (schema: object, status = 200): Record<number, object> => ({ ...errors, [status]: schema });
const arrayOf = (items: object) => ({ type: 'array', items });
const notesSchema = arrayOf(str);

const connectorRow = obj({
  id, location_id: id, platform: { type: 'string', enum: ['custom', 'woocommerce', 'shopify'] }, webhook_url: str,
  api_url: nullableString, api_key_configured: { type: 'boolean' }, external_location_id: nullableString,
  enabled: { type: 'boolean' }, auto_stock_sync: { type: 'boolean' }, secret_configured: { type: 'boolean' }, updated_by: nullableId,
  created_at: timestamp, updated_at: timestamp,
}, ['id', 'location_id', 'platform', 'webhook_url', 'api_url', 'api_key_configured', 'external_location_id', 'enabled',
  'auto_stock_sync', 'secret_configured', 'updated_by', 'created_at', 'updated_at']);
const connectorResponse = obj({
  location_id: id, connector: { anyOf: [connectorRow, { type: 'null' }] }, notes: notesSchema,
}, ['location_id', 'connector', 'notes']);
const connectorBody = obj({
  location_id: id, platform: { type: 'string', enum: ['custom', 'woocommerce', 'shopify'] },
  webhook_url: { type: 'string', maxLength: 500 }, api_url: { type: 'string', maxLength: 500 },
  api_key: { type: 'string', maxLength: 500 }, external_location_id: { type: 'string', maxLength: 200 },
  secret: { type: 'string', minLength: 8, maxLength: 500 },
  enabled: { type: 'boolean' }, auto_stock_sync: { type: 'boolean' },
}, ['location_id', 'platform', 'webhook_url', 'enabled']);
const connectorQuery = obj({ location_id: id }, ['location_id']);

const jobResponse = obj({
  id, organization_id: id, location_id: id, job_type: { type: 'string', enum: ['stock_snapshot', 'tracking_update'] },
  payload: { type: 'object', additionalProperties: true }, status: { type: 'string', enum: ['pending', 'sent', 'failed'] },
  attempts: { type: 'integer' }, max_attempts: { type: 'integer' }, last_error: nullableString,
  next_attempt_at: nullableTimestamp, sent_at: nullableTimestamp, created_by: nullableId,
  created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'job_type', 'payload', 'status', 'attempts', 'max_attempts', 'last_error',
  'next_attempt_at', 'sent_at', 'created_by', 'created_at', 'updated_at']);
const jobsResponse = obj({ location_id: id, jobs: arrayOf(jobResponse), notes: notesSchema }, ['location_id', 'jobs', 'notes']);
const jobsQuery = obj({ location_id: id, limit: { type: 'integer', minimum: 1, maximum: 100 } }, ['location_id']);
const stockResponse = obj({
  queued: { type: 'boolean' }, job: { anyOf: [jobResponse, { type: 'null' }] }, reason: nullableString, notes: notesSchema,
}, ['queued', 'job', 'notes']);
const runResponse = obj({
  location_id: id, processed: { type: 'integer' }, sent: { type: 'integer' }, failed: { type: 'integer' },
  remaining: { type: 'integer' }, notes: notesSchema,
}, ['location_id', 'processed', 'sent', 'failed', 'remaining', 'notes']);
const locationBody = obj({ location_id: id }, ['location_id']);

export async function registerCommerceSyncRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  app.get('/api/v1/commerce/connector', {
    schema: { summary: 'Get the location store connector settings without credentials', querystring: connectorQuery, response: result(connectorResponse) },
  }, async request => {
    const location = z.object({ location_id: uuid }).parse(request.query).location_id;
    return getCommerceConnector(db, actorOf(request), location);
  });
  app.put('/api/v1/commerce/connector', {
    schema: { summary: 'Save the location store connector platform, URLs, credentials, automatic stock sync flag, and enabled flag', body: connectorBody, response: result(connectorResponse) },
  }, async request => saveCommerceConnector(db, actorOf(request), connectorInput.parse(request.body)));

  app.get('/api/v1/commerce/sync/jobs', {
    schema: { summary: 'List outbound commerce sync jobs for a location, newest first', querystring: jobsQuery, response: result(jobsResponse) },
  }, async request => listCommerceSyncJobs(db, actorOf(request), syncJobsQuery.parse(request.query)));
  app.post('/api/v1/commerce/sync/stock', {
    schema: { summary: 'Queue one outbound stock snapshot job for the location when a connector is enabled; automatic sync also queues on stock changes', body: locationBody, response: result(stockResponse, 201) },
  }, async (request, reply) => {
    const body = syncLocationInput.parse(request.body);
    return reply.code(201).send(await queueStockSnapshot(db, actorOf(request), body.location_id));
  });
  app.post('/api/v1/commerce/sync/run', {
    schema: { summary: 'Process due outbound commerce sync jobs now with HMAC signing and retries', body: locationBody, response: result(runResponse) },
  }, async request => {
    const body = syncLocationInput.parse(request.body);
    return processDueCommerceSync(db, actorOf(request), body.location_id);
  });
}
