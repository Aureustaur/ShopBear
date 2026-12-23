import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import { createExpense, createExpenseInput, expenseCategories, expenseListQuery, listExpenses, voidExpense, voidExpenseInput } from './expenses.js';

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
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 503: error };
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
const voidBody = obj({ reason: { type: 'string', minLength: 1, maxLength: 400 } }, ['reason']);
const listQuery = obj({ location_id: id, from: dateString, to: dateString }, ['location_id']);

const expenseResponse = obj({
  id, organization_id: id, location_id: id, expense_date: dateString, vendor_id: nullableId, vendor_name: nullableString,
  category: { type: 'string', enum: [...expenseCategories] }, description: str, amount: numericString, tax_amount: numericString,
  created_by: nullableId, created_at: timestamp, voided: { type: 'boolean' }, void_reason: nullableString,
}, ['id', 'organization_id', 'location_id', 'expense_date', 'vendor_id', 'vendor_name', 'category', 'description', 'amount', 'tax_amount', 'created_by', 'created_at', 'voided', 'void_reason'], true);
const voidResponse = obj({ id, expense_id: id, reason: str, created_at: timestamp }, ['id', 'expense_id', 'reason', 'created_at'], true);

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
  app.post('/api/v1/expenses/:id/void', { schema: { summary: 'Void an expense (manager only). The original row stays and reports skip it.', params, body: voidBody, response: result(voidResponse, 201) } }, async (request, reply) => {
    const body = voidExpenseInput.parse(request.body);
    return reply.code(201).send(await voidExpense(db, actorOf(request), parsedId(request), body.reason));
  });
}
