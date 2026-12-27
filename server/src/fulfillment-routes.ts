import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import {
  advanceOrderInput, commerceWebhookInput, returnOrderInput, listFulfillmentQuery, orderStatuses, validSignature, webhookSecret,
  listFulfillmentOrders, getFulfillmentOrder, advanceFulfillmentOrder, returnFulfillmentOrder, receiveCommerceWebhook,
} from './fulfillment.js';
import { shippingLabelPage } from './commerce-sync.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableId = { type: ['string', 'null'], format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
const nullableTimestamp = { type: ['string', 'null'], format: 'date-time' };
const timestamp = { type: 'string', format: 'date-time' };
const numericString = { type: 'string', description: 'Decimal value returned as a string' };
const quantitySchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,3})?$' }, { type: 'number', exclusiveMinimum: 0 }], description: 'Positive decimal quantity, up to three decimal places' };
const moneySchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', minimum: 0 }], description: 'Money amount, up to two decimal places' };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 503: error };
const result = (schema: object, status = 200): Record<number, object> => ({ ...errors, [status]: schema });
const arrayOf = (items: object) => ({ type: 'array', items });
const params = obj({ id }, ['id']);
const parsedId = (request: FastifyRequest) => z.object({ id: uuid }).parse(request.params).id;
const statusEnum = [...orderStatuses];

const orderResponse = obj({
  id, organization_id: id, location_id: id, source: str, external_id: str,
  status: { type: 'string', enum: statusEnum }, customer_name: str, currency_code: str, total: numericString,
  received_at: timestamp, shipped_at: nullableTimestamp, created_at: timestamp, updated_at: timestamp, returned_at: nullableTimestamp,
  carrier: nullableString, tracking_number: nullableString, shipment_note: nullableString, shipment_created_at: nullableTimestamp,
}, ['id', 'organization_id', 'location_id', 'source', 'external_id', 'status', 'customer_name', 'currency_code', 'total', 'received_at',
  'shipped_at', 'created_at', 'updated_at', 'returned_at', 'carrier', 'tracking_number', 'shipment_note', 'shipment_created_at'], true);
const orderListResponse = obj({
  ...orderResponse.properties, line_count: { type: 'integer' },
}, [...(orderResponse.required as string[]), 'line_count'], true);
const orderLineResponse = obj({
  id, order_id: id, line_no: { type: 'integer' }, product_id: id, product_name: str, product_sku: str,
  quantity: numericString, unit_price: numericString, line_total: numericString,
}, ['id', 'order_id', 'line_no', 'product_id', 'product_name', 'product_sku', 'quantity', 'unit_price', 'line_total'], true);
const orderEventResponse = obj({
  id, order_id: id, from_status: nullableString, to_status: { type: 'string', enum: statusEnum },
  actor_user_id: nullableId, actor_name: nullableString, actor_type: { type: 'string', enum: ['user', 'api_key', 'system'] }, created_at: timestamp,
}, ['id', 'order_id', 'from_status', 'to_status', 'actor_user_id', 'actor_name', 'actor_type', 'created_at'], true);
const orderReturnResponse = obj({
  id, order_id: id, note: nullableString, actor_user_id: nullableId, actor_name: nullableString,
  actor_type: { type: 'string', enum: ['user', 'api_key'] }, restocked: { type: 'boolean' }, created_at: timestamp,
}, ['id', 'order_id', 'note', 'actor_user_id', 'actor_name', 'actor_type', 'restocked', 'created_at'], true);
const orderDetailResponse = obj({
  ...orderResponse.properties, lines: arrayOf(orderLineResponse), events: arrayOf(orderEventResponse), returns: arrayOf(orderReturnResponse),
}, [...(orderResponse.required as string[]), 'lines', 'events', 'returns'], true);

const webhookBody = obj({
  event_id: { type: 'string', minLength: 1, maxLength: 200 },
  location_id: id,
  external_id: { type: 'string', minLength: 1, maxLength: 200 },
  customer_name: { type: 'string', minLength: 1, maxLength: 200 },
  currency: { type: 'string', pattern: '^[A-Z]{3}$' },
  lines: arrayOf(obj({ product_id: id, quantity: quantitySchema, unit_price: moneySchema }, ['product_id', 'quantity', 'unit_price'])),
}, ['event_id', 'location_id', 'external_id', 'customer_name', 'currency', 'lines']);
const webhookResponse = obj({ ...orderDetailResponse.properties, duplicate: { type: 'boolean' } }, [...(orderDetailResponse.required as string[]), 'duplicate'], true);
const webhookParams = obj({ source: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,39}$' } }, ['source']);

const listQuery = obj({ location_id: id, status: { type: 'string', enum: ['open', ...statusEnum, 'all'] } }, ['location_id']);
const advanceBody = obj({
  to: { type: 'string', enum: ['picking', 'packed', 'shipped', 'cancelled'] },
  carrier: { type: 'string', minLength: 1, maxLength: 100 }, tracking_number: { type: 'string', minLength: 1, maxLength: 200 },
  note: { type: 'string', minLength: 1, maxLength: 4000 },
}, ['to']);
const returnBody = obj({ note: { type: ['string', 'null'], maxLength: 4000 } }, []);

export async function registerFulfillmentRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  // The webhook keeps the raw body so the HMAC is checked against the exact bytes received.
  await app.register(async (webhook) => {
    const rawBodies = new WeakMap<FastifyRequest, Buffer>();
    webhook.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
      const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
      rawBodies.set(request, buffer);
      try { done(null, JSON.parse(buffer.toString('utf8'))); }
      catch { done(new PlatformError('Invalid JSON body', 400)); }
    });
    webhook.post('/api/v1/webhooks/commerce/:source', {
      bodyLimit: 524288,
      schema: {
        summary: 'Receive a signed commerce order webhook. Repeat events and external order ids return the existing order.',
        params: webhookParams, body: webhookBody, response: result(webhookResponse, 201),
      },
    }, async (request, reply) => {
      const secret = webhookSecret();
      if (!secret) throw new PlatformError('Commerce webhook is not configured', 503);
      const source = z.object({ source: z.string() }).parse(request.params).source;
      const raw = rawBodies.get(request) ?? (Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0));
      const signature = request.headers['x-shopbear-signature'];
      // No user session on this route. A valid HMAC signature is the only credential; writes run as actor_type 'system'.
      if (!validSignature(secret, raw, typeof signature === 'string' ? signature : undefined)) {
        throw new PlatformError('Invalid webhook signature', 401);
      }
      const input = commerceWebhookInput.parse(request.body);
      const outcome = await receiveCommerceWebhook(db, source, input);
      return reply.code(outcome.duplicate ? 200 : 201).send({ ...outcome.order, duplicate: outcome.duplicate });
    });
  });

  app.get('/api/v1/fulfillment/orders', {
    schema: { summary: 'List online orders for the fulfillment queue; open is new, picking, and packed', querystring: listQuery, response: result(arrayOf(orderListResponse)) },
  }, async request => {
    const q = listFulfillmentQuery.parse(request.query);
    return listFulfillmentOrders(db, actorOf(request), q.location_id, q.status ?? 'open');
  });
  app.get('/api/v1/fulfillment/orders/:id', {
    schema: { summary: 'Get one online order with lines and status history', params, querystring: obj({ location_id: id }, ['location_id']), response: result(orderDetailResponse) },
  }, async request => {
    const location = z.object({ location_id: uuid }).parse(request.query).location_id;
    return getFulfillmentOrder(db, actorOf(request), location, parsedId(request));
  });
  app.post('/api/v1/fulfillment/orders/:id/advance', {
    schema: { summary: 'Advance an online order to picking, packed, shipped, or cancelled', params, querystring: obj({ location_id: id }, ['location_id']), body: advanceBody, response: result(orderDetailResponse) },
  }, async request => {
    const location = z.object({ location_id: uuid }).parse(request.query).location_id;
    const body = advanceOrderInput.parse(request.body ?? {});
    return advanceFulfillmentOrder(db, actorOf(request), location, parsedId(request), body);
  });
  app.get('/api/v1/fulfillment/orders/:id/shipping-label', {
    schema: {
      summary: 'View a print-ready white-label shipping label for a shipped order with carrier and tracking details',
      params, querystring: obj({ location_id: id }, ['location_id']),
      response: { 200: { type: 'string', description: 'Printable HTML shipping label' }, ...errors },
    },
  }, async (request, reply) => {
    const location = z.object({ location_id: uuid }).parse(request.query).location_id;
    const { html, filename, csp } = await shippingLabelPage(db, actorOf(request), location, parsedId(request));
    return reply
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Content-Disposition', `inline; filename="${filename}"`)
      .header('Content-Security-Policy', csp)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(html);
  });
  app.post('/api/v1/fulfillment/orders/:id/return', {
    schema: { summary: 'Mark a shipped online order returned and restock its shipped items once', params, querystring: obj({ location_id: id }, ['location_id']), body: returnBody, response: result(orderDetailResponse) },
  }, async request => {
    const location = z.object({ location_id: uuid }).parse(request.query).location_id;
    return returnFulfillmentOrder(db, actorOf(request), location, parsedId(request), returnOrderInput.parse(request.body ?? {}));
  });
}
