import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import {
  invoicePdfDownload, invoicePrintPage, queueInvoiceEmail, listInvoiceDeliveries, sendInvoiceEmailInput,
} from './invoice-delivery.js';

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

const deliveryResponse = obj({
  id, organization_id: id, location_id: id, invoice_id: id, to_email: str, subject: str, note: nullableString,
  status: { type: 'string', enum: ['pending', 'sending', 'sent', 'failed'] }, attempts: { type: 'integer' },
  last_error: nullableString, next_attempt_at: nullableTimestamp, sent_at: nullableTimestamp, message_id: nullableString,
  created_by: nullableId, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'invoice_id', 'to_email', 'subject', 'note', 'status', 'attempts',
  'last_error', 'next_attempt_at', 'sent_at', 'message_id', 'created_by', 'created_at', 'updated_at'], true);

const emailBody = obj({
  to: { type: 'string', maxLength: 254 }, note: { type: ['string', 'null'], maxLength: 2000 },
});

export async function registerInvoiceDeliveryRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  app.get('/api/v1/invoices/:id/pdf', {
    schema: {
      summary: 'Download an invoice snapshot as a white-label PDF',
      params,
      response: { 200: { type: 'string', format: 'binary', description: 'PDF invoice document' }, ...errors },
    },
  }, async (request, reply) => {
    const { pdf, filename } = await invoicePdfDownload(db, actorOf(request), parsedId(request));
    return reply
      .header('Content-Type', 'application/pdf')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .header('Content-Length', String(pdf.length))
      .send(pdf);
  });

  app.get('/api/v1/invoices/:id/print', {
    schema: {
      summary: 'View a print-ready white-label invoice built from the frozen snapshot',
      params,
      response: { 200: { type: 'string', description: 'Printable HTML invoice document' }, ...errors },
    },
  }, async (request, reply) => {
    const { html, filename, csp } = await invoicePrintPage(db, actorOf(request), parsedId(request));
    return reply
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Content-Disposition', `inline; filename="${filename}"`)
      .header('Content-Security-Policy', csp)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(html);
  });

  app.post('/api/v1/invoices/:id/email', {
    schema: { summary: 'Queue the invoice PDF for email delivery with background retries', params, body: emailBody, response: { 202: deliveryResponse, ...errors } },
  }, async (request, reply) => {
    const input = sendInvoiceEmailInput.parse(request.body ?? {});
    const delivery = await queueInvoiceEmail(db, actorOf(request), parsedId(request), input);
    return reply.code(202).send(delivery);
  });

  app.get('/api/v1/invoices/:id/deliveries', {
    schema: { summary: 'List email deliveries for an invoice, newest first', params, response: { 200: arrayOf(deliveryResponse), ...errors } },
  }, async request => listInvoiceDeliveries(db, actorOf(request), parsedId(request)));
}
