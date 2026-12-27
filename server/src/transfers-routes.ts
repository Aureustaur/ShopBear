import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import {
  transferStatuses, createTransferInput, receiveTransferInput, listTransfersQuery,
  listTransfers, getTransfer, createTransfer, sendTransfer, receiveTransfer, cancelTransfer,
} from './transfers.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableId = { type: ['string', 'null'], format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
const timestamp = { type: 'string', format: 'date-time' };
const nullableTimestamp = { type: ['string', 'null'], format: 'date-time' };
const numericString = { type: 'string', description: 'Decimal value returned as a string' };
const quantitySchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,3})?$' }, { type: 'number', exclusiveMinimum: 0 }], description: 'Positive decimal quantity, up to three decimal places' };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 503: error };
const result = (schema: object, status = 200): Record<number, object> => ({ ...errors, [status]: schema });
const arrayOf = (items: object) => ({ type: 'array', items });
const params = obj({ id }, ['id']);
const parsedId = (request: FastifyRequest) => z.object({ id: uuid }).parse(request.params).id;
const statusEnum = [...transferStatuses];

const transferLineResponse = obj({
  id, transfer_id: id, product_id: id, product_sku: str, product_name: str,
  product_type: { type: 'string', enum: ['part_bulk', 'part_serialized', 'service', 'non_inventory'] },
  quantity: numericString, dispatched_unit_cost: nullableString, serial_numbers: arrayOf(str), created_at: timestamp,
}, ['id', 'transfer_id', 'product_id', 'product_sku', 'product_name', 'product_type', 'quantity', 'dispatched_unit_cost', 'serial_numbers', 'created_at'], true);
const transferEventResponse = obj({
  id, transfer_id: id, event_type: { type: 'string', enum: statusEnum }, note: nullableString,
  actor_user_id: nullableId, actor_name: nullableString, actor_type: { type: 'string', enum: ['user', 'api_key', 'system'] }, created_at: timestamp,
}, ['id', 'transfer_id', 'event_type', 'note', 'actor_user_id', 'actor_name', 'actor_type', 'created_at'], true);
const transferFields = {
  id, organization_id: id, from_location_id: id, to_location_id: id, from_location_name: str, to_location_name: str,
  status: { type: 'string', enum: statusEnum }, note: nullableString,
  requested_by: nullableId, requested_at: timestamp, sent_by: nullableId, sent_at: nullableTimestamp,
  received_by: nullableId, received_at: nullableTimestamp, cancelled_by: nullableId, cancelled_at: nullableTimestamp,
  updated_at: timestamp, line_count: { type: 'integer' },
};
const transferSummaryResponse = obj(transferFields, ['id', 'organization_id', 'from_location_id', 'from_location_name', 'to_location_id', 'to_location_name', 'status', 'note', 'requested_by', 'requested_at', 'sent_by', 'sent_at', 'received_by', 'received_at', 'cancelled_by', 'cancelled_at', 'updated_at', 'line_count'], true);
const transferDetailResponse = obj({
  ...transferFields, lines: arrayOf(transferLineResponse), events: arrayOf(transferEventResponse), notes: arrayOf(str),
}, [...(transferSummaryResponse.required as string[]), 'lines', 'events', 'notes'], true);

const transferLineBody = obj({ product_id: id, quantity: quantitySchema }, ['product_id', 'quantity']);
const createBody = obj({
  from_location_id: id, to_location_id: id, note: nullableString,
  lines: { type: 'array', items: transferLineBody, minItems: 1, maxItems: 200 },
}, ['from_location_id', 'to_location_id', 'lines']);
const receiveBody = obj({ bin_id: nullableId }, []);
const listQuery = obj({ location_id: id, status: { type: 'string', enum: statusEnum } }, ['location_id']);

export async function registerTransferRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  app.get('/api/v1/transfers', {
    schema: { summary: 'List stock transfers that involve a location', querystring: listQuery, response: result(arrayOf(transferSummaryResponse)) },
  }, async request => listTransfers(db, actorOf(request), listTransfersQuery.parse(request.query)));
  app.post('/api/v1/transfers', {
    schema: { summary: 'Request a bulk or serialized stock transfer between two locations', body: createBody, response: result(transferDetailResponse, 201) },
  }, async (request, reply) => reply.code(201).send(await createTransfer(db, actorOf(request), createTransferInput.parse(request.body))));
  app.get('/api/v1/transfers/:id', {
    schema: { summary: 'Get one stock transfer with lines and history', params, response: result(transferDetailResponse) },
  }, async request => getTransfer(db, actorOf(request), parsedId(request)));
  app.post('/api/v1/transfers/:id/send', {
    schema: { summary: 'Send a requested transfer: deduct source stock and mark it in transit', params, response: result(transferDetailResponse) },
  }, async request => sendTransfer(db, actorOf(request), parsedId(request)));
  app.post('/api/v1/transfers/:id/receive', {
    schema: { summary: 'Receive an in-transit transfer into destination stock', params, body: receiveBody, response: result(transferDetailResponse) },
  }, async request => receiveTransfer(db, actorOf(request), parsedId(request), receiveTransferInput.parse(request.body ?? {})));
  app.post('/api/v1/transfers/:id/cancel', {
    schema: { summary: 'Cancel a requested transfer that has not been sent', params, response: result(transferDetailResponse) },
  }, async request => cancelTransfer(db, actorOf(request), parsedId(request)));
}
