import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import { productTypes, taxLevels } from './tax.js';
import {
  createInvoiceInput, createPaymentInput, voidInvoiceInput, createDepositInput, applyDepositInput, refundDepositInput, unapplyDepositInput,
  listInvoices, createInvoice, getInvoice, addInvoicePayment, voidInvoice, listInvoiceDeposits, createInvoiceDeposit, applyInvoiceDeposit, refundInvoiceDeposit, unapplyInvoiceDeposit,
} from './invoices.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableId = { type: ['string', 'null'], format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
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
const locationInput = z.object({ location_id: uuid }).strict();

const lineBody = obj({
  product_id: id, description: { type: 'string', minLength: 1, maxLength: 200 }, product_type: { type: 'string', enum: [...productTypes] },
  quantity: quantitySchema, unit_price: priceSchema, unit_cost: priceSchema,
}, ['quantity', 'unit_price']);
const invoiceBody = obj({
  location_id: id, customer_id: id,
  apply_deposits: { type: 'boolean', default: true, description: 'Apply available customer deposits for this customer and location automatically; set false to apply manually' },
  lines: { type: 'array', minItems: 1, maxItems: 200, items: lineBody },
}, ['location_id', 'lines']);
const paymentBody = obj({
  amount: moneySchema, method: { type: 'string', enum: ['cash', 'card', 'check', 'bank_transfer', 'other'] },
  reference: { type: ['string', 'null'], maxLength: 4000 },
}, ['amount', 'method']);
const voidBody = obj({ reason: { type: ['string', 'null'], maxLength: 4000 } });
const paymentMethods = ['cash', 'card', 'check', 'bank_transfer', 'other'] as const;
const positiveMoneySchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', exclusiveMinimum: 0 }], description: 'Money amount greater than zero, up to two decimal places' };
const depositBody = obj({
  location_id: id, customer_id: id, amount: positiveMoneySchema, method: { type: 'string', enum: [...paymentMethods] },
  reference: { type: ['string', 'null'], maxLength: 4000 },
}, ['location_id', 'amount', 'method']);
const depositApplicationBody = obj({ deposit_id: id, amount: positiveMoneySchema }, ['deposit_id', 'amount']);
const depositUnapplicationBody = obj({
  application_id: id, amount: positiveMoneySchema, reason: { type: ['string', 'null'], maxLength: 4000 },
}, ['application_id', 'amount']);
const refundBody = obj({
  amount: positiveMoneySchema, method: { type: 'string', enum: [...paymentMethods] },
  reference: { type: ['string', 'null'], maxLength: 4000 },
}, ['amount', 'method']);

const invoiceLineResponse = obj({
  id, organization_id: id, location_id: id, invoice_id: id, line_no: { type: 'integer' }, product_id: nullableId,
  product_type: { type: 'string', enum: [...productTypes] }, description: str, quantity: numericString, unit_price: numericString,
  unit_cost: nullableString, line_subtotal: numericString, taxable: { type: 'boolean' }, tax_amount: numericString, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'invoice_id', 'line_no', 'product_id', 'product_type', 'description', 'quantity', 'unit_price', 'unit_cost', 'line_subtotal', 'taxable', 'tax_amount', 'created_at'], true);
const taxLineResponse = obj({
  id, organization_id: id, location_id: id, invoice_id: id, jurisdiction_level: { type: 'string', enum: [...taxLevels] },
  jurisdiction_name: str, rate: numericString, taxable_amount: numericString, tax_amount: numericString, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'invoice_id', 'jurisdiction_level', 'jurisdiction_name', 'rate', 'taxable_amount', 'tax_amount', 'created_at'], true);
const paymentResponse = obj({
  id, organization_id: id, location_id: id, invoice_id: id, amount: numericString, method: str, reference: nullableString, created_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'invoice_id', 'amount', 'method', 'reference', 'created_by', 'created_at'], true);
const voidResponse = obj({
  id, organization_id: id, location_id: id, invoice_id: id, reason: nullableString, voided_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'invoice_id', 'reason', 'voided_by', 'created_at'], true);
const refundResponse = obj({
  id, organization_id: id, location_id: id, deposit_id: id, amount: numericString, method: str, reference: nullableString,
  refunded_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'deposit_id', 'amount', 'method', 'reference', 'refunded_by', 'created_at'], true);
const depositResponse = obj({
  id, organization_id: id, location_id: id, customer_id: nullableId, amount: numericString, method: str, reference: nullableString,
  applied: numericString, unapplied: numericString, refunded: numericString, remaining: numericString, refunds: arrayOf(refundResponse),
  created_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'customer_id', 'amount', 'method', 'reference', 'applied', 'unapplied', 'refunded', 'remaining', 'refunds', 'created_by', 'created_at'], true);
const depositApplicationResponse = obj({
  id, organization_id: id, location_id: id, deposit_id: id, invoice_id: id, amount: numericString, unapplied: numericString,
  method: str, reference: nullableString, deposit_created_at: timestamp, applied_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'deposit_id', 'invoice_id', 'amount', 'unapplied', 'method', 'reference', 'deposit_created_at', 'applied_by', 'created_at'], true);
const invoiceResponse = obj({
  id, organization_id: id, location_id: id, customer_id: nullableId, number: str, customer_name: str, customer_tax_exempt: { type: 'boolean' },
  location_name: str, location_jurisdiction: { type: 'object', additionalProperties: true }, subtotal: numericString, tax_total: numericString,
  total: numericString, created_by: nullableId, created_at: timestamp, balance_due: numericString,
  lines: arrayOf(invoiceLineResponse), tax_lines: arrayOf(taxLineResponse), payments: arrayOf(paymentResponse), deposits: arrayOf(depositApplicationResponse),
  voided: { anyOf: [voidResponse, { type: 'null' }] },
}, ['id', 'organization_id', 'location_id', 'customer_id', 'number', 'customer_name', 'customer_tax_exempt', 'location_name', 'location_jurisdiction',
  'subtotal', 'tax_total', 'total', 'created_by', 'created_at', 'balance_due', 'lines', 'tax_lines', 'payments', 'deposits', 'voided'], true);
const invoiceSummaryResponse = obj({
  id, organization_id: id, location_id: id, customer_id: nullableId, number: str, customer_name: str, customer_tax_exempt: { type: 'boolean' },
  location_name: str, subtotal: numericString, tax_total: numericString, total: numericString, paid: numericString, balance_due: numericString,
  voided: { type: 'boolean' }, created_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'customer_id', 'number', 'customer_name', 'customer_tax_exempt', 'location_name', 'subtotal',
  'tax_total', 'total', 'paid', 'balance_due', 'voided', 'created_by', 'created_at'], true);

export async function registerInvoiceRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  app.get('/api/v1/invoices', { schema: { summary: 'List invoices at a location', querystring: locationQuery, response: result(arrayOf(invoiceSummaryResponse)) } }, async request =>
    listInvoices(db, actorOf(request), locationInput.parse(request.query).location_id));
  app.post('/api/v1/invoices', { schema: { summary: 'Create an immutable invoice with frozen lines and tax snapshot', body: invoiceBody, response: result(invoiceResponse, 201) } }, async (request, reply) =>
    reply.code(201).send(await createInvoice(db, actorOf(request), createInvoiceInput.parse(request.body))));
  app.get('/api/v1/invoices/:id', { schema: { summary: 'Get an invoice snapshot with lines, tax breakdown, and payments', params, response: result(invoiceResponse) } }, async request =>
    getInvoice(db, actorOf(request), parsedId(request)));
  app.post('/api/v1/invoices/:id/payments', { schema: { summary: 'Record an invoice payment', params, body: paymentBody, response: result(invoiceResponse) } }, async request =>
    addInvoicePayment(db, actorOf(request), parsedId(request), createPaymentInput.parse(request.body)));
  app.post('/api/v1/invoices/:id/deposits', { schema: { summary: 'Apply a customer deposit to an invoice balance', params, body: depositApplicationBody, response: result(invoiceResponse) } }, async request =>
    applyInvoiceDeposit(db, actorOf(request), parsedId(request), applyDepositInput.parse(request.body)));
  app.post('/api/v1/invoices/:id/deposits/unapply', { schema: { summary: 'Unapply part or all of a deposit applied to an invoice', params, body: depositUnapplicationBody, response: result(invoiceResponse) } }, async request =>
    unapplyInvoiceDeposit(db, actorOf(request), parsedId(request), unapplyDepositInput.parse(request.body)));
  app.get('/api/v1/invoice-deposits', { schema: { summary: 'List customer deposits at a location with applied and remaining amounts', querystring: locationQuery, response: result(arrayOf(depositResponse)) } }, async request =>
    listInvoiceDeposits(db, actorOf(request), locationInput.parse(request.query).location_id));
  app.post('/api/v1/invoice-deposits', { schema: { summary: 'Record a customer or walk-in deposit held for future invoices', body: depositBody, response: result(depositResponse, 201) } }, async (request, reply) =>
    reply.code(201).send(await createInvoiceDeposit(db, actorOf(request), createDepositInput.parse(request.body))));
  app.post('/api/v1/invoice-deposits/:id/refunds', { schema: { summary: 'Refund the unapplied balance of a customer deposit', params, body: refundBody, response: result(refundResponse, 201) } }, async (request, reply) =>
    reply.code(201).send(await refundInvoiceDeposit(db, actorOf(request), parsedId(request), refundDepositInput.parse(request.body))));
  app.post('/api/v1/invoices/:id/void', { schema: { summary: 'Void an invoice without changing its snapshot', params, body: voidBody, response: result(invoiceResponse) } }, async request =>
    voidInvoice(db, actorOf(request), parsedId(request), voidInvoiceInput.parse(request.body ?? {})));
}
