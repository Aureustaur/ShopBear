import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import {
  poStatus, dispositionType, createVendorInput, updateVendorInput, createVendorProductInput, updateVendorProductInput,
  createPurchaseOrderInput, updatePurchaseOrderInput, receivePurchaseOrderInput, createReorderOrdersInput,
  listVendors, createVendor, updateVendor, listVendorProducts, createVendorProduct, updateVendorProduct,
  listPurchaseOrders, getPurchaseOrder, createPurchaseOrder, updatePurchaseOrder, orderPurchaseOrder, cancelPurchaseOrder,
  receivePurchaseOrder, reorderQueue, createReorderOrders, receivingLookup,
  supplierAdapterInput, supplierQuoteRefreshInput, supplierQuotesQuery,
  getSupplierAdapter, saveSupplierAdapter, refreshSupplierQuote, listSupplierQuotes,
} from './procurement.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableId = { type: ['string', 'null'], format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
const timestamp = { type: 'string', format: 'date-time' };
const nullableTimestamp = { type: ['string', 'null'], format: 'date-time' };
const numericString = { type: 'string', description: 'Decimal value returned as a string' };
const quantitySchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,3})?$' }, { type: 'number', exclusiveMinimum: 0 }], description: 'Positive decimal quantity, up to three decimal places' };
const costSchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,4})?$' }, { type: 'number', minimum: 0 }], description: 'Non-negative cost, up to four decimal places' };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 502: error, 503: error };
const result = (schema: object, status = 200): Record<number, object> => ({ ...errors, [status]: schema });
const arrayOf = (items: object) => ({ type: 'array', items });
const params = obj({ id }, ['id']);
const locationQuery = obj({ location_id: id }, ['location_id']);

const vendorResponse = obj({
  id, organization_id: id, name: str, contact_name: nullableString, email: nullableString, phone: nullableString, notes: nullableString,
  product_count: { type: 'integer' }, archived_at: nullableTimestamp, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'name', 'contact_name', 'email', 'phone', 'notes', 'archived_at', 'created_at', 'updated_at'], true);
const vendorProductResponse = obj({
  id, organization_id: id, vendor_id: id, product_id: id, vendor_sku: nullableString, unit_cost: numericString,
  lead_time_days: { type: 'integer' }, min_qty: { type: ['string', 'null'] }, max_qty: { type: ['string', 'null'] },
  is_preferred: { type: 'boolean' }, product_sku: str, product_name: str, product_type: str, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'vendor_id', 'product_id', 'unit_cost', 'lead_time_days', 'is_preferred', 'created_at', 'updated_at'], true);
const poLineResponse = obj({
  id, organization_id: id, location_id: id, purchase_order_id: id, product_id: id, description: str, vendor_sku: nullableString,
  quantity_ordered: numericString, quantity_received: numericString, quantity_damaged: numericString, quantity_quarantine: numericString,
  quantity_open: numericString, unit_cost: numericString, bin_id: nullableId, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'purchase_order_id', 'product_id', 'description', 'quantity_ordered', 'quantity_received', 'quantity_damaged', 'quantity_quarantine', 'quantity_open', 'unit_cost', 'bin_id', 'created_at', 'updated_at'], true);
const receiptLineResponse = obj({
  id, organization_id: id, location_id: id, goods_receipt_id: id, purchase_order_line_id: id, product_id: id,
  disposition: { type: 'string', enum: [...dispositionType.options] }, quantity: numericString, unit_cost: numericString,
  bin_id: nullableId, serial_number: nullableString, inventory_unit_id: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'goods_receipt_id', 'purchase_order_line_id', 'product_id', 'disposition', 'quantity', 'unit_cost', 'bin_id', 'serial_number', 'inventory_unit_id', 'created_at'], true);
const receiptResponse = obj({
  id, organization_id: id, location_id: id, purchase_order_id: id, number: str, notes: nullableString, received_by: nullableId, created_at: timestamp, lines: arrayOf(receiptLineResponse),
}, ['id', 'organization_id', 'location_id', 'purchase_order_id', 'number', 'notes', 'received_by', 'created_at', 'lines'], true);
const poFields = {
  id, organization_id: id, location_id: id, vendor_id: id, vendor_name: str, number: str,
  status: { type: 'string', enum: [...poStatus.options] }, notes: nullableString, subtotal: numericString, total: numericString,
  ordered_at: nullableTimestamp, expected_at: nullableTimestamp, received_at: nullableTimestamp, cancelled_at: nullableTimestamp,
  created_by: nullableId, updated_by: nullableId, created_at: timestamp, updated_at: timestamp, line_count: { type: 'integer' },
};
const poSummaryResponse = obj(poFields, ['id', 'organization_id', 'location_id', 'vendor_id', 'vendor_name', 'number', 'status', 'notes', 'subtotal', 'total', 'ordered_at', 'expected_at', 'received_at', 'cancelled_at', 'created_by', 'updated_by', 'created_at', 'updated_at', 'line_count'], true);
const poResponse = obj({ ...poFields, lines: arrayOf(poLineResponse), receipts: arrayOf(receiptResponse) }, ['id', 'organization_id', 'location_id', 'vendor_id', 'vendor_name', 'number', 'status', 'notes', 'subtotal', 'total', 'ordered_at', 'expected_at', 'received_at', 'cancelled_at', 'created_by', 'updated_by', 'created_at', 'updated_at', 'line_count', 'lines', 'receipts'], true);
const reorderResponse = obj({
  product_id: id, vendor_id: id, vendor_sku: nullableString, unit_cost: numericString, lead_time_days: { type: 'integer' },
  min_qty: numericString, max_qty: numericString, vendor_name: str, sku: str, product_name: str, product_type: str,
  on_hand: numericString, suggested_quantity: numericString,
}, ['product_id', 'vendor_id', 'unit_cost', 'lead_time_days', 'min_qty', 'max_qty', 'vendor_name', 'sku', 'product_name', 'product_type', 'on_hand', 'suggested_quantity'], true);
const lookupResponse = obj({
  purchase_order_id: id, po_number: str, status: str, vendor_id: id, vendor_name: str, po_line_id: id, product_id: id,
  description: str, vendor_sku: nullableString, unit_cost: numericString, bin_id: nullableId, quantity_open: numericString,
}, ['purchase_order_id', 'po_number', 'status', 'vendor_id', 'vendor_name', 'po_line_id', 'product_id', 'description', 'unit_cost', 'bin_id', 'quantity_open'], true);

const vendorBody = obj({
  location_id: id, name: { type: 'string', minLength: 1, maxLength: 200 }, contact_name: nullableString, email: nullableString, phone: nullableString, notes: nullableString,
}, ['location_id', 'name']);
const vendorPatch = obj({ name: { type: 'string', minLength: 1, maxLength: 200 }, contact_name: nullableString, email: nullableString, phone: nullableString, notes: nullableString });
const vendorProductBody = obj({
  location_id: id, product_id: id, vendor_sku: nullableString, unit_cost: costSchema, lead_time_days: { type: 'integer', minimum: 0, maximum: 3650 },
  min_qty: { anyOf: [quantitySchema, { type: 'null' }] }, max_qty: { anyOf: [quantitySchema, { type: 'null' }] }, is_preferred: { type: 'boolean' },
}, ['location_id', 'product_id', 'unit_cost']);
const vendorProductPatch = obj({
  vendor_sku: nullableString, unit_cost: costSchema, lead_time_days: { type: 'integer', minimum: 0, maximum: 3650 },
  min_qty: { anyOf: [quantitySchema, { type: 'null' }] }, max_qty: { anyOf: [quantitySchema, { type: 'null' }] }, is_preferred: { type: 'boolean' },
});
const poLineBody = obj({
  product_id: id, quantity: quantitySchema, unit_cost: costSchema, bin_id: nullableId, description: { type: 'string', minLength: 1, maxLength: 200 },
}, ['product_id', 'quantity']);
const poBody = obj({
  location_id: id, vendor_id: id, expected_at: { type: ['string', 'null'], format: 'date-time' }, notes: nullableString,
  lines: { type: 'array', items: poLineBody, minItems: 1, maxItems: 200 },
}, ['location_id', 'vendor_id', 'lines']);
const poPatch = obj({
  vendor_id: id, expected_at: { type: ['string', 'null'], format: 'date-time' }, notes: nullableString,
  lines: { type: 'array', items: poLineBody, minItems: 1, maxItems: 200 },
});
const receiveBody = obj({
  notes: nullableString,
  lines: {
    type: 'array', minItems: 1, maxItems: 200,
    items: obj({
      po_line_id: id, disposition: { type: 'string', enum: [...dispositionType.options] }, quantity: quantitySchema,
      bin_id: nullableId, serial_number: { type: 'string', minLength: 1, maxLength: 200 },
    }, ['po_line_id', 'disposition', 'quantity']),
  },
}, ['lines']);
const reorderBody = obj({
  location_id: id,
  items: { type: 'array', minItems: 1, maxItems: 200, items: obj({ product_id: id, vendor_id: id, quantity: quantitySchema }, ['product_id', 'vendor_id', 'quantity']) },
}, ['location_id', 'items']);
const lookupQuery = obj({ location_id: id, barcode: { type: 'string', minLength: 1, maxLength: 200 } }, ['location_id', 'barcode']);
const nullableAdapterResponse = { anyOf: [obj({
  id, organization_id: id, vendor_id: id, adapter_type: { type: 'string', enum: ['json_http'] }, endpoint_url: str,
  is_enabled: { type: 'boolean' }, note: nullableString, updated_by: nullableId, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'vendor_id', 'adapter_type', 'endpoint_url', 'is_enabled', 'note', 'updated_by', 'created_at', 'updated_at'], true), { type: 'null' }] };
const adapterResponse = nullableAdapterResponse.anyOf[0] as object;
const adapterEnvelopeResponse = obj({ location_id: id, vendor_id: id, adapter: nullableAdapterResponse, notes: arrayOf(str) }, ['location_id', 'vendor_id', 'adapter', 'notes'], true);
const adapterBody = obj({
  location_id: id, adapter_type: { type: 'string', enum: ['json_http'] },
  endpoint_url: { type: 'string', minLength: 1, maxLength: 2000, pattern: '^https?://' }, is_enabled: { type: 'boolean' }, note: nullableString,
}, ['location_id', 'endpoint_url']);
const quoteResponse = obj({
  id, organization_id: id, vendor_id: id, product_id: id, adapter_id: nullableId,
  unit_cost: numericString, available_quantity: { type: ['string', 'null'] }, currency: nullableString, source: str, fetched_at: timestamp, fetched_by: nullableId,
  product_sku: str, product_name: str,
}, ['id', 'organization_id', 'vendor_id', 'product_id', 'adapter_id', 'unit_cost', 'available_quantity', 'currency', 'source', 'fetched_at', 'fetched_by', 'product_sku', 'product_name'], true);
const refreshQuoteBody = obj({ location_id: id, product_id: id }, ['location_id', 'product_id']);
const quotesQuerySchema = obj({ location_id: id, vendor_id: id, product_id: id }, ['location_id']);
const adapterQuery = z.object({ location_id: uuid }).strict();

const parsedId = (request: FastifyRequest) => z.object({ id: uuid }).parse(request.params).id;
const poQuery = z.object({ location_id: uuid, status: poStatus.optional() }).strict();
const lookupInput = z.object({ location_id: uuid, barcode: z.string().trim().min(1).max(200) }).strict();

export async function registerProcurementRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  app.get('/api/v1/procurement/vendors', { schema: { summary: 'List active vendors', querystring: locationQuery, response: result(arrayOf(vendorResponse)) } }, async request => {
    const q = z.object({ location_id: uuid }).strict().parse(request.query);
    return listVendors(db, actorOf(request), q.location_id);
  });
  app.post('/api/v1/procurement/vendors', { schema: { summary: 'Create an organization-wide vendor (global session required)', body: vendorBody, response: result(vendorResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await createVendor(db, actorOf(request), createVendorInput.parse(request.body)));
  });
  app.put('/api/v1/procurement/vendors/:id', { schema: { summary: 'Update a vendor (global session required)', params, body: vendorPatch, response: result(vendorResponse) } }, async request =>
    updateVendor(db, actorOf(request), parsedId(request), updateVendorInput.parse(request.body)));
  app.delete('/api/v1/procurement/vendors/:id', { schema: { summary: 'Archive a vendor (global session required)', params, response: result(vendorResponse) } }, async request =>
    updateVendor(db, actorOf(request), parsedId(request), {}, true));

  app.get('/api/v1/procurement/vendors/:id/products', { schema: { summary: 'List products linked to a vendor', params, querystring: locationQuery, response: result(arrayOf(vendorProductResponse)) } }, async request => {
    const q = z.object({ location_id: uuid }).strict().parse(request.query);
    return listVendorProducts(db, actorOf(request), parsedId(request), q.location_id);
  });
  app.post('/api/v1/procurement/vendors/:id/products', { schema: { summary: 'Link a stocked product to a vendor (global session required)', params, body: vendorProductBody, response: result(vendorProductResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await createVendorProduct(db, actorOf(request), parsedId(request), createVendorProductInput.parse(request.body)));
  });
  app.put('/api/v1/procurement/vendor-products/:id', { schema: { summary: 'Update a vendor product (global session required)', params, body: vendorProductPatch, response: result(vendorProductResponse) } }, async request =>
    updateVendorProduct(db, actorOf(request), parsedId(request), updateVendorProductInput.parse(request.body)));
  app.delete('/api/v1/procurement/vendor-products/:id', { schema: { summary: 'Remove a vendor product link (global session required)', params, response: result(vendorProductResponse) } }, async request =>
    updateVendorProduct(db, actorOf(request), parsedId(request), {}, true));

  app.get('/api/v1/procurement/reorder', { schema: { summary: 'List products at or below their reorder minimum', querystring: locationQuery, response: result(arrayOf(reorderResponse)) } }, async request => {
    const q = z.object({ location_id: uuid }).strict().parse(request.query);
    return reorderQueue(db, actorOf(request), q.location_id);
  });
  app.post('/api/v1/procurement/reorder/purchase-orders', { schema: { summary: 'Create draft purchase orders grouped by vendor from reorder items', body: reorderBody, response: result(arrayOf(poResponse), 201) } }, async (request, reply) => {
    return reply.code(201).send(await createReorderOrders(db, actorOf(request), createReorderOrdersInput.parse(request.body)));
  });

  app.get('/api/v1/procurement/purchase-orders', { schema: { summary: 'List location purchase orders', querystring: obj({ location_id: id, status: { type: 'string', enum: [...poStatus.options] } }, ['location_id']), response: result(arrayOf(poSummaryResponse)) } }, async request => {
    const q = poQuery.parse(request.query);
    return listPurchaseOrders(db, actorOf(request), q.location_id, q.status);
  });
  app.post('/api/v1/procurement/purchase-orders', { schema: { summary: 'Create a draft purchase order', body: poBody, response: result(poResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await createPurchaseOrder(db, actorOf(request), createPurchaseOrderInput.parse(request.body)));
  });
  app.get('/api/v1/procurement/purchase-orders/:id', { schema: { summary: 'Get a purchase order with lines and receipts', params, response: result(poResponse) } }, async request =>
    getPurchaseOrder(db, actorOf(request), parsedId(request)));
  app.patch('/api/v1/procurement/purchase-orders/:id', { schema: { summary: 'Update a draft purchase order', params, body: poPatch, response: result(poResponse) } }, async request =>
    updatePurchaseOrder(db, actorOf(request), parsedId(request), updatePurchaseOrderInput.parse(request.body)));
  app.post('/api/v1/procurement/purchase-orders/:id/order', { schema: { summary: 'Send a draft purchase order to the vendor', params, response: result(poResponse) } }, async request =>
    orderPurchaseOrder(db, actorOf(request), parsedId(request)));
  app.post('/api/v1/procurement/purchase-orders/:id/cancel', { schema: { summary: 'Cancel an open purchase order and close its remainder', params, response: result(poResponse) } }, async request =>
    cancelPurchaseOrder(db, actorOf(request), parsedId(request)));
  app.post('/api/v1/procurement/purchase-orders/:id/receive', { schema: { summary: 'Receive stock against an ordered or partial purchase order', params, body: receiveBody, response: result(receiptResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await receivePurchaseOrder(db, actorOf(request), parsedId(request), receivePurchaseOrderInput.parse(request.body)));
  });
  app.get('/api/v1/procurement/receiving/lookup', { schema: { summary: 'Find open purchase order lines for a product barcode', querystring: lookupQuery, response: result(arrayOf(lookupResponse)) } }, async request => {
    const q = lookupInput.parse(request.query);
    return receivingLookup(db, actorOf(request), q.location_id, q.barcode);
  });

  // Supplier adapter settings and live quote snapshots.
  app.get('/api/v1/procurement/vendors/:id/supplier-adapter', { schema: { summary: 'Get the supplier price and stock adapter for a vendor', params, querystring: locationQuery, response: result(adapterEnvelopeResponse) } }, async request => {
    const q = adapterQuery.parse(request.query);
    return getSupplierAdapter(db, actorOf(request), parsedId(request), q.location_id);
  });
  app.put('/api/v1/procurement/vendors/:id/supplier-adapter', { schema: { summary: 'Set the supplier adapter for a vendor (global session required)', params, body: adapterBody, response: result(adapterResponse) } }, async request =>
    saveSupplierAdapter(db, actorOf(request), parsedId(request), supplierAdapterInput.parse(request.body)));
  app.post('/api/v1/procurement/vendors/:id/supplier-quotes/refresh', { schema: { summary: 'Fetch a live supplier price and stock quote and save a snapshot', params, body: refreshQuoteBody, response: result(quoteResponse, 201) } }, async (request, reply) =>
    reply.code(201).send(await refreshSupplierQuote(db, actorOf(request), parsedId(request), supplierQuoteRefreshInput.parse(request.body))));
  app.get('/api/v1/procurement/supplier-quotes', { schema: { summary: 'List saved supplier quote snapshots', querystring: quotesQuerySchema, response: result(arrayOf(quoteResponse)) } }, async request =>
    listSupplierQuotes(db, actorOf(request), supplierQuotesQuery.parse(request.query)));
}
