import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import {
  createRegisterInput, openSessionInput, closeSessionInput, createSaleInput, salePreviewInput, createRefundInput, refundPreviewInput,
  listRegisters, createRegister, listSessions, openRegisterSession, closeRegisterSession, listSales, createSale, previewSale, createRefund, previewRefund, zReport,
} from './pos.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableId = { type: ['string', 'null'], format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
const nullableTimestamp = { type: ['string', 'null'], format: 'date-time' };
const timestamp = { type: 'string', format: 'date-time' };
const numericString = { type: 'string', description: 'Decimal value returned as a string' };
const moneySchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', minimum: 0 }], description: 'Money amount, up to two decimal places' };
const priceSchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,4})?$' }, { type: 'number', minimum: 0 }], description: 'Unit price, up to four decimal places' };
const quantitySchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,3})?$' }, { type: 'number', exclusiveMinimum: 0 }], description: 'Positive decimal quantity, up to three decimal places' };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 503: error };
const result = (schema: object, status = 200): Record<number, object> => ({ ...errors, [status]: schema });
const arrayOf = (items: object) => ({ type: 'array', items });
const params = obj({ id }, ['id']);
const locationQuery = obj({ location_id: id }, ['location_id']);
const parsedId = (request: FastifyRequest) => z.object({ id: uuid }).parse(request.params).id;

const registerResponse = obj({ id, organization_id: id, location_id: id, code: str, name: str, is_active: { type: 'boolean' }, created_at: timestamp, updated_at: timestamp },
  ['id', 'organization_id', 'location_id', 'code', 'name', 'is_active', 'created_at', 'updated_at'], true);
const sessionResponse = obj({
  id, organization_id: id, location_id: id, register_id: id, status: { type: 'string', enum: ['open', 'closed'] }, opening_cash: numericString,
  expected_cash: { type: ['string', 'null'] }, counted_cash: { type: ['string', 'null'] }, variance: { type: ['string', 'null'] },
  opened_by: nullableId, closed_by: nullableId, opened_at: timestamp, closed_at: nullableTimestamp,
}, ['id', 'organization_id', 'location_id', 'register_id', 'status', 'opening_cash', 'expected_cash', 'counted_cash', 'variance', 'opened_by', 'closed_by', 'opened_at', 'closed_at'], true);
const saleLineResponse = obj({
  id, organization_id: id, location_id: id, sale_id: id, product_id: id, bin_id: nullableId, inventory_unit_id: nullableId,
  description: str, sku: str, quantity: numericString, unit_price: numericString, unit_cost: numericString, line_total: numericString,
  taxable: { type: 'boolean' }, tax_amount: numericString, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'sale_id', 'product_id', 'bin_id', 'inventory_unit_id', 'description', 'sku', 'quantity', 'unit_price', 'unit_cost', 'line_total', 'taxable', 'tax_amount', 'created_at'], true);
const saleTaxLineResponse = obj({
  id, organization_id: id, location_id: id, sale_id: id, jurisdiction_level: { type: 'string', enum: ['state', 'county', 'city'] },
  jurisdiction_name: str, rate: numericString, taxable_amount: numericString, tax_amount: numericString, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'sale_id', 'jurisdiction_level', 'jurisdiction_name', 'rate', 'taxable_amount', 'tax_amount', 'created_at'], true);
const saleResponse = obj({
  id, organization_id: id, location_id: id, session_id: id, number: str, subtotal: numericString, tax_amount: numericString, total: numericString,
  change_due: numericString, created_by: nullableId, created_at: timestamp, lines: arrayOf(saleLineResponse), tax_lines: arrayOf(saleTaxLineResponse),
}, ['id', 'organization_id', 'location_id', 'session_id', 'number', 'subtotal', 'tax_amount', 'total', 'change_due', 'created_by', 'created_at', 'lines', 'tax_lines'], true);
const refundResponse = obj({
  id, organization_id: id, location_id: id, session_id: id, sale_id: id, total: numericString, tax_amount: numericString, created_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'session_id', 'sale_id', 'total', 'tax_amount', 'created_by', 'created_at'], true);
const salePreviewResponse = obj({
  subtotal: numericString, tax_amount: numericString, total: numericString,
  lines: arrayOf(obj({ index: { type: 'integer' }, product_id: id, quantity: numericString, unit_price: numericString, line_total: numericString,
    taxable: { type: 'boolean' }, tax_amount: numericString }, ['index', 'product_id', 'quantity', 'unit_price', 'line_total', 'taxable', 'tax_amount'], true)),
  tax_lines: arrayOf(obj({ jurisdiction_level: { type: 'string', enum: ['state', 'county', 'city'] }, jurisdiction_name: str, rate: numericString,
    taxable_amount: numericString, tax_amount: numericString }, ['jurisdiction_level', 'jurisdiction_name', 'rate', 'taxable_amount', 'tax_amount'], true)),
}, ['subtotal', 'tax_amount', 'total', 'lines', 'tax_lines'], true);
const refundPreviewResponse = obj({
  tax_amount: numericString, total: numericString,
  lines: arrayOf(obj({ sale_line_id: id, amount: numericString, tax_amount: numericString, total: numericString }, ['sale_line_id', 'amount', 'tax_amount', 'total'], true)),
}, ['tax_amount', 'total', 'lines'], true);
const zResponse = obj({
  session: obj({}, [], true), sales_count: { type: 'integer' }, gross_sales: numericString, tax_amount: numericString, refunds: numericString, net_sales: numericString,
  tenders: obj({ cash_sales: numericString, card_sales: numericString, cash_refunds: numericString, card_refunds: numericString }, ['cash_sales', 'card_sales', 'cash_refunds', 'card_refunds']),
  expected_cash: nullableString, counted_cash: nullableString, variance: nullableString,
}, ['session', 'sales_count', 'gross_sales', 'tax_amount', 'refunds', 'net_sales', 'tenders', 'expected_cash', 'counted_cash', 'variance'], true);

const tenderBody = obj({ type: { type: 'string', enum: ['cash', 'card'] }, amount: moneySchema, card_reference: { type: ['string', 'null'], maxLength: 4000 } }, ['type', 'amount']);
const saleLinesSchema = { type: 'array', minItems: 1, maxItems: 200, items: obj({ product_id: id, quantity: quantitySchema, unit_price: priceSchema, bin_id: nullableId, inventory_unit_id: nullableId }, ['product_id', 'quantity', 'unit_price']) };
const refundLinesSchema = { type: 'array', minItems: 1, maxItems: 200, items: obj({ sale_line_id: id, quantity: quantitySchema, disposition: { type: 'string', enum: ['restock', 'defective'] }, amount: moneySchema }, ['sale_line_id', 'quantity', 'disposition', 'amount']) };
const saleBody = obj({
  session_id: id, lines: saleLinesSchema,
  tenders: { type: 'array', minItems: 1, maxItems: 10, items: tenderBody },
}, ['session_id', 'lines', 'tenders']);
const salePreviewBody = obj({ session_id: id, lines: saleLinesSchema }, ['session_id', 'lines']);
const refundBody = obj({ session_id: id, lines: refundLinesSchema, tender: tenderBody }, ['session_id', 'lines', 'tender']);
const refundPreviewBody = obj({ session_id: id, lines: refundLinesSchema }, ['session_id', 'lines']);

const locationInput = z.object({ location_id: uuid }).strict();
const salesQuery = z.object({ location_id: uuid, session_id: uuid.optional() }).strict();

export async function registerPosRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  app.get('/api/v1/pos/registers', { schema: { summary: 'List POS registers at a location', querystring: locationQuery, response: result(arrayOf(registerResponse)) } }, async request => {
    return listRegisters(db, actorOf(request), locationInput.parse(request.query).location_id);
  });
  app.post('/api/v1/pos/registers', { schema: { summary: 'Create a POS register', body: obj({ location_id: id, code: { type: 'string', minLength: 1, maxLength: 200 }, name: { type: 'string', minLength: 1, maxLength: 200 } }, ['location_id', 'code', 'name']), response: result(registerResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await createRegister(db, actorOf(request), createRegisterInput.parse(request.body)));
  });

  app.get('/api/v1/pos/sessions', { schema: { summary: 'List recent register sessions at a location', querystring: locationQuery, response: result(arrayOf(sessionResponse)) } }, async request => {
    return listSessions(db, actorOf(request), locationInput.parse(request.query).location_id);
  });
  app.post('/api/v1/pos/sessions', { schema: { summary: 'Open a register session with an opening cash count', body: obj({ location_id: id, register_id: id, opening_cash: moneySchema }, ['location_id', 'register_id', 'opening_cash']), response: result(sessionResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await openRegisterSession(db, actorOf(request), openSessionInput.parse(request.body)));
  });
  app.post('/api/v1/pos/sessions/:id/close', { schema: { summary: 'Close a register session with a counted cash total', params, body: obj({ counted_cash: moneySchema }, ['counted_cash']), response: result(sessionResponse) } }, async request =>
    closeRegisterSession(db, actorOf(request), parsedId(request), closeSessionInput.parse(request.body)));
  app.get('/api/v1/pos/sessions/:id/z-report', { schema: { summary: 'Z-report totals for one session', params, response: result(zResponse) } }, async request => {
    return zReport(db, actorOf(request), parsedId(request));
  });

  app.get('/api/v1/pos/sales', { schema: { summary: 'List recent walk-in sales', querystring: obj({ location_id: id, session_id: id }, ['location_id']), response: result(arrayOf(saleResponse)) } }, async request => {
    const q = salesQuery.parse(request.query);
    return listSales(db, actorOf(request), q.location_id, q.session_id);
  });
  app.post('/api/v1/pos/sales/preview', { schema: { summary: 'Price a walk-in sale draft with per-line tax and totals, without writing', body: salePreviewBody, response: result(salePreviewResponse) } }, async request => {
    return previewSale(db, actorOf(request), salePreviewInput.parse(request.body));
  });
  app.post('/api/v1/pos/sales', { schema: { summary: 'Finalize a walk-in sale with tax, stock removal, and tenders', body: saleBody, response: result(saleResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await createSale(db, actorOf(request), createSaleInput.parse(request.body)));
  });
  app.post('/api/v1/pos/sales/:id/refunds/preview', { schema: { summary: 'Preview a refund tax amount and total without writing', params, body: refundPreviewBody, response: result(refundPreviewResponse) } }, async request => {
    return previewRefund(db, actorOf(request), parsedId(request), refundPreviewInput.parse(request.body));
  });
  app.post('/api/v1/pos/sales/:id/refunds', { schema: { summary: 'Refund part of a sale with tax and restock or defective disposition', params, body: refundBody, response: result(refundResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await createRefund(db, actorOf(request), parsedId(request), createRefundInput.parse(request.body)));
  });
}
