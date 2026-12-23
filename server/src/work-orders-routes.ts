import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import {
  STAGES, stageCode, salesTaskStatus, createWorkOrderInput, workOrderStageInput, workOrderNoteInput, workOrderLineInput,
  createQuoteInput, updateQuoteInput, createSalesTaskInput,
  listWorkOrders, getWorkOrder, createWorkOrder, moveWorkOrderStage, addWorkOrderNote, addWorkOrderLine,
  listQuotes, getQuote, createQuote, updateQuote, sendQuote, approveQuote, declineQuote, convertQuote,
  listSalesTasks, createSalesTask, completeSalesTask,
} from './work-orders.js';
import type { Principal } from './auth.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableId = { type: ['string', 'null'], format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
const nullableTimestamp = { type: ['string', 'null'], format: 'date-time' };
const timestamp = { type: 'string', format: 'date-time' };
const numericString = { type: 'string', description: 'Decimal value returned as a string' };
const quantitySchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,3})?$' }, { type: 'number', exclusiveMinimum: 0 }], description: 'Positive decimal quantity, up to three decimal places' };
const priceSchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', minimum: 0 }], description: 'Non-negative price, up to two decimal places' };
const stageEnum = [...STAGES.map(stage => stage.code)];
const quoteStatusEnum = ['draft', 'sent', 'approved', 'declined', 'converted'];
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 503: error };
const result = (schema: object, status = 200): Record<number, object> => ({ ...errors, [status]: schema });
const arrayOf = (items: object) => ({ type: 'array', items });
const params = obj({ id }, ['id']);

const stageEventResponse = obj({
  id, organization_id: id, location_id: id, work_order_id: id, from_stage: nullableString,
  to_stage: { type: 'string', enum: stageEnum }, actor_user_id: nullableId, actor_name: nullableString,
  actor_type: { type: 'string', enum: ['user', 'api_key'] }, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'work_order_id', 'from_stage', 'to_stage', 'actor_user_id', 'actor_name', 'actor_type', 'created_at'], true);
const noteResponse = obj({
  id, organization_id: id, location_id: id, work_order_id: id, body: str, created_by: nullableId, author_name: nullableString, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'work_order_id', 'body', 'created_by', 'created_at'], true);
const lineResponse = obj({
  id, organization_id: id, location_id: id, work_order_id: id, product_id: nullableId, reservation_id: nullableId, reservation_status: nullableString,
  description: str, quantity: numericString, unit_price: numericString, created_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'work_order_id', 'product_id', 'reservation_id', 'description', 'quantity', 'unit_price', 'created_at'], true);
const workOrderResponse = obj({
  id, organization_id: id, location_id: id, customer_id: id, equipment_id: nullableId,
  stage: { type: 'string', enum: stageEnum }, number: str, customer_name: str,
  equipment_type: nullableString, equipment_make: nullableString, equipment_model: nullableString, equipment_serial_number: nullableString,
  estimate_at: nullableTimestamp, intake_at: nullableTimestamp, diagnosis_at: nullableTimestamp, waiting_on_parts_at: nullableTimestamp,
  in_progress_at: nullableTimestamp, quality_check_at: nullableTimestamp, ready_at: nullableTimestamp, invoiced_closed_at: nullableTimestamp,
  created_by: nullableId, updated_by: nullableId, created_at: timestamp, updated_at: timestamp,
  available_stages: arrayOf({ type: 'string', enum: stageEnum }), stage_events: arrayOf(stageEventResponse),
  notes: arrayOf(noteResponse), lines: arrayOf(lineResponse), quote: { anyOf: [obj({ id, status: str, notes: nullableString }, ['id', 'status'], true), { type: 'null' }] },
}, ['id', 'organization_id', 'location_id', 'customer_id', 'equipment_id', 'stage', 'number', 'customer_name', 'created_at', 'updated_at'], true);

const quoteLineResponse = obj({
  id, organization_id: id, location_id: id, quote_id: id, product_id: nullableId, description: str,
  quantity: numericString, unit_price: numericString, position: { type: 'integer' },
}, ['id', 'organization_id', 'location_id', 'quote_id', 'product_id', 'description', 'quantity', 'unit_price', 'position'], true);
const quoteResponse = obj({
  id, organization_id: id, location_id: id, customer_id: id, work_order_id: nullableId,
  status: { type: 'string', enum: quoteStatusEnum }, notes: nullableString, customer_name: str, work_order_number: nullableString,
  sent_at: nullableTimestamp, approved_at: nullableTimestamp, declined_at: nullableTimestamp, converted_at: nullableTimestamp,
  created_by: nullableId, updated_by: nullableId, created_at: timestamp, updated_at: timestamp, lines: arrayOf(quoteLineResponse),
}, ['id', 'organization_id', 'location_id', 'customer_id', 'work_order_id', 'status', 'customer_name', 'created_at', 'updated_at'], true);

const taskResponse = obj({
  id, organization_id: id, location_id: id, title: str, notes: nullableString,
  customer_id: nullableId, work_order_id: nullableId, quote_id: nullableId, assignee_user_id: nullableId,
  customer_name: nullableString, work_order_number: nullableString, assignee_name: nullableString,
  due_at: timestamp, status: { type: 'string', enum: ['open', 'done'] }, overdue: { type: 'boolean' },
  completed_at: nullableTimestamp, completed_by: nullableId, created_by: nullableId, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'title', 'due_at', 'status', 'overdue', 'created_at', 'updated_at'], true);

const workOrderBody = obj({ location_id: id, customer_id: id, equipment_id: nullableId }, ['location_id', 'customer_id']);
const stageBody = obj({ stage: { type: 'string', enum: stageEnum } }, ['stage']);
const noteBody = obj({ body: { type: 'string', minLength: 1, maxLength: 4000 } }, ['body']);
const lineBody = obj({
  product_id: id, description: { type: 'string', minLength: 1, maxLength: 200 }, quantity: quantitySchema,
  unit_price: priceSchema, bin_id: nullableId, inventory_unit_id: nullableId,
});
const quoteLineProperties = { description: { type: 'string', minLength: 1, maxLength: 200 }, quantity: quantitySchema, unit_price: priceSchema, product_id: nullableId };
const quoteLineBody = obj(quoteLineProperties, ['description', 'quantity', 'unit_price']);
const quoteBody = obj({
  location_id: id, customer_id: id, notes: nullableString,
  lines: { type: 'array', items: quoteLineBody, minItems: 1, maxItems: 200 },
}, ['location_id', 'customer_id', 'lines']);
const quotePatch = obj({
  notes: nullableString,
  lines: { type: 'array', items: quoteLineBody, minItems: 1, maxItems: 200 },
});
const taskBody = obj({
  location_id: id, title: { type: 'string', minLength: 1, maxLength: 200 }, notes: nullableString,
  due_at: { type: 'string', format: 'date-time' }, customer_id: id, work_order_id: id, quote_id: id, assignee_user_id: id,
}, ['location_id', 'title', 'due_at']);

const parsedId = (request: FastifyRequest) => z.object({ id: uuid }).parse(request.params).id;
const workOrderQuery = z.object({ location_id: uuid, stage: stageCode.optional() }).strict();
const quoteQuery = z.object({ location_id: uuid, status: z.enum(['draft', 'sent', 'approved', 'declined', 'converted']).optional() }).strict();
const taskQuery = z.object({ location_id: uuid, status: salesTaskStatus.optional() }).strict();

export async function registerWorkOrderRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest): Principal => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };
  app.get('/api/v1/work-orders/stages', { schema: { summary: 'List work order lifecycle stages', response: result(arrayOf(obj({ code: str, label: str }, ['code', 'label']))) } }, async request => {
    actorOf(request);
    return STAGES.map(stage => ({ code: stage.code, label: stage.label }));
  });
  app.get('/api/v1/work-orders', {
    schema: {
      summary: 'List work orders at a location',
      querystring: obj({ location_id: id, stage: { type: 'string', enum: stageEnum } }, ['location_id']),
      response: result(arrayOf(workOrderResponse)),
    },
  }, async request => {
    const q = workOrderQuery.parse(request.query);
    return listWorkOrders(db, actorOf(request), q.location_id, q.stage);
  });
  app.post('/api/v1/work-orders', { schema: { summary: 'Create a work order at the Estimate stage', body: workOrderBody, response: result(workOrderResponse, 201) } }, async (request, reply) => {
    const p = actorOf(request);
    return reply.code(201).send(await createWorkOrder(db, p, createWorkOrderInput.parse(request.body)));
  });
  app.get('/api/v1/work-orders/:id', { schema: { summary: 'Get a work order with stage history, notes, lines, and quote', params, response: result(workOrderResponse) } }, async request =>
    getWorkOrder(db, actorOf(request), parsedId(request)));
  app.post('/api/v1/work-orders/:id/stage', { schema: { summary: 'Move a work order to an allowed stage', params, body: stageBody, response: result(workOrderResponse) } }, async request => {
    const p = actorOf(request);
    return moveWorkOrderStage(db, p, parsedId(request), workOrderStageInput.parse(request.body).stage);
  });
  app.post('/api/v1/work-orders/:id/notes', { schema: { summary: 'Add an immutable note to a work order', params, body: noteBody, response: result(noteResponse, 201) } }, async (request, reply) => {
    const p = actorOf(request);
    return reply.code(201).send(await addWorkOrderNote(db, p, parsedId(request), workOrderNoteInput.parse(request.body).body));
  });
  app.post('/api/v1/work-orders/:id/lines', { schema: { summary: 'Add a line; stocked products reserve stock through the inventory service', params, body: lineBody, response: result(lineResponse, 201) } }, async (request, reply) => {
    const p = actorOf(request);
    return reply.code(201).send(await addWorkOrderLine(db, p, parsedId(request), workOrderLineInput.parse(request.body)));
  });

  app.get('/api/v1/quotes', {
    schema: {
      summary: 'List quotes at a location',
      querystring: obj({ location_id: id, status: { type: 'string', enum: quoteStatusEnum } }, ['location_id']),
      response: result(arrayOf(quoteResponse)),
    },
  }, async request => {
    const q = quoteQuery.parse(request.query);
    return listQuotes(db, actorOf(request), q.location_id, q.status);
  });
  app.post('/api/v1/quotes', { schema: { summary: 'Create a draft quote with line items', body: quoteBody, response: result(quoteResponse, 201) } }, async (request, reply) => {
    const p = actorOf(request);
    return reply.code(201).send(await createQuote(db, p, createQuoteInput.parse(request.body)));
  });
  app.get('/api/v1/quotes/:id', { schema: { summary: 'Get a quote with line items', params, response: result(quoteResponse) } }, async request =>
    getQuote(db, actorOf(request), parsedId(request)));
  app.put('/api/v1/quotes/:id', { schema: { summary: 'Edit a draft or sent quote; converted quotes cannot be edited', params, body: quotePatch, response: result(quoteResponse) } }, async request => {
    const p = actorOf(request);
    return updateQuote(db, p, parsedId(request), updateQuoteInput.parse(request.body));
  });
  app.post('/api/v1/quotes/:id/send', { schema: { summary: 'Mark a draft quote as sent', params, response: result(quoteResponse) } }, async request =>
    sendQuote(db, actorOf(request), parsedId(request)));
  app.post('/api/v1/quotes/:id/approve', { schema: { summary: 'Approve a draft or sent quote', params, response: result(quoteResponse) } }, async request =>
    approveQuote(db, actorOf(request), parsedId(request)));
  app.post('/api/v1/quotes/:id/decline', { schema: { summary: 'Decline a draft or sent quote', params, response: result(quoteResponse) } }, async request =>
    declineQuote(db, actorOf(request), parsedId(request)));
  app.post('/api/v1/quotes/:id/convert', { schema: { summary: 'Convert an approved quote into a work order at Intake', params, response: result(workOrderResponse) } }, async request =>
    convertQuote(db, actorOf(request), parsedId(request)));

  app.get('/api/v1/sales-tasks', {
    schema: {
      summary: 'List sales tasks; open tasks are overdue first',
      querystring: obj({ location_id: id, status: { type: 'string', enum: ['open', 'done', 'all'] } }, ['location_id']),
      response: result(arrayOf(taskResponse)),
    },
  }, async request => {
    const q = taskQuery.parse(request.query);
    return listSalesTasks(db, actorOf(request), q.location_id, q.status ?? 'open');
  });
  app.post('/api/v1/sales-tasks', { schema: { summary: 'Create a sales follow-up task with a due date', body: taskBody, response: result(taskResponse, 201) } }, async (request, reply) => {
    const p = actorOf(request);
    return reply.code(201).send(await createSalesTask(db, p, createSalesTaskInput.parse(request.body)));
  });
  app.post('/api/v1/sales-tasks/:id/complete', { schema: { summary: 'Mark an open sales task done', params, response: result(taskResponse) } }, async request =>
    completeSalesTask(db, actorOf(request), parsedId(request)));
}
