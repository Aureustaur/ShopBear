import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import {
  createRegisterInput, openSessionInput, closeSessionInput, createSaleInput, salePreviewInput, createRefundInput, refundPreviewInput, drawerKickInput,
  listRegisters, createRegister, listSessions, openRegisterSession, closeRegisterSession, listSales, createSale, previewSale, createRefund, previewRefund, zReport,
  listStoreCredits, drawerKick, saleReceipt, getPrinterSettings, setPrinterSettings, testPrinter, printReceipt, printerSettingsInput, discoverPrinters,
  listRefunds, refundReceipt, printRefundReceipt,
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
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 502: error, 503: error };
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
  print_status: { type: 'string', enum: ['not_configured', 'sent', 'failed'], description: 'Result of printing the receipt automatically when the location printer is enabled (create only)' },
  print_error: nullableString,
}, ['id', 'organization_id', 'location_id', 'session_id', 'number', 'subtotal', 'tax_amount', 'total', 'change_due', 'created_by', 'created_at', 'lines', 'tax_lines'], true);
const refundResponse = obj({
  id, organization_id: id, location_id: id, session_id: id, sale_id: id, total: numericString, tax_amount: numericString,
  store_credit_code: nullableString, created_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'session_id', 'sale_id', 'total', 'tax_amount', 'store_credit_code', 'created_by', 'created_at'], true);
const storeCreditResponse = obj({
  id, organization_id: id, location_id: id, code: str, original_amount: numericString, balance: numericString, is_active: { type: 'boolean' },
  created_by: nullableId, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'code', 'original_amount', 'balance', 'is_active', 'created_by', 'created_at', 'updated_at'], true);
const drawerKickResponse = obj({
  id, organization_id: id, location_id: id, session_id: id, reason: nullableString, created_by: nullableId, created_at: timestamp,
  escpos_command: { type: 'string', description: 'Base64 ESC/POS drawer pulse bytes' },
  print_status: { type: 'string', enum: ['not_configured', 'sent', 'failed'], description: 'Result of sending the pulse to the configured receipt printer' },
  print_error: nullableString,
}, ['id', 'organization_id', 'location_id', 'session_id', 'reason', 'created_by', 'created_at', 'escpos_command', 'print_status', 'print_error'], true);
const printerSettingsResponse = obj({
  location_id: id, host: nullableString, port: { type: 'integer' }, is_enabled: { type: 'boolean' },
  connection_type: { type: 'string', enum: ['network', 'usb', 'serial'] }, device_path: nullableString,
  code_page: { type: 'string', enum: ['PC437', 'PC850', 'PC858', 'CP1252'] }, configured: { type: 'boolean' }, updated_at: nullableTimestamp,
}, ['location_id', 'host', 'port', 'is_enabled', 'connection_type', 'device_path', 'code_page', 'configured', 'updated_at'], true);
const printerDiscoveryResponse = obj({
  devices: arrayOf(obj({ path: str, connection_type: { type: 'string', enum: ['usb', 'serial'] }, label: str }, ['path', 'connection_type', 'label'], true)),
}, ['devices'], true);
const printerTestResponse = obj({ sent: { type: 'boolean' } }, ['sent'], true);
const printReceiptResponse = obj({ printed: { type: 'boolean' }, sale_id: id, number: str }, ['printed', 'sale_id', 'number'], true);
const refundPrintResponse = obj({ printed: { type: 'boolean' }, refund_id: id, sale_id: id, number: str }, ['printed', 'refund_id', 'sale_id', 'number'], true);
const refundLineItemResponse = obj({
  id, sale_line_id: id, description: str, sku: str, quantity: numericString, amount: numericString, tax_amount: numericString,
  disposition: { type: 'string', enum: ['restock', 'defective'] },
}, ['id', 'sale_line_id', 'description', 'sku', 'quantity', 'amount', 'tax_amount', 'disposition'], true);
const refundListResponse = obj({
  id, organization_id: id, location_id: id, session_id: id, sale_id: id, sale_number: str, total: numericString, tax_amount: numericString,
  tender_type: nullableString, store_credit_code: nullableString, created_by: nullableId, created_at: timestamp, lines: arrayOf(refundLineItemResponse),
}, ['id', 'organization_id', 'location_id', 'session_id', 'sale_id', 'sale_number', 'total', 'tax_amount', 'tender_type', 'store_credit_code', 'created_by', 'created_at', 'lines'], true);
const printerBody = obj({ location_id: id, host: { type: ['string', 'null'], maxLength: 255 }, port: { type: 'integer', minimum: 1, maximum: 65535 }, is_enabled: { type: 'boolean' },
  connection_type: { type: 'string', enum: ['network', 'usb', 'serial'] }, device_path: { type: ['string', 'null'], maxLength: 255 },
  code_page: { type: 'string', enum: ['PC437', 'PC850', 'PC858', 'CP1252'] } },
  ['location_id', 'host', 'port', 'is_enabled']);
const receiptPaymentResponse = obj({
  tender_type: { type: 'string', enum: ['cash', 'card', 'store_credit'] }, amount: numericString, card_reference: nullableString, store_credit_code: nullableString,
}, ['tender_type', 'amount', 'card_reference', 'store_credit_code'], true);
const receiptLineResponse = obj({ description: str, sku: str, quantity: numericString, unit_price: numericString, line_total: numericString, tax_amount: numericString },
  ['description', 'sku', 'quantity', 'unit_price', 'line_total', 'tax_amount'], true);
const receiptTaxLineResponse = obj({ jurisdiction_level: { type: 'string', enum: ['state', 'county', 'city'] }, jurisdiction_name: str, rate: numericString,
  taxable_amount: numericString, tax_amount: numericString }, ['jurisdiction_level', 'jurisdiction_name', 'rate', 'taxable_amount', 'tax_amount'], true);
const receiptResponse = obj({
  sale_id: id, number: str, created_at: timestamp,
  location: obj({ name: str, address_line1: nullableString, address_line2: nullableString, city: nullableString, region: nullableString, postal_code: nullableString, phone: nullableString },
    ['name', 'address_line1', 'address_line2', 'city', 'region', 'postal_code', 'phone'], true),
  register: obj({ code: str, name: str }, ['code', 'name'], true), cashier_name: nullableString,
  lines: arrayOf(receiptLineResponse), tax_lines: arrayOf(receiptTaxLineResponse),
  subtotal: numericString, tax_amount: numericString, total: numericString, change_due: numericString,
  payments: arrayOf(receiptPaymentResponse),
  branding: obj({ brand_name: nullableString, receipt_header: nullableString, receipt_footer: nullableString }, ['brand_name', 'receipt_header', 'receipt_footer'], true),
  text: { type: 'string', description: 'Plain-text 40-column receipt' },
}, ['sale_id', 'number', 'created_at', 'location', 'register', 'cashier_name', 'lines', 'tax_lines', 'subtotal', 'tax_amount', 'total', 'change_due', 'payments', 'branding', 'text'], true);
const refundReceiptResponse = obj({
  refund_id: id, sale_id: id, sale_number: str, created_at: timestamp,
  location: obj({ name: str, address_line1: nullableString, address_line2: nullableString, city: nullableString, region: nullableString, postal_code: nullableString, phone: nullableString },
    ['name', 'address_line1', 'address_line2', 'city', 'region', 'postal_code', 'phone'], true),
  register: obj({ code: str, name: str }, ['code', 'name'], true), cashier_name: nullableString,
  lines: arrayOf(refundLineItemResponse), tax_lines: arrayOf(receiptTaxLineResponse),
  subtotal: numericString, tax_amount: numericString, total: numericString, payments: arrayOf(receiptPaymentResponse),
  branding: obj({ brand_name: nullableString, receipt_header: nullableString, receipt_footer: nullableString }, ['brand_name', 'receipt_header', 'receipt_footer'], true),
  text: { type: 'string', description: 'Plain-text 40-column refund receipt' },
}, ['refund_id', 'sale_id', 'sale_number', 'created_at', 'location', 'register', 'cashier_name', 'lines', 'tax_lines', 'subtotal', 'tax_amount', 'total', 'payments', 'branding', 'text'], true);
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
  tenders: obj({ cash_sales: numericString, card_sales: numericString, cash_refunds: numericString, card_refunds: numericString,
    store_credit_sales: numericString, store_credit_refunds: numericString },
    ['cash_sales', 'card_sales', 'cash_refunds', 'card_refunds', 'store_credit_sales', 'store_credit_refunds']),
  drawer_kicks: { type: 'integer' },
  expected_cash: nullableString, counted_cash: nullableString, variance: nullableString,
}, ['session', 'sales_count', 'gross_sales', 'tax_amount', 'refunds', 'net_sales', 'tenders', 'drawer_kicks', 'expected_cash', 'counted_cash', 'variance'], true);

const tenderBody = obj({ type: { type: 'string', enum: ['cash', 'card', 'store_credit'] }, amount: moneySchema,
  card_reference: { type: ['string', 'null'], maxLength: 4000 }, store_credit_code: { type: 'string', maxLength: 200 } }, ['type', 'amount']);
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
  app.post('/api/v1/pos/sessions/:id/drawer-kick', { schema: { summary: 'Log a no-sale cash drawer kick on an open session and send the ESC/POS pulse to the configured printer', params, body: obj({ reason: { type: ['string', 'null'], maxLength: 4000 } }), response: result(drawerKickResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await drawerKick(db, actorOf(request), parsedId(request), drawerKickInput.parse(request.body ?? {})));
  });
  app.get('/api/v1/pos/sessions/:id/z-report', { schema: { summary: 'Z-report totals for one session', params, response: result(zResponse) } }, async request => {
    return zReport(db, actorOf(request), parsedId(request));
  });

  app.get('/api/v1/pos/store-credits', { schema: { summary: 'List recent store credits at a location with balances', querystring: locationQuery, response: result(arrayOf(storeCreditResponse)) } }, async request => {
    return listStoreCredits(db, actorOf(request), locationInput.parse(request.query).location_id);
  });
  app.get('/api/v1/pos/sales', { schema: { summary: 'List recent walk-in sales', querystring: obj({ location_id: id, session_id: id }, ['location_id']), response: result(arrayOf(saleResponse)) } }, async request => {
    const q = salesQuery.parse(request.query);
    return listSales(db, actorOf(request), q.location_id, q.session_id);
  });
  app.post('/api/v1/pos/sales/preview', { schema: { summary: 'Price a walk-in sale draft with per-line tax and totals, without writing', body: salePreviewBody, response: result(salePreviewResponse) } }, async request => {
    return previewSale(db, actorOf(request), salePreviewInput.parse(request.body));
  });
      app.post('/api/v1/pos/sales', { schema: { summary: 'Finalize a walk-in sale with tax, stock removal, and tenders; prints the receipt automatically when the location printer is enabled', body: saleBody, response: result(saleResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await createSale(db, actorOf(request), createSaleInput.parse(request.body)));
  });
  app.post('/api/v1/pos/sales/:id/refunds/preview', { schema: { summary: 'Preview a refund tax amount and total without writing', params, body: refundPreviewBody, response: result(refundPreviewResponse) } }, async request => {
    return previewRefund(db, actorOf(request), parsedId(request), refundPreviewInput.parse(request.body));
  });
  app.post('/api/v1/pos/sales/:id/refunds', { schema: { summary: 'Refund part of a sale with tax and restock or defective disposition', params, body: refundBody, response: result(refundResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await createRefund(db, actorOf(request), parsedId(request), createRefundInput.parse(request.body)));
  });
  app.get('/api/v1/pos/sales/:id/receipt', { schema: { summary: 'Printable receipt for one sale built from stored rows and branding', params, response: result(receiptResponse) } }, async request => {
    return saleReceipt(db, actorOf(request), parsedId(request));
  });
  app.get('/api/v1/pos/refunds', { schema: { summary: 'List recent refunds at a location with stored line details', querystring: locationQuery, response: result(arrayOf(refundListResponse)) } }, async request => {
    return listRefunds(db, actorOf(request), locationInput.parse(request.query).location_id);
  });
  app.get('/api/v1/pos/refunds/:id/receipt', { schema: { summary: 'Printable refund receipt built from stored refund rows and branding', params, response: result(refundReceiptResponse) } }, async request => {
    return refundReceipt(db, actorOf(request), parsedId(request));
  });
  app.post('/api/v1/pos/refunds/:id/print', { schema: { summary: 'Send the receipt for one refund to the configured receipt printer', params, response: result(refundPrintResponse) } }, async request => {
    return printRefundReceipt(db, actorOf(request), parsedId(request));
  });
  app.get('/api/v1/pos/printer', { schema: { summary: 'Get receipt printer settings for a location', querystring: locationQuery, response: result(printerSettingsResponse) } }, async request => {
    return getPrinterSettings(db, actorOf(request), locationInput.parse(request.query).location_id);
  });
  app.put('/api/v1/pos/printer', { schema: { summary: 'Save receipt printer connection, target, code page, and enabled flag for a location (pos.registers.manage)', body: printerBody, response: result(printerSettingsResponse) } }, async request => {
    return setPrinterSettings(db, actorOf(request), printerSettingsInput.parse(request.body));
  });
  app.get('/api/v1/pos/printers/discover', { schema: { summary: 'List local USB and serial printer devices found by the server (pos.registers.manage)', querystring: locationQuery, response: result(printerDiscoveryResponse) } }, async request => {
    return discoverPrinters(db, actorOf(request), locationInput.parse(request.query).location_id);
  });
  app.post('/api/v1/pos/printer/test', { schema: { summary: 'Send a short test print to the configured receipt printer (pos.registers.manage)', body: obj({ location_id: id }, ['location_id']), response: result(printerTestResponse) } }, async request => {
    return testPrinter(db, actorOf(request), z.object({ location_id: uuid }).strict().parse(request.body).location_id);
  });
  app.post('/api/v1/pos/sales/:id/print', { schema: { summary: 'Send the receipt for one sale to the configured receipt printer', params, response: result(printReceiptResponse) } }, async request => {
    return printReceipt(db, actorOf(request), parsedId(request));
  });
}
