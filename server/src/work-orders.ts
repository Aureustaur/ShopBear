import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { reserveStock } from './inventory.js';
import { PlatformError, uuid } from './platform.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;

// One typed stage list for the service, the API, and the UI.
export const STAGES = [
  { code: 'estimate', label: 'Estimate' },
  { code: 'intake', label: 'Intake' },
  { code: 'diagnosis', label: 'Diagnosis' },
  { code: 'waiting_on_parts', label: 'Waiting on Parts' },
  { code: 'in_progress', label: 'In Progress' },
  { code: 'quality_check', label: 'Quality Check' },
  { code: 'ready', label: 'Ready' },
  { code: 'invoiced_closed', label: 'Invoiced/Closed' },
] as const;
export type Stage = (typeof STAGES)[number]['code'];
const stageValues = STAGES.map(stage => stage.code) as [Stage, ...Stage[]];
export const stageCode = z.enum(stageValues);
const stageColumn: Record<Stage, string> = {
  estimate: 'estimate_at', intake: 'intake_at', diagnosis: 'diagnosis_at', waiting_on_parts: 'waiting_on_parts_at',
  in_progress: 'in_progress_at', quality_check: 'quality_check_at', ready: 'ready_at', invoiced_closed: 'invoiced_closed_at',
};
// Backward loops: a work order may return to Diagnosis or Waiting on Parts until it is closed.
const backwardLoops: Partial<Record<Stage, Stage[]>> = {
  waiting_on_parts: ['diagnosis'],
  in_progress: ['waiting_on_parts', 'diagnosis'],
  quality_check: ['waiting_on_parts', 'diagnosis'],
  ready: ['waiting_on_parts', 'diagnosis'],
};

const short = z.string().trim().min(1).max(200);
const text = z.string().trim().max(4000);
const decimal = (scale: number) => z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => new RegExp(`^\\d{1,10}(?:\\.\\d{1,${scale}})?$`).test(value), `Use a decimal with at most ${scale} places`);
const positiveQuantity = decimal(3).refine(value => Number(value) > 0, 'Quantity must be positive');
const unitPrice = decimal(2);

export const createWorkOrderInput = z.object({ location_id: uuid, customer_id: uuid, equipment_id: uuid.nullable().optional() }).strict();
export const workOrderStageInput = z.object({ stage: stageCode }).strict();
export const workOrderNoteInput = z.object({ body: z.string().trim().min(1).max(4000) }).strict();
export const workOrderLineInput = z.object({
  product_id: uuid.optional(), description: short.optional(), quantity: positiveQuantity.optional(), unit_price: unitPrice.optional(),
  bin_id: uuid.nullable().optional(), inventory_unit_id: uuid.nullable().optional(),
}).strict().refine(value => value.product_id !== undefined || value.description !== undefined, 'Give a product or a description');
const quoteLineInput = z.object({ description: short, quantity: positiveQuantity, unit_price: unitPrice, product_id: uuid.nullable().optional() }).strict();
export const createQuoteInput = z.object({ location_id: uuid, customer_id: uuid, notes: text.nullable().optional(), lines: z.array(quoteLineInput).min(1).max(200) }).strict();
export const updateQuoteInput = z.object({ notes: text.nullable().optional(), lines: z.array(quoteLineInput).min(1).max(200).optional() }).strict();
export const salesTaskStatus = z.enum(['open', 'done', 'all']);
export const createSalesTaskInput = z.object({
  location_id: uuid, title: short, notes: text.nullable().optional(), due_at: z.iso.datetime({ offset: true }),
  customer_id: uuid.optional(), work_order_id: uuid.optional(), quote_id: uuid.optional(), assignee_user_id: uuid.optional(),
}).strict();
type QuoteLineInput = z.infer<typeof quoteLineInput>;
type Actor = { userId: string | null; actorType: 'user' | 'api_key' };

function actor(p: Principal): Actor {
  return { userId: p.kind === 'session' ? p.userId : null, actorType: p.kind === 'session' ? 'user' : 'api_key' };
}
function stageLabel(stage: Stage): string {
  return STAGES.find(item => item.code === stage)?.label ?? stage;
}
function toStage(value: string): Stage {
  const found = STAGES.find(item => item.code === value);
  if (!found) throw new Error('Unknown work order stage');
  return found.code;
}
export function availableStages(from: Stage): Stage[] {
  const fromIndex = STAGES.findIndex(item => item.code === from);
  if (fromIndex < 0) throw new Error('Unknown work order stage');
  const loops = backwardLoops[from] ?? [];
  return STAGES.filter((item, index) => index > fromIndex || loops.includes(item.code)).map(item => item.code);
}

async function access(db: DB, p: Principal | null, permission: string, location: string | null): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  if (!location) throw new PlatformError('Choose an active location', 403);
  await requirePermission(db, p, permission, location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return p;
}
async function audit(db: DB, p: Principal, action: string, entity: string, id: string, location: string, after: unknown): Promise<void> {
  await auditAuth(db, p, action, entity, id, location, after);
}
async function validCustomer(db: DB, p: Principal, id: string): Promise<void> {
  const found = (await sql`SELECT id FROM customers WHERE organization_id=${p.orgId} AND id=${id} AND archived_at IS NULL`.execute(db)).rows[0];
  if (!found) throw new PlatformError('Customer not found', 404);
}
async function validEquipment(db: DB, p: Principal, customerId: string, id: string): Promise<void> {
  const found = (await sql`SELECT id FROM customer_assets WHERE organization_id=${p.orgId} AND id=${id} AND customer_id=${customerId} AND archived_at IS NULL`.execute(db)).rows[0];
  if (!found) throw new PlatformError('Equipment not found', 404);
}
async function validProduct(db: DB, p: Principal, id: string): Promise<void> {
  const found = (await sql`SELECT id FROM products WHERE organization_id=${p.orgId} AND id=${id} AND archived_at IS NULL`.execute(db)).rows[0];
  if (!found) throw new PlatformError('Product not found', 404);
}

type WorkOrderRecord = { id: string; location_id: string; stage: string };
async function locateWorkOrder(db: DB, p: Principal, id: string, lock = false): Promise<WorkOrderRecord> {
  const row = (await sql<WorkOrderRecord>`SELECT id,location_id,stage FROM work_orders
    WHERE organization_id=${p.orgId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Work order not found', 404);
  return row;
}
async function stageEvent(trx: Transaction<unknown>, p: Principal, workOrderId: string, location: string, from: Stage | null, to: Stage): Promise<void> {
  const a = actor(p);
  await sql`INSERT INTO work_order_stage_events(organization_id,location_id,work_order_id,from_stage,to_stage,actor_user_id,actor_type)
    VALUES (${p.orgId},${location},${workOrderId},${from},${to},${a.userId},${a.actorType})`.execute(trx);
}
const workOrderSelect = sql`
  SELECT w.id, w.organization_id, w.location_id, w.customer_id, w.equipment_id, w.stage,
    'WO-' || lpad(w.number::text, 6, '0') AS number, c.display_name AS customer_name,
    a.asset_type AS equipment_type, a.make AS equipment_make, a.model AS equipment_model, a.serial_number AS equipment_serial_number,
    w.estimate_at, w.intake_at, w.diagnosis_at, w.waiting_on_parts_at, w.in_progress_at, w.quality_check_at, w.ready_at, w.invoiced_closed_at,
    w.created_by, w.updated_by, w.created_at, w.updated_at
  FROM work_orders w
  JOIN customers c ON c.organization_id=w.organization_id AND c.id=w.customer_id
  LEFT JOIN customer_assets a ON a.organization_id=w.organization_id AND a.id=w.equipment_id
`;

export async function listWorkOrders(db: DB, p: Principal, location: string, stage: Stage | undefined): Promise<Row[]> {
  await access(db, p, 'work_orders.read', location);
  const stageFilter = stage ? sql`AND w.stage=${stage}` : sql``;
  return (await sql<Row>`${workOrderSelect} WHERE w.organization_id=${p.orgId} AND w.location_id=${location} ${stageFilter}
    ORDER BY w.created_at DESC, w.id`.execute(db)).rows;
}
export async function getWorkOrder(db: DB, p: Principal, id: string): Promise<Row> {
  const located = await locateWorkOrder(db, p, id);
  await access(db, p, 'work_orders.read', located.location_id);
  const row = (await sql<Row>`${workOrderSelect} WHERE w.organization_id=${p.orgId} AND w.id=${id}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Work order not found', 404);
  const events = (await sql<Row>`SELECT e.id, e.organization_id, e.location_id, e.work_order_id, e.from_stage, e.to_stage, e.actor_user_id, e.actor_type,
      u.display_name AS actor_name, e.created_at
    FROM work_order_stage_events e LEFT JOIN users u ON u.id=e.actor_user_id
    WHERE e.organization_id=${p.orgId} AND e.work_order_id=${id} ORDER BY e.sequence`.execute(db)).rows;
  const notes = (await sql<Row>`SELECT n.id, n.organization_id, n.location_id, n.work_order_id, n.body, n.created_by, u.display_name AS author_name, n.created_at
    FROM work_order_notes n LEFT JOIN users u ON u.id=n.created_by
    WHERE n.organization_id=${p.orgId} AND n.work_order_id=${id} ORDER BY n.created_at, n.id`.execute(db)).rows;
  const lines = (await sql<Row>`SELECT l.id, l.organization_id, l.location_id, l.work_order_id, l.product_id, l.description, l.quantity::text, l.unit_price::text,
      l.reservation_id, l.created_by, l.created_at, r.status AS reservation_status
    FROM work_order_lines l LEFT JOIN stock_reservations r ON r.id=l.reservation_id
    WHERE l.organization_id=${p.orgId} AND l.work_order_id=${id} ORDER BY l.created_at, l.id`.execute(db)).rows;
  const quote = (await sql<Row>`SELECT id, status, notes FROM quotes WHERE organization_id=${p.orgId} AND work_order_id=${id} LIMIT 1`.execute(db)).rows[0] ?? null;
  return { ...row, available_stages: availableStages(toStage(String(row.stage))), stage_events: events, notes, lines, quote };
}
export async function createWorkOrder(db: Kysely<unknown>, p: Principal, input: z.infer<typeof createWorkOrderInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    await access(trx, p, 'work_orders.write', input.location_id);
    await validCustomer(trx, p, input.customer_id);
    if (input.equipment_id) await validEquipment(trx, p, input.customer_id, input.equipment_id);
    const a = actor(p);
    const row = (await sql<{ id: string }>`INSERT INTO work_orders(organization_id,location_id,customer_id,equipment_id,stage,estimate_at,created_by,updated_by)
      VALUES (${p.orgId},${input.location_id},${input.customer_id},${input.equipment_id ?? null},'estimate',now(),${a.userId},${a.userId}) RETURNING id`.execute(trx)).rows[0];
    if (!row) throw new Error('Work order creation failed');
    await stageEvent(trx, p, row.id, input.location_id, null, 'estimate');
    await audit(trx, p, 'work_order.create', 'work_order', row.id, input.location_id, { ...input, stage: 'estimate' });
    return getWorkOrder(trx, p, row.id);
  });
}
export async function moveWorkOrderStage(db: Kysely<unknown>, p: Principal, id: string, stage: Stage): Promise<Row> {
  return db.transaction().execute(async trx => {
    const current = await locateWorkOrder(trx, p, id, true);
    await access(trx, p, 'work_orders.stage', current.location_id);
    const from = toStage(current.stage);
    if (!availableStages(from).includes(stage)) {
      throw new PlatformError(`Cannot move a work order from ${stageLabel(from)} to ${stageLabel(stage)}`, 409);
    }
    const a = actor(p);
    await sql`UPDATE work_orders SET stage=${stage}, ${sql.ref(stageColumn[stage])}=now(), updated_by=${a.userId}, updated_at=now()
      WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
    await stageEvent(trx, p, id, current.location_id, from, stage);
    await audit(trx, p, 'work_order.stage', 'work_order', id, current.location_id, { from_stage: from, to_stage: stage });
    return getWorkOrder(trx, p, id);
  });
}
export async function addWorkOrderNote(db: Kysely<unknown>, p: Principal, id: string, body: string): Promise<Row> {
  return db.transaction().execute(async trx => {
    const current = await locateWorkOrder(trx, p, id);
    await access(trx, p, 'work_orders.stage', current.location_id);
    const a = actor(p);
    const row = (await sql<Row>`INSERT INTO work_order_notes(organization_id,location_id,work_order_id,body,created_by)
      VALUES (${p.orgId},${current.location_id},${id},${body},${a.userId})
      RETURNING id, organization_id, location_id, work_order_id, body, created_by, created_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Work order note creation failed');
    await audit(trx, p, 'work_order.note', 'work_order', id, current.location_id, row);
    return row;
  });
}
export async function addWorkOrderLine(db: Kysely<unknown>, p: Principal, id: string, input: z.infer<typeof workOrderLineInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const current = await locateWorkOrder(trx, p, id, true);
    await access(trx, p, 'work_orders.write', current.location_id);
    let product: { id: string; name: string; product_type: string; default_sale_price: string } | undefined;
    if (input.product_id) {
      product = (await sql<{ id: string; name: string; product_type: string; default_sale_price: string }>`SELECT id,name,product_type,default_sale_price::text
        FROM products WHERE organization_id=${p.orgId} AND id=${input.product_id} AND archived_at IS NULL`.execute(trx)).rows[0];
      if (!product) throw new PlatformError('Product not found', 404);
    }
    const description = input.description ?? product?.name;
    if (!description) throw new PlatformError('Give a product or a description');
    const quantity = input.quantity ?? '1';
    const price = input.unit_price ?? product?.default_sale_price ?? '0';
    const stocked = product?.product_type === 'part_bulk' || product?.product_type === 'part_serialized';
    let reservationId: string | null = null;
    if (product && stocked) {
      // Use the inventory service so stock locking, costing, and audit rules stay in one module.
      const reservation = await reserveStock(trx, p, {
        location_id: current.location_id, product_id: product.id, bin_id: input.bin_id ?? null,
        inventory_unit_id: product.product_type === 'part_serialized' ? input.inventory_unit_id ?? null : null,
        quantity, reference_type: 'work_order', reference_id: id,
      });
      if (typeof reservation.id !== 'string') throw new Error('Reservation creation failed');
      reservationId = reservation.id;
    } else if (input.bin_id || input.inventory_unit_id) {
      throw new PlatformError('Only stocked products can reserve stock');
    }
    const a = actor(p);
    const row = (await sql<Row>`INSERT INTO work_order_lines(organization_id,location_id,work_order_id,product_id,reservation_id,description,quantity,unit_price,created_by)
      VALUES (${p.orgId},${current.location_id},${id},${product?.id ?? null},${reservationId},${description},${quantity}::numeric,${price}::numeric,${a.userId})
      RETURNING id, organization_id, location_id, work_order_id, product_id, reservation_id, description, quantity::text, unit_price::text, created_by, created_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Work order line creation failed');
    await audit(trx, p, 'work_order.line', 'work_order', id, current.location_id, row);
    return row;
  });
}

// Called by the time clock after a job timer stops, inside the caller's transaction.
// The timer owner needs timeclock.write at the work order location, not work_orders.write.
export async function addTimerLaborLine(trx: Transaction<unknown>, p: Principal, workOrderId: string, locationId: string, input: { description: string; quantity: string; unit_price: string }): Promise<Row> {
  const current = await locateWorkOrder(trx, p, workOrderId, true);
  if (current.location_id !== locationId) throw new PlatformError('Work order is at another location', 409);
  await requirePermission(trx, p, 'timeclock.write', locationId);
  const a = actor(p);
  const row = (await sql<Row>`INSERT INTO work_order_lines(organization_id,location_id,work_order_id,product_id,reservation_id,description,quantity,unit_price,created_by)
    VALUES (${p.orgId},${current.location_id},${workOrderId},NULL,NULL,${input.description},${input.quantity}::numeric,${input.unit_price}::numeric,${a.userId})
    RETURNING id, organization_id, location_id, work_order_id, product_id, reservation_id, description, quantity::text, unit_price::text, created_by, created_at`.execute(trx)).rows[0];
  if (!row || typeof row.id !== 'string') throw new Error('Work order line creation failed');
  await audit(trx, p, 'work_order.line', 'work_order', workOrderId, current.location_id, row);
  return row;
}

type QuoteRecord = { id: string; location_id: string; customer_id: string; status: string; work_order_id: string | null };
async function locateQuote(db: DB, p: Principal, id: string, lock = false): Promise<QuoteRecord> {
  const row = (await sql<QuoteRecord>`SELECT id,location_id,customer_id,status,work_order_id FROM quotes
    WHERE organization_id=${p.orgId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Quote not found', 404);
  return row;
}
async function quoteLines(db: DB, p: Principal, id: string): Promise<Row[]> {
  return (await sql<Row>`SELECT id, organization_id, location_id, quote_id, product_id, description, quantity::text, unit_price::text, position
    FROM quote_lines WHERE organization_id=${p.orgId} AND quote_id=${id} ORDER BY position, created_at, id`.execute(db)).rows;
}
export async function listQuotes(db: DB, p: Principal, location: string, status: string | undefined): Promise<Row[]> {
  await access(db, p, 'quotes.read', location);
  const statusFilter = status ? sql`AND q.status=${status}` : sql``;
  return (await sql<Row>`SELECT q.id, q.organization_id, q.location_id, q.customer_id, q.work_order_id, q.status, q.notes,
      q.sent_at, q.approved_at, q.declined_at, q.converted_at, q.created_at, q.updated_at,
      c.display_name AS customer_name, 'WO-' || lpad(w.number::text, 6, '0') AS work_order_number
    FROM quotes q JOIN customers c ON c.organization_id=q.organization_id AND c.id=q.customer_id
    LEFT JOIN work_orders w ON w.organization_id=q.organization_id AND w.id=q.work_order_id
    WHERE q.organization_id=${p.orgId} AND q.location_id=${location} ${statusFilter}
    ORDER BY q.created_at DESC, q.id`.execute(db)).rows;
}
export async function getQuote(db: DB, p: Principal, id: string): Promise<Row> {
  const located = await locateQuote(db, p, id);
  await access(db, p, 'quotes.read', located.location_id);
  const row = (await sql<Row>`SELECT q.id, q.organization_id, q.location_id, q.customer_id, q.work_order_id, q.status, q.notes,
      q.sent_at, q.approved_at, q.declined_at, q.converted_at, q.created_by, q.updated_by, q.created_at, q.updated_at,
      c.display_name AS customer_name, 'WO-' || lpad(w.number::text, 6, '0') AS work_order_number
    FROM quotes q JOIN customers c ON c.organization_id=q.organization_id AND c.id=q.customer_id
    LEFT JOIN work_orders w ON w.organization_id=q.organization_id AND w.id=q.work_order_id
    WHERE q.organization_id=${p.orgId} AND q.id=${id}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Quote not found', 404);
  return { ...row, lines: await quoteLines(db, p, id) };
}
async function insertQuoteLines(trx: Transaction<unknown>, p: Principal, quoteId: string, location: string, lines: QuoteLineInput[]): Promise<void> {
  for (const [position, line] of lines.entries()) {
    await sql`INSERT INTO quote_lines(organization_id,location_id,quote_id,product_id,description,quantity,unit_price,position)
      VALUES (${p.orgId},${location},${quoteId},${line.product_id ?? null},${line.description},${line.quantity}::numeric,${line.unit_price}::numeric,${position})`.execute(trx);
  }
}
export async function createQuote(db: Kysely<unknown>, p: Principal, input: z.infer<typeof createQuoteInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    await access(trx, p, 'quotes.write', input.location_id);
    await validCustomer(trx, p, input.customer_id);
    for (const line of input.lines) if (line.product_id) await validProduct(trx, p, line.product_id);
    const a = actor(p);
    const row = (await sql<{ id: string }>`INSERT INTO quotes(organization_id,location_id,customer_id,status,notes,created_by,updated_by)
      VALUES (${p.orgId},${input.location_id},${input.customer_id},'draft',${input.notes ?? null},${a.userId},${a.userId}) RETURNING id`.execute(trx)).rows[0];
    if (!row) throw new Error('Quote creation failed');
    await insertQuoteLines(trx, p, row.id, input.location_id, input.lines);
    await audit(trx, p, 'quote.create', 'quote', row.id, input.location_id, { ...input, status: 'draft' });
    return getQuote(trx, p, row.id);
  });
}
export async function updateQuote(db: Kysely<unknown>, p: Principal, id: string, input: z.infer<typeof updateQuoteInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const current = await locateQuote(trx, p, id, true);
    await access(trx, p, 'quotes.write', current.location_id);
    if (current.status === 'converted') throw new PlatformError('Converted quotes cannot be edited', 409);
    if (current.status !== 'draft' && current.status !== 'sent') throw new PlatformError('Quote is not editable in its current status', 409);
    if (input.lines) for (const line of input.lines) if (line.product_id) await validProduct(trx, p, line.product_id);
    const a = actor(p);
    if (input.notes !== undefined) {
      await sql`UPDATE quotes SET notes=${input.notes}, updated_by=${a.userId}, updated_at=now() WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
    } else {
      await sql`UPDATE quotes SET updated_by=${a.userId}, updated_at=now() WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
    }
    if (input.lines) {
      await sql`DELETE FROM quote_lines WHERE organization_id=${p.orgId} AND quote_id=${id}`.execute(trx);
      await insertQuoteLines(trx, p, id, current.location_id, input.lines);
    }
    await audit(trx, p, 'quote.update', 'quote', id, current.location_id, input);
    return getQuote(trx, p, id);
  });
}
async function quoteAction(db: Kysely<unknown>, p: Principal, id: string, action: 'send' | 'approve' | 'decline'): Promise<Row> {
  return db.transaction().execute(async trx => {
    const current = await locateQuote(trx, p, id, true);
    await access(trx, p, 'quotes.write', current.location_id);
    const target = action === 'send' ? 'sent' : action === 'approve' ? 'approved' : 'declined';
    const allowed = action === 'send' ? current.status === 'draft' : current.status === 'draft' || current.status === 'sent';
    if (!allowed) throw new PlatformError('Quote cannot be changed in its current status', 409);
    const column = target === 'sent' ? 'sent_at' : target === 'approved' ? 'approved_at' : 'declined_at';
    const a = actor(p);
    await sql`UPDATE quotes SET status=${target}, ${sql.ref(column)}=now(), updated_by=${a.userId}, updated_at=now()
      WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
    await audit(trx, p, `quote.${action}`, 'quote', id, current.location_id, { from_status: current.status, to_status: target });
    return getQuote(trx, p, id);
  });
}
export const sendQuote = (db: Kysely<unknown>, p: Principal, id: string) => quoteAction(db, p, id, 'send');
export const approveQuote = (db: Kysely<unknown>, p: Principal, id: string) => quoteAction(db, p, id, 'approve');
export const declineQuote = (db: Kysely<unknown>, p: Principal, id: string) => quoteAction(db, p, id, 'decline');
export async function convertQuote(db: Kysely<unknown>, p: Principal, id: string): Promise<Row> {
  return db.transaction().execute(async trx => {
    const current = await locateQuote(trx, p, id, true);
    // Converting creates a work order, so it needs the work order write permission.
    await access(trx, p, 'work_orders.write', current.location_id);
    if (current.status !== 'approved') throw new PlatformError('Only approved quotes can be converted', 409);
    const a = actor(p);
    const workOrder = (await sql<{ id: string }>`INSERT INTO work_orders(organization_id,location_id,customer_id,stage,intake_at,created_by,updated_by)
      VALUES (${p.orgId},${current.location_id},${current.customer_id},'intake',now(),${a.userId},${a.userId}) RETURNING id`.execute(trx)).rows[0];
    if (!workOrder) throw new Error('Work order creation failed');
    await stageEvent(trx, p, workOrder.id, current.location_id, null, 'intake');
    await sql`INSERT INTO work_order_lines(organization_id,location_id,work_order_id,product_id,description,quantity,unit_price,created_by)
      SELECT organization_id, location_id, ${workOrder.id}, product_id, description, quantity, unit_price, ${a.userId}
      FROM quote_lines WHERE organization_id=${p.orgId} AND quote_id=${id} ORDER BY position`.execute(trx);
    await sql`UPDATE quotes SET status='converted', work_order_id=${workOrder.id}, converted_at=now(), updated_by=${a.userId}, updated_at=now()
      WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
    await audit(trx, p, 'quote.convert', 'quote', id, current.location_id, { work_order_id: workOrder.id });
    await audit(trx, p, 'work_order.create', 'work_order', workOrder.id, current.location_id, { quote_id: id, stage: 'intake' });
    return getWorkOrder(trx, p, workOrder.id);
  });
}

const taskSelect = sql`
  SELECT t.id, t.organization_id, t.location_id, t.title, t.notes, t.customer_id, t.work_order_id, t.quote_id, t.assignee_user_id,
    t.due_at, t.status, t.completed_at, t.completed_by, t.created_by, t.created_at, t.updated_at,
    (t.status='open' AND t.due_at < now()) AS overdue,
    c.display_name AS customer_name, 'WO-' || lpad(w.number::text, 6, '0') AS work_order_number, u.display_name AS assignee_name
  FROM sales_tasks t
  LEFT JOIN customers c ON c.organization_id=t.organization_id AND c.id=t.customer_id
  LEFT JOIN work_orders w ON w.organization_id=t.organization_id AND w.id=t.work_order_id
  LEFT JOIN users u ON u.id=t.assignee_user_id
`;
async function taskRow(db: DB, p: Principal, id: string): Promise<Row> {
  const row = (await sql<Row>`${taskSelect} WHERE t.organization_id=${p.orgId} AND t.id=${id}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Sales task not found', 404);
  return row;
}
export async function listSalesTasks(db: DB, p: Principal, location: string, status: 'open' | 'done' | 'all'): Promise<Row[]> {
  await access(db, p, 'sales_tasks.read', location);
  const statusFilter = status === 'all' ? sql`` : sql`AND t.status=${status}`;
  return (await sql<Row>`${taskSelect} WHERE t.organization_id=${p.orgId} AND t.location_id=${location} ${statusFilter}
    ORDER BY (t.status='open' AND t.due_at < now()) DESC, t.due_at ASC, t.created_at ASC, t.id`.execute(db)).rows;
}
export async function createSalesTask(db: Kysely<unknown>, p: Principal, input: z.infer<typeof createSalesTaskInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    await access(trx, p, 'sales_tasks.write', input.location_id);
    if (input.customer_id) await validCustomer(trx, p, input.customer_id);
    if (input.work_order_id) {
      const found = (await sql<{ location_id: string }>`SELECT location_id FROM work_orders WHERE organization_id=${p.orgId} AND id=${input.work_order_id}`.execute(trx)).rows[0];
      if (!found) throw new PlatformError('Work order not found', 404);
      if (found.location_id !== input.location_id) throw new PlatformError('Work order is at another location');
    }
    if (input.quote_id) {
      const found = (await sql<{ location_id: string }>`SELECT location_id FROM quotes WHERE organization_id=${p.orgId} AND id=${input.quote_id}`.execute(trx)).rows[0];
      if (!found) throw new PlatformError('Quote not found', 404);
      if (found.location_id !== input.location_id) throw new PlatformError('Quote is at another location');
    }
    if (input.assignee_user_id) {
      const found = (await sql`SELECT id FROM users WHERE organization_id=${p.orgId} AND id=${input.assignee_user_id} AND is_active`.execute(trx)).rows[0];
      if (!found) throw new PlatformError('User not found', 404);
    }
    const a = actor(p);
    const row = (await sql<{ id: string }>`INSERT INTO sales_tasks(organization_id,location_id,title,notes,customer_id,work_order_id,quote_id,assignee_user_id,due_at,created_by)
      VALUES (${p.orgId},${input.location_id},${input.title},${input.notes ?? null},${input.customer_id ?? null},${input.work_order_id ?? null},
        ${input.quote_id ?? null},${input.assignee_user_id ?? null},${input.due_at}::timestamptz,${a.userId}) RETURNING id`.execute(trx)).rows[0];
    if (!row) throw new Error('Sales task creation failed');
    await audit(trx, p, 'sales_task.create', 'sales_task', row.id, input.location_id, input);
    return taskRow(trx, p, row.id);
  });
}
export async function completeSalesTask(db: Kysely<unknown>, p: Principal, id: string): Promise<Row> {
  return db.transaction().execute(async trx => {
    const located = (await sql<{ id: string; location_id: string; status: string }>`SELECT id,location_id,status FROM sales_tasks
      WHERE organization_id=${p.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!located) throw new PlatformError('Sales task not found', 404);
    await access(trx, p, 'sales_tasks.write', located.location_id);
    if (located.status !== 'open') throw new PlatformError('Sales task is already done', 409);
    const a = actor(p);
    await sql`UPDATE sales_tasks SET status='done', completed_at=now(), completed_by=${a.userId}, updated_at=now()
      WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
    await audit(trx, p, 'sales_task.complete', 'sales_task', id, located.location_id, { from_status: 'open', to_status: 'done' });
    return taskRow(trx, p, id);
  });
}
