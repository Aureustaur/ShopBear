import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import {
  createExpense, createExpenseInput, expenseCategories, expenseListQuery, listExpenses, listExpenseHistory, updateExpense, updateExpenseInput, voidExpense, voidExpenseInput,
  expenseReceiptMimeTypes, expenseReceiptUploadInput, listExpenseReceipts, createExpenseReceipt, expenseReceiptContent,
  recurringFrequencies, recurringExpenseInput, recurringExpensePatchInput, postRecurringInput,
  listRecurringExpenses, createRecurringExpense, updateRecurringExpense, postDueRecurringExpenses,
} from './expenses.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableId = { type: ['string', 'null'], format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
const timestamp = { type: 'string', format: 'date-time' };
const numericString = { type: 'string', description: 'Decimal value returned as a string' };
const dateString = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Date as YYYY-MM-DD' };
const moneySchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', minimum: 0 }], description: 'Money amount, up to two decimal places' };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 413: error, 503: error };
const result = (schema: object, status = 200): Record<number, object> => ({ ...errors, [status]: schema });
const arrayOf = (items: object) => ({ type: 'array', items });
const params = obj({ id }, ['id']);
const parsedId = (request: FastifyRequest) => z.object({ id: uuid }).parse(request.params).id;

const expenseBody = obj({
  location_id: id, expense_date: dateString, vendor_id: nullableId,
  category: { type: 'string', enum: [...expenseCategories] },
  description: { type: 'string', minLength: 1, maxLength: 400 },
  amount: moneySchema, tax_amount: moneySchema,
}, ['location_id', 'expense_date', 'category', 'description', 'amount']);
const expensePatchBody = obj({
  expense_date: dateString, vendor_id: nullableId, category: { type: 'string', enum: [...expenseCategories] },
  description: { type: 'string', minLength: 1, maxLength: 400 }, amount: moneySchema, tax_amount: moneySchema,
});
const voidBody = obj({ reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['reason']);
const listQuery = obj({ location_id: id, from: dateString, to: dateString }, ['location_id']);

const expenseResponse = obj({
  id, organization_id: id, location_id: id, expense_date: dateString, vendor_id: nullableId, vendor_name: nullableString,
  category: { type: 'string', enum: [...expenseCategories] }, description: str, amount: numericString, tax_amount: numericString,
  created_by: nullableId, created_at: timestamp, voided: { type: 'boolean' }, void_reason: nullableString,
  receipt_count: { type: 'integer' },
}, ['id', 'organization_id', 'location_id', 'expense_date', 'vendor_id', 'vendor_name', 'category', 'description', 'amount', 'tax_amount', 'created_by', 'created_at', 'voided', 'void_reason', 'receipt_count'], true);
const voidResponse = obj({ id, expense_id: id, reason: str, created_at: timestamp }, ['id', 'expense_id', 'reason', 'created_at'], true);
const expenseHistoryResponse = obj({
  id, sequence: { type: 'string', pattern: '^\\d+$', description: 'History sequence as a decimal integer string' },
  event_type: { type: 'string', enum: ['baseline', 'created', 'updated', 'voided'], description: 'A baseline is the expense state at migration, not its prior history' },
  expense_date: dateString, vendor_id: nullableId, category: { type: 'string', enum: [...expenseCategories] },
  description: str, amount: numericString, tax_amount: numericString, void_reason: nullableString, recorded_at: timestamp,
}, ['id', 'sequence', 'event_type', 'expense_date', 'vendor_id', 'category', 'description', 'amount', 'tax_amount', 'void_reason', 'recorded_at']);
const receiptResponse = obj({
  id, organization_id: id, location_id: id, expense_id: id, filename: str,
  mime_type: { type: 'string', enum: [...expenseReceiptMimeTypes] }, byte_size: { type: 'integer' },
  uploaded_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'expense_id', 'filename', 'mime_type', 'byte_size', 'uploaded_by', 'created_at'], true);
const receiptUploadBody = obj({
  filename: { type: 'string', minLength: 1, maxLength: 255 },
  mime_type: { type: 'string', enum: [...expenseReceiptMimeTypes] },
  data_base64: { type: 'string', minLength: 1, maxLength: 2796204, description: 'Canonical base64 encoding of a receipt up to 2 MiB' },
}, ['filename', 'mime_type', 'data_base64']);
const receiptExtensions: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'application/pdf': 'pdf' };

const recurringBody = obj({
  location_id: id, vendor_id: nullableId, category: { type: 'string', enum: [...expenseCategories] },
  description: { type: 'string', minLength: 1, maxLength: 400 }, amount: moneySchema, tax_amount: moneySchema,
  frequency: { type: 'string', enum: [...recurringFrequencies] }, next_due_date: dateString,
}, ['location_id', 'category', 'description', 'amount', 'frequency', 'next_due_date']);
const recurringPatchBody = obj({
  vendor_id: nullableId, category: { type: 'string', enum: [...expenseCategories] },
  description: { type: 'string', minLength: 1, maxLength: 400 }, amount: moneySchema, tax_amount: moneySchema,
  frequency: { type: 'string', enum: [...recurringFrequencies] }, next_due_date: dateString, is_active: { type: 'boolean' },
});
const recurringPostBody = obj({ location_id: id, as_of: dateString }, ['location_id']);
const recurringQuery = obj({ location_id: id }, ['location_id']);
const recurringResponse = obj({
  id, organization_id: id, location_id: id, vendor_id: nullableId, vendor_name: nullableString,
  category: { type: 'string', enum: [...expenseCategories] }, description: str, amount: numericString, tax_amount: numericString,
  frequency: { type: 'string', enum: [...recurringFrequencies] }, next_due_date: dateString, is_active: { type: 'boolean' },
  created_by: nullableId, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'vendor_id', 'vendor_name', 'category', 'description', 'amount', 'tax_amount',
  'frequency', 'next_due_date', 'is_active', 'created_by', 'created_at', 'updated_at'], true);
const recurringPostingResponse = obj({
  id, organization_id: id, location_id: id, schedule_id: id, expense_id: id, due_date: dateString, created_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'schedule_id', 'expense_id', 'due_date', 'created_by', 'created_at'], true);
const recurringPostResponse = obj({
  as_of: dateString, posted_count: { type: 'integer' }, postings: arrayOf(recurringPostingResponse), schedules: arrayOf(recurringResponse),
}, ['as_of', 'posted_count', 'postings', 'schedules'], true);

export async function registerExpenseRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  app.get('/api/v1/expenses', { schema: { summary: 'List expenses at a location, optionally by date range', querystring: listQuery, response: result(arrayOf(expenseResponse)) } }, async request =>
    listExpenses(db, actorOf(request), expenseListQuery.parse(request.query)));
  app.post('/api/v1/expenses', { schema: { summary: 'Record an expense', body: expenseBody, response: result(expenseResponse, 201) } }, async (request, reply) =>
    reply.code(201).send(await createExpense(db, principal(request) ?? null, createExpenseInput.parse(request.body))));
  app.patch('/api/v1/expenses/:id', {
    schema: { summary: 'Edit an active expense. Voided and recurring-posted rows stay locked.', params, body: expensePatchBody, response: result(expenseResponse) },
  }, async request => updateExpense(db, actorOf(request), parsedId(request), updateExpenseInput.parse(request.body)));
  app.post('/api/v1/expenses/:id/void', { schema: { summary: 'Void an expense (manager only). The original row stays and reports skip it.', params, body: voidBody, response: result(voidResponse, 201) } }, async (request, reply) => {
    const body = voidExpenseInput.parse(request.body);
    return reply.code(201).send(await voidExpense(db, actorOf(request), parsedId(request), body.reason));
  });
  app.get('/api/v1/expenses/:id/history', { schema: { summary: 'List recorded expense snapshots in sequence order', params, response: result(arrayOf(expenseHistoryResponse)) } }, async request =>
    listExpenseHistory(db, actorOf(request), parsedId(request)));
  app.get('/api/v1/expenses/:id/receipts', { schema: { summary: 'List receipt photos and PDFs for an expense', params, response: result(arrayOf(receiptResponse)) } }, async request =>
    listExpenseReceipts(db, actorOf(request), parsedId(request)));
  app.post('/api/v1/expenses/:id/receipts', {
    bodyLimit: 2800000,
    schema: { summary: 'Upload a receipt image or PDF up to 2 MiB for an expense', params, body: receiptUploadBody, response: result(receiptResponse, 201) },
  }, async (request, reply) => {
    const input = expenseReceiptUploadInput.parse(request.body);
    return reply.code(201).send(await createExpenseReceipt(db, principal(request) ?? null, parsedId(request), input));
  });
  app.get('/api/v1/recurring-expenses', { schema: { summary: 'List recurring expense schedules at a location', querystring: recurringQuery, response: result(arrayOf(recurringResponse)) } }, async request => {
    const q = z.object({ location_id: uuid }).strict().parse(request.query);
    return listRecurringExpenses(db, actorOf(request), q.location_id);
  });
  app.post('/api/v1/recurring-expenses', { schema: { summary: 'Create a recurring expense schedule', body: recurringBody, response: result(recurringResponse, 201) } }, async (request, reply) =>
    reply.code(201).send(await createRecurringExpense(db, principal(request) ?? null, recurringExpenseInput.parse(request.body))));
  app.patch('/api/v1/recurring-expenses/:id', { schema: { summary: 'Update, pause, or resume a recurring expense schedule', params, body: recurringPatchBody, response: result(recurringResponse) } }, async request =>
    updateRecurringExpense(db, actorOf(request), parsedId(request), recurringExpensePatchInput.parse(request.body)));
  app.post('/api/v1/recurring-expenses/post-due', { schema: { summary: 'Post due recurring expense rows up to as_of and advance each next due date', body: recurringPostBody, response: result(recurringPostResponse) } }, async request =>
    postDueRecurringExpenses(db, principal(request) ?? null, postRecurringInput.parse(request.body)));
  app.get('/api/v1/expense-receipts/:id/content', { schema: { summary: 'Download an expense receipt photo or PDF', params, response: result({ type: 'string', format: 'binary' }) } }, async (request, reply) => {
    const id = parsedId(request);
    const receipt = await expenseReceiptContent(db, principal(request) ?? null, id);
    return reply.type(receipt.mime_type)
      .header('Content-Disposition', `attachment; filename="receipt-${id}.${receiptExtensions[receipt.mime_type] ?? 'bin'}"`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cache-Control', 'private, no-store')
      .send(receipt.content);
  });
}
