import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import {
  taxLevels, productTypes, setTaxRulesInput, setTaxabilityInput, customerTaxExemptInput,
  getTaxRules, setTaxRules, getTaxability, setTaxability, setCustomerTaxExempt,
} from './tax.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
const timestamp = { type: 'string', format: 'date-time' };
const numericString = { type: 'string', description: 'Decimal value returned as a string' };
const rateSchema = { anyOf: [{ type: 'string', pattern: '^(0(\\.\\d{1,6})?|1(\\.0{1,6})?)$' }, { type: 'number', minimum: 0, maximum: 1 }], description: 'Tax rate from 0 to 1, up to six decimal places' };
const dateSchema = { type: 'string', format: 'date', description: 'Calendar date in YYYY-MM-DD format' };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 503: error };
const result = (schema: object, status = 200): Record<number, object> => ({ ...errors, [status]: schema });
const arrayOf = (items: object) => ({ type: 'array', items });
const params = obj({ id }, ['id']);
const locationQuery = obj({ location_id: id }, ['location_id']);
const parsedId = (request: FastifyRequest) => z.object({ id: uuid }).parse(request.params).id;
const locationInput = z.object({ location_id: uuid }).strict();

const ruleBody = obj({ level: { type: 'string', enum: [...taxLevels] }, name: { type: 'string', minLength: 1, maxLength: 200 }, rate: rateSchema,
  effective_from: dateSchema, effective_to: { ...dateSchema, type: ['string', 'null'] }, is_active: { type: 'boolean' } }, ['level', 'name', 'rate', 'effective_from']);
const ruleResponse = obj({ id, organization_id: id, location_id: id, level: { type: 'string', enum: [...taxLevels] }, name: str, rate: numericString,
  effective_from: str, effective_to: nullableString, is_active: { type: 'boolean' }, created_at: timestamp, updated_at: timestamp },
  ['id', 'organization_id', 'location_id', 'level', 'name', 'rate', 'effective_from', 'effective_to', 'is_active', 'created_at', 'updated_at'], true);
const taxabilityBody = obj({ location_id: id, items: { type: 'array', minItems: 1, maxItems: 4, items: obj({ product_type: { type: 'string', enum: [...productTypes] }, taxable: { type: 'boolean' } }, ['product_type', 'taxable']) } }, ['location_id', 'items']);
const taxabilityResponse = obj({ product_type: { type: 'string', enum: [...productTypes] }, taxable: { type: 'boolean' } }, ['product_type', 'taxable']);
const customerExemptBody = obj({ tax_exempt: { type: 'boolean' }, resale_cert_no: { type: ['string', 'null'], maxLength: 2000 } }, ['tax_exempt']);
const customerResponse = obj({ id, organization_id: id, location_id: id, display_name: str, tax_exempt: { type: 'boolean' }, resale_cert_no: nullableString }, ['id', 'organization_id', 'location_id', 'display_name', 'tax_exempt', 'resale_cert_no'], true);

export async function registerTaxRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  app.get('/api/v1/tax/rules', { schema: { summary: 'List tax rules at a location (tax.manage)', querystring: locationQuery, response: result(arrayOf(ruleResponse)) } }, async request =>
    getTaxRules(db, actorOf(request), locationInput.parse(request.query).location_id));
  app.put('/api/v1/tax/rules', { schema: { summary: 'Replace the tax rules at a location (tax.manage)', body: obj({ location_id: id, rules: { type: 'array', maxItems: 50, items: ruleBody } }, ['location_id', 'rules']), response: result(arrayOf(ruleResponse)) } }, async request =>
    setTaxRules(db, actorOf(request), setTaxRulesInput.parse(request.body)));

  app.get('/api/v1/tax/taxability', { schema: { summary: 'Get item-type taxability at a location (tax.manage)', querystring: locationQuery, response: result(arrayOf(taxabilityResponse)) } }, async request =>
    getTaxability(db, actorOf(request), locationInput.parse(request.query).location_id));
  app.put('/api/v1/tax/taxability', { schema: { summary: 'Set item-type taxability at a location (tax.manage)', body: taxabilityBody, response: result(arrayOf(taxabilityResponse)) } }, async request =>
    setTaxability(db, actorOf(request), setTaxabilityInput.parse(request.body)));

  app.put('/api/v1/tax/customers/:id/exempt', { schema: { summary: 'Set a customer tax-exempt flag and certificate reference (tax.manage)', params, body: customerExemptBody, response: result(customerResponse) } }, async request =>
    setCustomerTaxExempt(db, actorOf(request), parsedId(request), customerTaxExemptInput.parse(request.body)));
}
