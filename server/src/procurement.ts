import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { receivePurchaseStock } from './inventory.js';
import { PlatformError, uuid } from './platform.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;

const short = z.string().trim().min(1).max(200);
const text = z.string().trim().max(4000);
const optionalText = text.nullable().optional();
const decimal = (scale: number) => z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => new RegExp(`^\\d{1,10}(?:\\.\\d{1,${scale}})?$`).test(value), `Use a decimal with at most ${scale} places`);
const money = decimal(4);
const quantity = decimal(3);
const positiveQuantity = decimal(3).refine(value => Number(value) > 0, 'Quantity must be positive');
const days = z.number().int().min(0).max(3650);
export const poStatus = z.enum(['draft', 'ordered', 'partial', 'received', 'cancelled']);
export const dispositionType = z.enum(['good', 'damaged', 'quarantine']);

export const createVendorInput = z.object({
  location_id: uuid, name: short, contact_name: optionalText, email: optionalText, phone: optionalText, notes: optionalText,
}).strict();
export const updateVendorInput = z.object({
  name: short.optional(), contact_name: optionalText, email: optionalText, phone: optionalText, notes: optionalText,
}).strict();
export const createVendorProductInput = z.object({
  location_id: uuid, product_id: uuid, vendor_sku: optionalText, unit_cost: money, lead_time_days: days.optional(),
  min_qty: quantity.nullable().optional(), max_qty: quantity.nullable().optional(), is_preferred: z.boolean().optional(),
}).strict();
export const updateVendorProductInput = z.object({
  vendor_sku: optionalText, unit_cost: money.optional(), lead_time_days: days.optional(),
  min_qty: quantity.nullable().optional(), max_qty: quantity.nullable().optional(), is_preferred: z.boolean().optional(),
}).strict();
const poLineInput = z.object({
  product_id: uuid, quantity: positiveQuantity, unit_cost: money.optional(), bin_id: uuid.nullable().optional(), description: short.optional(),
}).strict();
export const createPurchaseOrderInput = z.object({
  location_id: uuid, vendor_id: uuid, expected_at: z.iso.datetime({ offset: true }).nullable().optional(), notes: optionalText,
  lines: z.array(poLineInput).min(1).max(200),
}).strict();
export const updatePurchaseOrderInput = z.object({
  vendor_id: uuid.optional(), expected_at: z.iso.datetime({ offset: true }).nullable().optional(), notes: optionalText,
  lines: z.array(poLineInput).min(1).max(200).optional(),
}).strict();
const receiveLineInput = z.object({
  po_line_id: uuid, disposition: dispositionType, quantity: positiveQuantity,
  bin_id: uuid.nullable().optional(), serial_number: short.optional(),
}).strict();
export const receivePurchaseOrderInput = z.object({
  notes: optionalText, lines: z.array(receiveLineInput).min(1).max(200),
}).strict();
const reorderItemInput = z.object({ product_id: uuid, vendor_id: uuid, quantity: positiveQuantity }).strict();
export const createReorderOrdersInput = z.object({
  location_id: uuid, items: z.array(reorderItemInput).min(1).max(200),
}).strict();

type PoLineInput = z.infer<typeof poLineInput>;
type ReceiveLine = z.infer<typeof receiveLineInput>;

async function access(db: DB, p: Principal | null, permission: string, location: string | null): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  if (!location) throw new PlatformError('Choose an active location', 403);
  await requirePermission(db, p, permission, location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return p;
}
// Vendors and vendor products are shared by every location. Only a global session may change them.
async function catalogAccess(db: DB, p: Principal, location: string | null): Promise<string> {
  await access(db, p, 'procurement.write', location);
  await requirePermission(db, p, 'view_all_locations', null);
  return location as string;
}
async function audit(db: DB, p: Principal, action: string, entity: string, id: string, location: string, after: unknown): Promise<void> {
  await auditAuth(db, p, action, entity, id, location, after);
}
async function validVendor(db: DB, p: Principal, id: string, lock = false): Promise<{ id: string; archived_at: string | null }> {
  const row = (await sql<{ id: string; archived_at: string | null }>`SELECT id,archived_at FROM vendors
    WHERE organization_id=${p.orgId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Vendor not found', 404);
  return row;
}
async function stockedProduct(db: DB, p: Principal, id: string): Promise<{ id: string; sku: string; name: string; product_type: string; default_cost: string }> {
  const row = (await sql<{ id: string; sku: string; name: string; product_type: string; default_cost: string }>`
    SELECT id,sku,name,product_type,default_cost FROM products WHERE organization_id=${p.orgId} AND id=${id} AND archived_at IS NULL`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Product not found', 404);
  if (row.product_type !== 'part_bulk' && row.product_type !== 'part_serialized') throw new PlatformError('Product does not track stock');
  return row;
}
async function validBin(db: DB, p: Principal, location: string, id: string): Promise<void> {
  const found = (await sql`SELECT id FROM bins WHERE organization_id=${p.orgId} AND location_id=${location} AND id=${id} AND archived_at IS NULL`.execute(db)).rows[0];
  if (!found) throw new PlatformError('Bin not found', 404);
}

// Vendors
export async function listVendors(db: DB, p: Principal, location: string): Promise<Row[]> {
  await access(db, p, 'procurement.read', location);
  return (await sql<Row>`SELECT v.*,
    (SELECT count(*)::int FROM vendor_products vp WHERE vp.organization_id=v.organization_id AND vp.vendor_id=v.id) AS product_count
    FROM vendors v WHERE v.organization_id=${p.orgId} AND v.archived_at IS NULL ORDER BY v.name, v.id`.execute(db)).rows;
}
export async function createVendor(db: Kysely<unknown>, p: Principal, input: z.infer<typeof createVendorInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    await catalogAccess(trx, p, input.location_id);
    const duplicate = (await sql`SELECT id FROM vendors WHERE organization_id=${p.orgId} AND name=${input.name}`.execute(trx)).rows[0];
    if (duplicate) throw new PlatformError('Vendor already exists', 409);
    const row = (await sql<Row>`INSERT INTO vendors(organization_id,name,contact_name,email,phone,notes)
      VALUES (${p.orgId},${input.name},${input.contact_name ?? null},${input.email ?? null},${input.phone ?? null},${input.notes ?? null}) RETURNING *`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Vendor creation failed');
    await audit(trx, p, 'procurement.vendor.create', 'vendor', row.id, input.location_id, row);
    return row;
  });
}
export async function updateVendor(db: Kysely<unknown>, p: Principal, id: string, input: z.infer<typeof updateVendorInput>, archive = false): Promise<Row> {
  return db.transaction().execute(async trx => {
    const initial = await validVendor(trx, p, id);
    const location = await catalogAccess(trx, p, p.locationId);
    const before = (await sql<Row>`SELECT * FROM vendors WHERE organization_id=${p.orgId} AND id=${id} AND archived_at IS NULL FOR UPDATE`.execute(trx)).rows[0];
    if (!before) throw new PlatformError('Vendor not found', 404);
    if (input.name !== undefined) {
      const duplicate = (await sql`SELECT id FROM vendors WHERE organization_id=${p.orgId} AND name=${input.name} AND id<>${id}`.execute(trx)).rows[0];
      if (duplicate) throw new PlatformError('Vendor already exists', 409);
    }
    const changes = Object.entries(input).filter(([, value]) => value !== undefined).map(([key, value]) => sql`${sql.ref(key)}=${value}`);
    if (archive) changes.push(sql`archived_at=now()`);
    if (!changes.length) throw new PlatformError('No changes provided');
    const row = (await sql<Row>`UPDATE vendors SET ${sql.join([...changes, sql`updated_at=now()`])} WHERE organization_id=${p.orgId} AND id=${id} RETURNING *`.execute(trx)).rows[0];
    if (!row) throw new Error('Vendor update failed');
    await audit(trx, p, archive ? 'procurement.vendor.archive' : 'procurement.vendor.update', 'vendor', id, location, { before, after: row, ...(initial.archived_at ? { initial } : {}) });
    return row;
  });
}

// Vendor products
export async function listVendorProducts(db: DB, p: Principal, vendorId: string, location: string): Promise<Row[]> {
  await access(db, p, 'procurement.read', location);
  await validVendor(db, p, vendorId);
  return (await sql<Row>`SELECT vp.*, pr.sku AS product_sku, pr.name AS product_name, pr.product_type
    FROM vendor_products vp JOIN products pr ON pr.organization_id=vp.organization_id AND pr.id=vp.product_id
    WHERE vp.organization_id=${p.orgId} AND vp.vendor_id=${vendorId} ORDER BY pr.name, vp.id`.execute(db)).rows;
}
export async function createVendorProduct(db: Kysely<unknown>, p: Principal, vendorId: string, input: z.infer<typeof createVendorProductInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    await catalogAccess(trx, p, input.location_id);
    const vendor = await validVendor(trx, p, vendorId, true);
    if (vendor.archived_at) throw new PlatformError('Vendor is archived', 409);
    await stockedProduct(trx, p, input.product_id);
    const minQty = input.min_qty ?? null; const maxQty = input.max_qty ?? null;
    if (minQty !== null && maxQty !== null && Number(maxQty) < Number(minQty)) throw new PlatformError('Maximum quantity must be at least the minimum');
    const existing = (await sql`SELECT id FROM vendor_products WHERE organization_id=${p.orgId} AND vendor_id=${vendorId} AND product_id=${input.product_id}`.execute(trx)).rows[0];
    if (existing) throw new PlatformError('Product is already linked to this vendor', 409);
    if (input.is_preferred) await sql`UPDATE vendor_products SET is_preferred=false,updated_at=now() WHERE organization_id=${p.orgId} AND product_id=${input.product_id} AND is_preferred`.execute(trx);
    const row = (await sql<Row>`INSERT INTO vendor_products(organization_id,vendor_id,product_id,vendor_sku,unit_cost,lead_time_days,min_qty,max_qty,is_preferred)
      VALUES (${p.orgId},${vendorId},${input.product_id},${input.vendor_sku ?? null},${input.unit_cost}::numeric,${input.lead_time_days ?? 0},${minQty}::numeric,${maxQty}::numeric,${input.is_preferred ?? false}) RETURNING *`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Vendor product creation failed');
    await audit(trx, p, 'procurement.vendor_product.create', 'vendor_product', row.id, input.location_id, row);
    return row;
  });
}
export async function updateVendorProduct(db: Kysely<unknown>, p: Principal, id: string, input: z.infer<typeof updateVendorProductInput>, remove = false): Promise<Row> {
  return db.transaction().execute(async trx => {
    const initial = (await sql<Row>`SELECT * FROM vendor_products WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx)).rows[0];
    if (!initial) throw new PlatformError('Vendor product not found', 404);
    const location = await catalogAccess(trx, p, p.locationId);
    const before = (await sql<Row>`SELECT * FROM vendor_products WHERE organization_id=${p.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!before) throw new PlatformError('Vendor product not found', 404);
    if (remove) {
      await sql`DELETE FROM vendor_products WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
      await audit(trx, p, 'procurement.vendor_product.delete', 'vendor_product', id, location, before);
      return before;
    }
    const changes = Object.entries(input).filter(([, value]) => value !== undefined).map(([key, value]) => sql`${sql.ref(key)}=${value}`);
    if (!changes.length) throw new PlatformError('No changes provided');
    const minQty = input.min_qty !== undefined ? input.min_qty : before.min_qty as string | null;
    const maxQty = input.max_qty !== undefined ? input.max_qty : before.max_qty as string | null;
    if (minQty !== null && maxQty !== null && Number(maxQty) < Number(minQty)) throw new PlatformError('Maximum quantity must be at least the minimum');
    if (input.is_preferred) await sql`UPDATE vendor_products SET is_preferred=false,updated_at=now() WHERE organization_id=${p.orgId} AND product_id=${String(before.product_id)} AND id<>${id} AND is_preferred`.execute(trx);
    const row = (await sql<Row>`UPDATE vendor_products SET ${sql.join([...changes, sql`updated_at=now()`])} WHERE organization_id=${p.orgId} AND id=${id} RETURNING *`.execute(trx)).rows[0];
    if (!row) throw new Error('Vendor product update failed');
    await audit(trx, p, 'procurement.vendor_product.update', 'vendor_product', id, location, { before, after: row });
    return row;
  });
}

// Purchase orders
const poSelect = sql`
  SELECT po.id, po.organization_id, po.location_id, po.vendor_id, v.name AS vendor_name,
    'PO-' || lpad(po.number::text, 6, '0') AS number, po.status, po.notes,
    po.subtotal::text AS subtotal, po.total::text AS total, po.ordered_at, po.expected_at, po.received_at, po.cancelled_at,
    po.created_by, po.updated_by, po.created_at, po.updated_at,
    (SELECT count(*)::int FROM purchase_order_lines l WHERE l.purchase_order_id=po.id) AS line_count
  FROM purchase_orders po JOIN vendors v ON v.organization_id=po.organization_id AND v.id=po.vendor_id
`;
type PoRecord = { id: string; location_id: string; vendor_id: string; status: string };
async function locatePo(db: DB, p: Principal, id: string, lock = false): Promise<PoRecord> {
  const row = (await sql<PoRecord>`SELECT id,location_id,vendor_id,status FROM purchase_orders
    WHERE organization_id=${p.orgId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Purchase order not found', 404);
  return row;
}
async function loadPo(db: DB, p: Principal, id: string): Promise<Row> {
  const header = (await sql<Row>`${poSelect} WHERE po.organization_id=${p.orgId} AND po.id=${id}`.execute(db)).rows[0];
  if (!header) throw new PlatformError('Purchase order not found', 404);
  const lines = (await sql<Row>`SELECT id,organization_id,location_id,purchase_order_id,product_id,description,vendor_sku,
    quantity_ordered::text AS quantity_ordered, quantity_received::text AS quantity_received,
    quantity_damaged::text AS quantity_damaged, quantity_quarantine::text AS quantity_quarantine,
    (quantity_ordered-quantity_received-quantity_damaged-quantity_quarantine)::text AS quantity_open,
    unit_cost::text AS unit_cost, bin_id, created_at, updated_at
    FROM purchase_order_lines WHERE organization_id=${p.orgId} AND purchase_order_id=${id} ORDER BY created_at, id`.execute(db)).rows;
  const receipts = (await sql<Row>`SELECT id,organization_id,location_id,purchase_order_id,
    'GR-' || lpad(number::text, 6, '0') AS number, notes, received_by, created_at
    FROM goods_receipts WHERE organization_id=${p.orgId} AND purchase_order_id=${id} ORDER BY created_at, id`.execute(db)).rows;
  const receiptLines = (await sql<Row>`SELECT id,organization_id,location_id,goods_receipt_id,purchase_order_line_id,product_id,
    disposition, quantity::text AS quantity, unit_cost::text AS unit_cost, bin_id, serial_number, inventory_unit_id, created_at
    FROM goods_receipt_lines WHERE organization_id=${p.orgId} AND goods_receipt_id IN
      (SELECT id FROM goods_receipts WHERE organization_id=${p.orgId} AND purchase_order_id=${id}) ORDER BY created_at, id`.execute(db)).rows;
  return { ...header, lines, receipts: receipts.map(receipt => ({ ...receipt, lines: receiptLines.filter(line => line.goods_receipt_id === receipt.id) })) };
}
export async function listPurchaseOrders(db: DB, p: Principal, location: string, status: string | undefined): Promise<Row[]> {
  await access(db, p, 'procurement.read', location);
  const statusFilter = status ? sql`AND po.status=${status}` : sql``;
  return (await sql<Row>`${poSelect} WHERE po.organization_id=${p.orgId} AND po.location_id=${location} ${statusFilter}
    ORDER BY po.created_at DESC, po.id`.execute(db)).rows;
}
export async function getPurchaseOrder(db: DB, p: Principal, id: string): Promise<Row> {
  const po = await locatePo(db, p, id);
  await access(db, p, 'procurement.read', po.location_id);
  return loadPo(db, p, id);
}
async function insertPoLines(trx: Transaction<unknown>, p: Principal, poId: string, location: string, vendorId: string, lines: PoLineInput[]): Promise<void> {
  for (const line of lines) {
    const product = await stockedProduct(trx, p, line.product_id);
    if (line.bin_id) await validBin(trx, p, location, line.bin_id);
    const vendorProduct = (await sql<{ vendor_sku: string | null; unit_cost: string }>`SELECT vendor_sku,unit_cost::text AS unit_cost
      FROM vendor_products WHERE organization_id=${p.orgId} AND vendor_id=${vendorId} AND product_id=${line.product_id}`.execute(trx)).rows[0];
    const cost = line.unit_cost ?? vendorProduct?.unit_cost ?? product.default_cost;
    const description = line.description ?? product.name;
    await sql`INSERT INTO purchase_order_lines(organization_id,location_id,purchase_order_id,product_id,description,vendor_sku,quantity_ordered,unit_cost,bin_id)
      VALUES (${p.orgId},${location},${poId},${line.product_id},${description},${vendorProduct?.vendor_sku ?? null},${line.quantity}::numeric,${cost}::numeric,${line.bin_id ?? null})`.execute(trx);
  }
}
async function recalcPo(trx: Transaction<unknown>, p: Principal, poId: string, userId: string | null): Promise<void> {
  await sql`UPDATE purchase_orders SET subtotal=COALESCE((SELECT sum(round(quantity_ordered*unit_cost,2)) FROM purchase_order_lines WHERE purchase_order_id=${poId}),0),
    total=COALESCE((SELECT sum(round(quantity_ordered*unit_cost,2)) FROM purchase_order_lines WHERE purchase_order_id=${poId}),0),
    updated_by=${userId},updated_at=now() WHERE organization_id=${p.orgId} AND id=${poId}`.execute(trx);
}
const userIdOf = (p: Principal) => p.kind === 'session' ? p.userId : null;
export async function createPurchaseOrder(db: Kysely<unknown>, p: Principal, input: z.infer<typeof createPurchaseOrderInput>): Promise<Row> {
  const id = await db.transaction().execute(async trx => {
    await access(trx, p, 'procurement.write', input.location_id);
    const vendor = await validVendor(trx, p, input.vendor_id, true);
    if (vendor.archived_at) throw new PlatformError('Vendor is archived', 409);
    const row = (await sql<{ id: string }>`INSERT INTO purchase_orders(organization_id,location_id,vendor_id,notes,expected_at,created_by,updated_by)
      VALUES (${p.orgId},${input.location_id},${input.vendor_id},${input.notes ?? null},${input.expected_at ?? null},${userIdOf(p)},${userIdOf(p)}) RETURNING id`.execute(trx)).rows[0];
    if (!row) throw new Error('Purchase order creation failed');
    await insertPoLines(trx, p, row.id, input.location_id, input.vendor_id, input.lines);
    await recalcPo(trx, p, row.id, userIdOf(p));
    await audit(trx, p, 'procurement.purchase_order.create', 'purchase_order', row.id, input.location_id, await loadPo(trx, p, row.id));
    return row.id;
  });
  return getPurchaseOrder(db, p, id);
}
export async function updatePurchaseOrder(db: Kysely<unknown>, p: Principal, id: string, input: z.infer<typeof updatePurchaseOrderInput>): Promise<Row> {
  await db.transaction().execute(async trx => {
    const po = await locatePo(trx, p, id, true);
    await access(trx, p, 'procurement.write', po.location_id);
    if (po.status !== 'draft') throw new PlatformError('Only draft purchase orders can be edited', 409);
    const vendorId = input.vendor_id ?? po.vendor_id;
    if (input.vendor_id) {
      const vendor = await validVendor(trx, p, input.vendor_id, true);
      if (vendor.archived_at) throw new PlatformError('Vendor is archived', 409);
    }
    const changes: ReturnType<typeof sql>[] = [];
    if (input.vendor_id !== undefined) changes.push(sql`vendor_id=${input.vendor_id}`);
    if (input.notes !== undefined) changes.push(sql`notes=${input.notes}`);
    if (input.expected_at !== undefined) changes.push(sql`expected_at=${input.expected_at}`);
    if (!changes.length && input.lines === undefined) throw new PlatformError('No changes provided');
    if (input.lines !== undefined) {
      await sql`DELETE FROM purchase_order_lines WHERE organization_id=${p.orgId} AND purchase_order_id=${id}`.execute(trx);
      await insertPoLines(trx, p, id, po.location_id, vendorId, input.lines);
    }
    if (changes.length) await sql`UPDATE purchase_orders SET ${sql.join(changes)} WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
    await recalcPo(trx, p, id, userIdOf(p));
    await audit(trx, p, 'procurement.purchase_order.update', 'purchase_order', id, po.location_id, await loadPo(trx, p, id));
  });
  return getPurchaseOrder(db, p, id);
}
export async function orderPurchaseOrder(db: Kysely<unknown>, p: Principal, id: string): Promise<Row> {
  await db.transaction().execute(async trx => {
    const po = await locatePo(trx, p, id, true);
    await access(trx, p, 'procurement.write', po.location_id);
    if (po.status !== 'draft') throw new PlatformError('Only draft purchase orders can be ordered', 409);
    const lineCount = (await sql<{ count: number }>`SELECT count(*)::int AS count FROM purchase_order_lines WHERE organization_id=${p.orgId} AND purchase_order_id=${id}`.execute(trx)).rows[0]?.count ?? 0;
    if (!lineCount) throw new PlatformError('Add at least one line before ordering', 409);
    await sql`UPDATE purchase_orders SET status='ordered',ordered_at=now(),updated_by=${userIdOf(p)},updated_at=now() WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
    await audit(trx, p, 'procurement.purchase_order.order', 'purchase_order', id, po.location_id, await loadPo(trx, p, id));
  });
  return getPurchaseOrder(db, p, id);
}
export async function cancelPurchaseOrder(db: Kysely<unknown>, p: Principal, id: string): Promise<Row> {
  await db.transaction().execute(async trx => {
    const po = await locatePo(trx, p, id, true);
    await access(trx, p, 'procurement.write', po.location_id);
    if (!['draft', 'ordered', 'partial'].includes(po.status)) throw new PlatformError('Purchase order cannot be cancelled', 409);
    await sql`UPDATE purchase_orders SET status='cancelled',cancelled_at=now(),updated_by=${userIdOf(p)},updated_at=now() WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
    await audit(trx, p, 'procurement.purchase_order.cancel', 'purchase_order', id, po.location_id, await loadPo(trx, p, id));
  });
  return getPurchaseOrder(db, p, id);
}

type PoLine = { id: string; product_id: string; product_type: string; quantity_ordered: string; quantity_received: string; quantity_damaged: string; quantity_quarantine: string; unit_cost: string; bin_id: string | null };
async function receiveEntry(trx: Transaction<unknown>, p: Principal, po: PoRecord, receiptId: string, line: PoLine, entry: ReceiveLine): Promise<Row> {
  const binId = entry.bin_id !== undefined ? entry.bin_id : line.bin_id;
  if (entry.disposition === 'good' && !binId) throw new PlatformError('Choose a put-away bin', 400);
  if (line.product_type === 'part_serialized' && (!entry.serial_number || Number(entry.quantity) !== 1)) throw new PlatformError('Serialized receipts need one serial number per unit');
  if (line.product_type === 'part_bulk' && entry.serial_number) throw new PlatformError('Serial numbers require a serialized product');
  const column = entry.disposition === 'good' ? 'quantity_received' : entry.disposition === 'damaged' ? 'quantity_damaged' : 'quantity_quarantine';
  const updated = (await sql`UPDATE purchase_order_lines SET ${sql.ref(column)}=${sql.ref(column)}+${entry.quantity}::numeric,updated_at=now()
    WHERE organization_id=${p.orgId} AND id=${line.id} AND purchase_order_id=${po.id}
    AND quantity_received+quantity_damaged+quantity_quarantine+${entry.quantity}::numeric<=quantity_ordered RETURNING id`.execute(trx)).rows[0];
  if (!updated) throw new PlatformError('Receipt exceeds open quantity', 409);
  const stock = await receivePurchaseStock(trx, p, {
    locationId: po.location_id, productId: line.product_id, binId: binId ?? null, disposition: entry.disposition,
    quantity: entry.quantity, unitCost: line.unit_cost, serialNumber: entry.serial_number ?? null, receiptId,
  });
  const receiptLine = (await sql<Row>`INSERT INTO goods_receipt_lines(organization_id,location_id,goods_receipt_id,purchase_order_line_id,product_id,disposition,quantity,unit_cost,bin_id,serial_number,inventory_unit_id)
    VALUES (${p.orgId},${po.location_id},${receiptId},${line.id},${line.product_id},${entry.disposition},${entry.quantity}::numeric,${line.unit_cost}::numeric,${binId ?? null},${entry.serial_number ?? null},${stock.unit ? String(stock.unit.id) : null}) RETURNING *`.execute(trx)).rows[0];
  if (!receiptLine) throw new Error('Receipt line creation failed');
  return receiptLine;
}
export async function receivePurchaseOrder(db: Kysely<unknown>, p: Principal, id: string, input: z.infer<typeof receivePurchaseOrderInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const initial = await locatePo(trx, p, id);
    await access(trx, p, 'procurement.receive', initial.location_id);
    const po = (await sql<PoRecord>`SELECT id,location_id,vendor_id,status FROM purchase_orders WHERE organization_id=${p.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!po) throw new PlatformError('Purchase order not found', 404);
    if (po.status !== 'ordered' && po.status !== 'partial') throw new PlatformError('Only ordered or partial purchase orders can receive stock', 409);
    const lines = (await sql<PoLine>`SELECT l.id,l.product_id,pr.product_type,l.quantity_ordered::text AS quantity_ordered,
      l.quantity_received::text AS quantity_received,l.quantity_damaged::text AS quantity_damaged,l.quantity_quarantine::text AS quantity_quarantine,
      l.unit_cost::text AS unit_cost,l.bin_id
      FROM purchase_order_lines l JOIN products pr ON pr.organization_id=l.organization_id AND pr.id=l.product_id
      WHERE l.organization_id=${p.orgId} AND l.purchase_order_id=${id} FOR UPDATE OF l`.execute(trx)).rows;
    const lineMap = new Map(lines.map(line => [line.id, line]));
    const receipt = (await sql<Row>`INSERT INTO goods_receipts(organization_id,location_id,purchase_order_id,notes,received_by)
      VALUES (${p.orgId},${po.location_id},${id},${input.notes ?? null},${userIdOf(p)}) RETURNING *`.execute(trx)).rows[0];
    if (!receipt || typeof receipt.id !== 'string') throw new Error('Receipt creation failed');
    const receiptLines: Row[] = [];
    for (const entry of input.lines) {
      const line = lineMap.get(entry.po_line_id);
      if (!line) throw new PlatformError('Purchase order line not found', 400);
      receiptLines.push(await receiveEntry(trx, p, po, receipt.id, line, entry));
    }
    const open = (await sql<{ open: boolean }>`SELECT EXISTS(SELECT 1 FROM purchase_order_lines
      WHERE organization_id=${p.orgId} AND purchase_order_id=${id} AND quantity_received+quantity_damaged+quantity_quarantine<quantity_ordered) AS open`.execute(trx)).rows[0]?.open;
    await sql`UPDATE purchase_orders SET status=${open ? 'partial' : 'received'},received_at=CASE WHEN ${open} THEN NULL ELSE now() END,
      updated_by=${userIdOf(p)},updated_at=now() WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
    const header = (await sql<Row>`SELECT id,organization_id,location_id,purchase_order_id,'GR-' || lpad(number::text,6,'0') AS number,notes,received_by,created_at
      FROM goods_receipts WHERE organization_id=${p.orgId} AND id=${receipt.id}`.execute(trx)).rows[0];
    const result = { ...header, lines: receiptLines };
    await audit(trx, p, 'procurement.receipt.create', 'goods_receipt', receipt.id, po.location_id, result);
    return result;
  });
}

// Reorder queue
export async function reorderQueue(db: DB, p: Principal, location: string): Promise<Row[]> {
  await access(db, p, 'procurement.read', location);
  return (await sql<Row>`WITH stock AS (
      SELECT pr.id AS product_id,
        COALESCE((SELECT sum(quantity_on_hand) FROM stock_levels sl WHERE sl.organization_id=${p.orgId} AND sl.location_id=${location} AND sl.product_id=pr.id),0)
        + COALESCE((SELECT count(*) FROM inventory_units u WHERE u.organization_id=${p.orgId} AND u.location_id=${location} AND u.product_id=pr.id AND u.status IN ('in_stock','reserved')),0) AS on_hand
      FROM products pr WHERE pr.organization_id=${p.orgId} AND pr.archived_at IS NULL AND pr.product_type IN ('part_bulk','part_serialized')
    ), candidates AS (
      SELECT DISTINCT ON (vp.product_id) vp.product_id, vp.vendor_id, vp.vendor_sku, vp.unit_cost, vp.lead_time_days,
        vp.min_qty, vp.max_qty, v.name AS vendor_name, pr.sku, pr.name AS product_name, pr.product_type, s.on_hand
      FROM vendor_products vp
      JOIN vendors v ON v.organization_id=vp.organization_id AND v.id=vp.vendor_id AND v.archived_at IS NULL
      JOIN products pr ON pr.organization_id=vp.organization_id AND pr.id=vp.product_id AND pr.archived_at IS NULL
      JOIN stock s ON s.product_id=vp.product_id
      WHERE vp.organization_id=${p.orgId} AND vp.min_qty IS NOT NULL AND vp.max_qty IS NOT NULL
        AND s.on_hand<=vp.min_qty AND vp.max_qty>s.on_hand
      ORDER BY vp.product_id, vp.is_preferred DESC, vp.unit_cost ASC, vp.lead_time_days ASC, vp.vendor_id
    )
    SELECT product_id,vendor_id,vendor_sku,unit_cost::text AS unit_cost,lead_time_days,min_qty::text AS min_qty,max_qty::text AS max_qty,
      vendor_name,sku,product_name,product_type,round(on_hand,3)::text AS on_hand,round(max_qty-on_hand,3)::text AS suggested_quantity
    FROM candidates ORDER BY product_name, product_id`.execute(db)).rows;
}
export async function createReorderOrders(db: Kysely<unknown>, p: Principal, input: z.infer<typeof createReorderOrdersInput>): Promise<Row[]> {
  const ids = await db.transaction().execute(async trx => {
    await access(trx, p, 'procurement.write', input.location_id);
    const grouped = new Map<string, z.infer<typeof reorderItemInput>[]>();
    for (const item of input.items) grouped.set(item.vendor_id, [...(grouped.get(item.vendor_id) ?? []), item]);
    const created: string[] = [];
    for (const [vendorId, items] of grouped) {
      const vendor = await validVendor(trx, p, vendorId, true);
      if (vendor.archived_at) throw new PlatformError('Vendor is archived', 409);
      const po = (await sql<{ id: string }>`INSERT INTO purchase_orders(organization_id,location_id,vendor_id,notes,created_by,updated_by)
        VALUES (${p.orgId},${input.location_id},${vendorId},'Reorder queue',${userIdOf(p)},${userIdOf(p)}) RETURNING id`.execute(trx)).rows[0];
      if (!po) throw new Error('Purchase order creation failed');
      for (const item of items) {
        const product = await stockedProduct(trx, p, item.product_id);
        const vendorProduct = (await sql<{ vendor_sku: string | null; unit_cost: string }>`SELECT vendor_sku,unit_cost::text AS unit_cost
          FROM vendor_products WHERE organization_id=${p.orgId} AND vendor_id=${vendorId} AND product_id=${item.product_id}`.execute(trx)).rows[0];
        if (!vendorProduct) throw new PlatformError('Product is not linked to this vendor', 400);
        await sql`INSERT INTO purchase_order_lines(organization_id,location_id,purchase_order_id,product_id,description,vendor_sku,quantity_ordered,unit_cost)
          VALUES (${p.orgId},${input.location_id},${po.id},${item.product_id},${product.name},${vendorProduct.vendor_sku},${item.quantity}::numeric,${vendorProduct.unit_cost}::numeric)`.execute(trx);
      }
      await recalcPo(trx, p, po.id, userIdOf(p));
      await audit(trx, p, 'procurement.purchase_order.create', 'purchase_order', po.id, input.location_id, await loadPo(trx, p, po.id));
      created.push(po.id);
    }
    return created;
  });
  return Promise.all(ids.map(id => getPurchaseOrder(db, p, id)));
}

// Barcode receiving lookup
export async function receivingLookup(db: DB, p: Principal, location: string, barcode: string): Promise<Row[]> {
  await access(db, p, 'procurement.read', location);
  const product = (await sql<{ id: string }>`SELECT pr.id FROM product_barcodes b
    JOIN products pr ON pr.organization_id=b.organization_id AND pr.id=b.product_id AND pr.archived_at IS NULL
    WHERE b.organization_id=${p.orgId} AND b.barcode=${barcode}`.execute(db)).rows[0];
  if (!product) throw new PlatformError('Barcode not found', 404);
  return (await sql<Row>`SELECT po.id AS purchase_order_id, 'PO-' || lpad(po.number::text,6,'0') AS po_number, po.status, po.vendor_id, v.name AS vendor_name,
    l.id AS po_line_id, l.product_id, l.description, l.vendor_sku, l.unit_cost::text AS unit_cost, l.bin_id,
    (l.quantity_ordered-l.quantity_received-l.quantity_damaged-l.quantity_quarantine)::text AS quantity_open
    FROM purchase_order_lines l
    JOIN purchase_orders po ON po.organization_id=l.organization_id AND po.id=l.purchase_order_id
    JOIN vendors v ON v.organization_id=po.organization_id AND v.id=po.vendor_id
    WHERE l.organization_id=${p.orgId} AND l.location_id=${location} AND l.product_id=${product.id}
      AND po.status IN ('ordered','partial') AND l.quantity_received+l.quantity_damaged+l.quantity_quarantine<l.quantity_ordered
    ORDER BY po.expected_at NULLS LAST, po.created_at, l.id`.execute(db)).rows;
}

// Supplier price and stock adapters
export const supplierAdapterInput = z.object({
  location_id: uuid,
  adapter_type: z.literal('json_http').optional(),
  endpoint_url: z.string().trim().min(1).max(2000).refine(value => {
    try { const url = new URL(value); return url.protocol === 'http:' || url.protocol === 'https:'; }
    catch { return false; }
  }, 'Use an http or https URL'),
  is_enabled: z.boolean().optional(), note: optionalText,
}).strict();
export const supplierQuoteRefreshInput = z.object({ location_id: uuid, product_id: uuid }).strict();
export const supplierQuotesQuery = z.object({ location_id: uuid, vendor_id: uuid.optional(), product_id: uuid.optional() }).strict();

const SUPPLIER_ADAPTER_NOTES = [
  'The adapter calls the vendor endpoint over HTTP with a short timeout and does not block shop operations.',
  'The JSON contract is a POST request with sku, vendor_sku, product_sku, product_id, and vendor_id. The response must be JSON with unit_cost, optional available_quantity, and optional 3-letter currency.',
  'The generic HTTP JSON adapter is built. Supplier-specific auth for DigiKey, Mouser, or LCSC is not built unless the supplier matches this contract.',
];
const supplierQuoteSchema = z.object({
  unit_cost: decimal(4),
  available_quantity: z.union([decimal(3), z.null()]).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable().optional(),
}).strict();

function supplierTimeoutMs(): number {
  const raw = process.env.SUPPLIER_ADAPTER_TIMEOUT_MS;
  const value = raw ? Number(raw) : NaN;
  return Number.isInteger(value) && value >= 100 && value <= 30000 ? value : 5000;
}

export async function getSupplierAdapter(db: DB, p: Principal, vendorId: string, location: string): Promise<Row> {
  await access(db, p, 'procurement.read', location);
  await validVendor(db, p, vendorId);
  const adapter = (await sql<Row>`SELECT id, organization_id, vendor_id, adapter_type, endpoint_url, is_enabled, note,
    updated_by, created_at, updated_at FROM supplier_adapters
    WHERE organization_id=${p.orgId} AND vendor_id=${vendorId}`.execute(db)).rows[0] ?? null;
  return { location_id: location, vendor_id: vendorId, adapter, notes: SUPPLIER_ADAPTER_NOTES };
}

export async function saveSupplierAdapter(db: Kysely<unknown>, p: Principal, vendorId: string, input: z.infer<typeof supplierAdapterInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const location = await catalogAccess(trx, p, input.location_id);
    const vendor = await validVendor(trx, p, vendorId, true);
    if (vendor.archived_at) throw new PlatformError('Vendor is archived', 409);
    const row = (await sql<Row>`INSERT INTO supplier_adapters(organization_id, vendor_id, adapter_type, endpoint_url, is_enabled, note, updated_by)
      VALUES (${p.orgId}, ${vendorId}, ${input.adapter_type ?? 'json_http'}, ${input.endpoint_url}, ${input.is_enabled ?? true},
        ${input.note || null}, ${userIdOf(p)})
      ON CONFLICT(organization_id, vendor_id) DO UPDATE SET adapter_type=EXCLUDED.adapter_type, endpoint_url=EXCLUDED.endpoint_url,
        is_enabled=EXCLUDED.is_enabled, note=EXCLUDED.note, updated_by=EXCLUDED.updated_by, updated_at=now()
      RETURNING id, organization_id, vendor_id, adapter_type, endpoint_url, is_enabled, note, updated_by, created_at, updated_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Supplier adapter save failed');
    await audit(trx, p, 'procurement.supplier_adapter.update', 'supplier_adapter', row.id, location, row);
    return row;
  });
}

export async function refreshSupplierQuote(db: Kysely<unknown>, p: Principal, vendorId: string, input: z.infer<typeof supplierQuoteRefreshInput>): Promise<Row> {
  const link = await db.transaction().execute(async trx => {
    const location = await catalogAccess(trx, p, input.location_id);
    const vendor = await validVendor(trx, p, vendorId);
    if (vendor.archived_at) throw new PlatformError('Vendor is archived', 409);
    const adapter = (await sql<{ id: string; endpoint_url: string; is_enabled: boolean }>`SELECT id, endpoint_url, is_enabled
      FROM supplier_adapters WHERE organization_id=${p.orgId} AND vendor_id=${vendorId}`.execute(trx)).rows[0];
    if (!adapter || !adapter.is_enabled) throw new PlatformError('Supplier adapter is not configured or is disabled', 409);
    const product = (await sql<{ sku: string; name: string; vendor_sku: string | null; archived_at: string | null }>`SELECT pr.sku, pr.name, vp.vendor_sku, pr.archived_at
      FROM vendor_products vp JOIN products pr ON pr.organization_id=vp.organization_id AND pr.id=vp.product_id
      WHERE vp.organization_id=${p.orgId} AND vp.vendor_id=${vendorId} AND vp.product_id=${input.product_id}`.execute(trx)).rows[0];
    if (!product) throw new PlatformError('Vendor product not found', 404);
    if (product.archived_at) throw new PlatformError('Product is archived', 409);
    return { location, adapter, product };
  });

  const timeout = AbortSignal.timeout(supplierTimeoutMs());
  let response: Response;
  try {
    response = await fetch(link.adapter.endpoint_url, {
      method: 'POST', redirect: 'error', signal: timeout,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        sku: link.product.vendor_sku ?? link.product.sku, vendor_sku: link.product.vendor_sku,
        product_sku: link.product.sku, product_id: input.product_id, vendor_id: vendorId,
      }),
    });
  } catch (error) {
    const timeoutHit = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new PlatformError(timeoutHit ? 'Supplier request timed out' : 'Supplier request failed', 502);
  }
  if (!response.ok) throw new PlatformError(`Supplier returned status ${response.status}`, 502);
  let text: string;
  try { text = await response.text(); } catch { throw new PlatformError('Supplier response could not be read', 502); }
  if (text.length > 100000) throw new PlatformError('Supplier response is too large', 502);
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new PlatformError('Supplier response is not valid JSON', 502); }
  const parsed = supplierQuoteSchema.safeParse(data);
  if (!parsed.success) throw new PlatformError('Supplier response does not match the JSON contract', 502);

  return db.transaction().execute(async trx => {
    const row = (await sql<Row>`INSERT INTO supplier_quotes(organization_id, vendor_id, product_id, adapter_id, unit_cost,
        available_quantity, currency, source, fetched_by)
      VALUES (${p.orgId}, ${vendorId}, ${input.product_id}, ${link.adapter.id}, ${parsed.data.unit_cost}::numeric,
        ${parsed.data.available_quantity ?? null}::numeric, ${parsed.data.currency ?? null}, ${link.adapter.endpoint_url}, ${userIdOf(p)})
      RETURNING id, organization_id, vendor_id, product_id, adapter_id, unit_cost::text AS unit_cost,
        available_quantity::text AS available_quantity, currency, source, fetched_at, fetched_by`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Supplier quote save failed');
    const quote = { ...row, product_sku: link.product.sku, product_name: link.product.name };
    await audit(trx, p, 'procurement.supplier_quote.fetch', 'supplier_quote', row.id, link.location, quote);
    return quote;
  });
}

export async function listSupplierQuotes(db: DB, p: Principal, query: z.infer<typeof supplierQuotesQuery>): Promise<Row[]> {
  await access(db, p, 'procurement.read', query.location_id);
  const vendorFilter = query.vendor_id ? sql`AND q.vendor_id=${query.vendor_id}` : sql``;
  const productFilter = query.product_id ? sql`AND q.product_id=${query.product_id}` : sql``;
  return (await sql<Row>`SELECT q.id, q.organization_id, q.vendor_id, q.product_id, q.adapter_id, q.unit_cost::text AS unit_cost,
      q.available_quantity::text AS available_quantity, q.currency, q.source, q.fetched_at, q.fetched_by,
      pr.sku AS product_sku, pr.name AS product_name
    FROM supplier_quotes q JOIN products pr ON pr.organization_id=q.organization_id AND pr.id=q.product_id
    WHERE q.organization_id=${p.orgId} ${vendorFilter} ${productFilter}
    ORDER BY q.fetched_at DESC, q.id DESC LIMIT 200`.execute(db)).rows;
}
