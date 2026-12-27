import { createHmac, timingSafeEqual } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, orgId, requirePermission, type Principal } from './auth.js';
import { reserveOnlineOrderStock, releaseOnlineOrderReservations, shipOnlineOrderStock, returnOnlineOrderStock } from './inventory.js';
import { enqueueTrackingUpdate } from './commerce-sync.js';
import { PlatformError, uuid } from './platform.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;

export const orderStatuses = ['new', 'picking', 'packed', 'shipped', 'cancelled'] as const;
export type OrderStatus = (typeof orderStatuses)[number];
const openStatuses: OrderStatus[] = ['new', 'picking', 'packed'];

const transitions: Record<OrderStatus, OrderStatus[]> = {
  new: ['picking', 'cancelled'],
  picking: ['packed', 'cancelled'],
  packed: ['shipped', 'cancelled'],
  shipped: [],
  cancelled: [],
};

const moneyValue = (min: number) => z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,2})?$/.test(value) && Number(value) >= min, 'Use a money amount with at most 2 places');
const quantityValue = z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,3})?$/.test(value) && Number(value) > 0, 'Use a positive quantity with at most 3 places');

export const webhookSource = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, 'Use a lowercase source name');
export const commerceWebhookInput = z.object({
  event_id: z.string().trim().min(1).max(200),
  location_id: uuid,
  external_id: z.string().trim().min(1).max(200),
  customer_name: z.string().trim().min(1).max(200),
  currency: z.string().trim().regex(/^[A-Z]{3}$/, 'Use a 3-letter currency code'),
  lines: z.array(z.object({
    product_id: uuid,
    quantity: quantityValue,
    unit_price: moneyValue(0),
  }).strict()).min(1).max(200),
}).strict();
export type CommerceWebhookInput = z.infer<typeof commerceWebhookInput>;

export const fulfillmentStatusFilter = z.enum(['open', ...orderStatuses, 'all']);
export const listFulfillmentQuery = z.object({ location_id: uuid, status: fulfillmentStatusFilter.optional() }).strict();
export const advanceOrderInput = z.object({
  to: z.enum(['picking', 'packed', 'shipped', 'cancelled']),
  carrier: z.string().trim().min(1).max(100).optional(),
  tracking_number: z.string().trim().min(1).max(200).optional(),
  note: z.string().trim().min(1).max(4000).optional(),
}).strict();
export type AdvanceOrderInput = z.infer<typeof advanceOrderInput>;
export const returnOrderInput = z.object({ note: z.string().trim().max(4000).nullable().optional() }).strict();

export function webhookSecret(): string | null {
  const value = process.env.COMMERCE_WEBHOOK_SECRET;
  return value && value.trim() ? value : null;
}

export function validSignature(secret: string, body: Buffer, header: string | undefined): boolean {
  if (!header || !/^[0-9a-f]{64}$/i.test(header)) return false;
  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(header, 'hex');
  return given.length === expected.length && timingSafeEqual(expected, given);
}

async function access(db: DB, p: Principal | null, permission: string, location: string | null): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  if (!location) throw new PlatformError('Choose an active location', 403);
  await requirePermission(db, p, permission, location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return p;
}

const orderColumns = sql`o.id, o.organization_id, o.location_id, o.source, o.external_id, o.status, o.customer_name,
  o.currency_code, o.total::text AS total, o.received_at, o.shipped_at, o.created_at, o.updated_at,
  (SELECT r.created_at FROM online_order_returns r WHERE r.organization_id=o.organization_id AND r.order_id=o.id) AS returned_at,
  (SELECT s.carrier FROM online_order_shipments s WHERE s.organization_id=o.organization_id AND s.order_id=o.id) AS carrier,
  (SELECT s.tracking_number FROM online_order_shipments s WHERE s.organization_id=o.organization_id AND s.order_id=o.id) AS tracking_number,
  (SELECT s.note FROM online_order_shipments s WHERE s.organization_id=o.organization_id AND s.order_id=o.id) AS shipment_note,
  (SELECT s.created_at FROM online_order_shipments s WHERE s.organization_id=o.organization_id AND s.order_id=o.id) AS shipment_created_at`;

async function orderById(db: DB, org: string, id: string, location?: string): Promise<Row | null> {
  const row = (await sql<Row>`SELECT ${orderColumns} FROM online_orders o
    WHERE o.organization_id=${org} AND o.id=${id}${location ? sql` AND o.location_id=${location}` : sql``}`.execute(db)).rows[0];
  return row ?? null;
}

async function orderDetail(db: DB, org: string, id: string, location?: string): Promise<Row> {
  const order = await orderById(db, org, id, location);
  if (!order) throw new PlatformError('Online order not found', 404);
  const lines = (await sql<Row>`SELECT id, order_id, line_no, product_id, product_name, product_sku, quantity::text AS quantity,
    unit_price::text AS unit_price, line_total::text AS line_total
    FROM online_order_lines WHERE organization_id=${org} AND order_id=${id} ORDER BY line_no`.execute(db)).rows;
  const events = (await sql<Row>`SELECT e.id, e.order_id, e.from_status, e.to_status, e.actor_user_id, u.display_name AS actor_name,
    e.actor_type, e.created_at FROM online_order_events e LEFT JOIN users u ON u.id=e.actor_user_id
    WHERE e.organization_id=${org} AND e.order_id=${id} ORDER BY e.created_at, e.id`.execute(db)).rows;
  const returns = (await sql<Row>`SELECT r.id, r.order_id, r.note, r.actor_user_id, u.display_name AS actor_name, r.actor_type, r.restocked, r.created_at
    FROM online_order_returns r LEFT JOIN users u ON u.id=r.actor_user_id
    WHERE r.organization_id=${org} AND r.order_id=${id} ORDER BY r.created_at, r.id`.execute(db)).rows;
  return { ...order, lines, events, returns };
}

export async function listFulfillmentOrders(db: Kysely<unknown>, p: Principal | null, location: string, status: z.infer<typeof fulfillmentStatusFilter>): Promise<Row[]> {
  const actor = await access(db, p, 'fulfillment.read', location);
  const rows = status === 'all'
    ? await sql<Row>`SELECT ${orderColumns}, (SELECT count(*)::int FROM online_order_lines l WHERE l.order_id=o.id) AS line_count
        FROM online_orders o WHERE o.organization_id=${actor.orgId} AND o.location_id=${location}
        ORDER BY o.received_at DESC, o.id`.execute(db)
    : status === 'open'
      ? await sql<Row>`SELECT ${orderColumns}, (SELECT count(*)::int FROM online_order_lines l WHERE l.order_id=o.id) AS line_count
          FROM online_orders o WHERE o.organization_id=${actor.orgId} AND o.location_id=${location}
          AND o.status IN (${sql.join(openStatuses.map(s => sql`${s}`))}) ORDER BY o.received_at, o.id`.execute(db)
      : await sql<Row>`SELECT ${orderColumns}, (SELECT count(*)::int FROM online_order_lines l WHERE l.order_id=o.id) AS line_count
          FROM online_orders o WHERE o.organization_id=${actor.orgId} AND o.location_id=${location} AND o.status=${status}
          ORDER BY o.received_at, o.id`.execute(db);
  return rows.rows;
}

export async function getFulfillmentOrder(db: Kysely<unknown>, p: Principal | null, location: string, id: string): Promise<Row> {
  const actor = await access(db, p, 'fulfillment.read', location);
  return orderDetail(db, actor.orgId, id, location);
}

export async function advanceFulfillmentOrder(db: Kysely<unknown>, p: Principal | null, location: string, id: string, input: AdvanceOrderInput): Promise<Row> {
  const actor = await access(db, p, 'fulfillment.write', location);
  const to = input.to;
  const carrier = input.carrier ?? null;
  const trackingNumber = input.tracking_number ?? null;
  const shipmentNote = input.note ?? null;
  if (to !== 'shipped' && (carrier || trackingNumber || shipmentNote)) {
    throw new PlatformError('Add carrier and tracking details only when marking an order shipped', 400);
  }
  if (to === 'shipped' && Boolean(carrier) !== Boolean(trackingNumber)) {
    throw new PlatformError('Enter both a carrier and a tracking number, or leave both empty', 400);
  }
  if (to === 'shipped' && shipmentNote && !carrier) {
    throw new PlatformError('Add a carrier and tracking number to save a shipment note', 400);
  }
  return db.transaction().execute(async trx => {
    const current = (await sql<{ id: string; status: OrderStatus }>`SELECT id, status FROM online_orders
      WHERE organization_id=${actor.orgId} AND location_id=${location} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!current) throw new PlatformError('Online order not found', 404);
    if (!transitions[current.status].includes(to)) {
      throw new PlatformError(`Cannot move an order from ${current.status} to ${to}`, 409);
    }
    // Shipping consumes the order's stock reservations, or removes available stock for older orders.
    if (to === 'shipped') {
      const lines = (await sql<{ product_id: string; quantity: string }>`SELECT product_id, quantity::text FROM online_order_lines
        WHERE organization_id=${actor.orgId} AND location_id=${location} AND order_id=${id} ORDER BY line_no`.execute(trx)).rows;
      for (const line of lines) {
        await shipOnlineOrderStock(trx, actor, { locationId: location, productId: line.product_id, quantity: line.quantity, referenceId: id });
      }
    }
    // Cancelling an open order releases its stock reservations.
    if (to === 'cancelled') await releaseOnlineOrderReservations(trx, actor, location, id);
    await sql`UPDATE online_orders SET status=${to}, updated_at=now(),
      shipped_at=CASE WHEN ${to}='shipped' THEN now() ELSE shipped_at END
      WHERE organization_id=${actor.orgId} AND location_id=${location} AND id=${id}`.execute(trx);
    const event = (await sql<Row>`INSERT INTO online_order_events(organization_id,location_id,order_id,from_status,to_status,actor_user_id,actor_type)
      VALUES (${actor.orgId},${location},${id},${current.status},${to},${actor.userId},${actor.kind === 'session' ? 'user' : 'api_key'}) RETURNING id`.execute(trx)).rows[0];
    await auditAuth(trx, actor, 'fulfillment.advance', 'online_order', id, location, { from: current.status, to, event_id: event?.id });
    if (to === 'shipped' && carrier && trackingNumber) {
      const shipment = (await sql<{ id: string }>`INSERT INTO online_order_shipments(organization_id, location_id, order_id, carrier, tracking_number, note, actor_user_id, actor_type)
        VALUES (${actor.orgId}, ${location}, ${id}, ${carrier}, ${trackingNumber}, ${shipmentNote}, ${actor.kind === 'session' ? actor.userId : null}, ${actor.kind === 'session' ? 'user' : 'api_key'})
        RETURNING id`.execute(trx)).rows[0];
      if (!shipment) throw new Error('Shipment save failed');
      await auditAuth(trx, actor, 'fulfillment.shipment.create', 'online_order', id, location, {
        shipment_id: shipment.id, carrier, tracking_number: trackingNumber,
      });
      // Queue the outbound tracking event in this same transaction when a connector is enabled.
      await enqueueTrackingUpdate(trx, actor.orgId, location, id, actor.kind === 'session' ? actor.userId : null);
    }
    return orderDetail(trx, actor.orgId, id, location);
  });
}

export async function returnFulfillmentOrder(db: Kysely<unknown>, p: Principal | null, location: string, id: string, input: z.infer<typeof returnOrderInput>): Promise<Row> {
  const actor = await access(db, p, 'fulfillment.write', location);
  return db.transaction().execute(async trx => {
    const current = (await sql<{ id: string; status: OrderStatus }>`SELECT id, status FROM online_orders
      WHERE organization_id=${actor.orgId} AND location_id=${location} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!current) throw new PlatformError('Online order not found', 404);
    if (current.status !== 'shipped') throw new PlatformError('Only shipped orders can be returned', 409);
    const returned = (await sql`SELECT id FROM online_order_returns WHERE organization_id=${actor.orgId} AND order_id=${id}`.execute(trx)).rows[0];
    if (returned) throw new PlatformError('Online order is already returned', 409);
    // Restock the shipped movements in this same transaction, then record the return once.
    await returnOnlineOrderStock(trx, actor, { locationId: location, orderId: id });
    const row = (await sql<Row>`INSERT INTO online_order_returns(organization_id, location_id, order_id, note, actor_user_id, actor_type, restocked)
      VALUES (${actor.orgId}, ${location}, ${id}, ${input.note ?? null}, ${actor.kind === 'session' ? actor.userId : null}, ${actor.kind === 'session' ? 'user' : 'api_key'}, true)
      RETURNING id`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Online order return creation failed');
    await auditAuth(trx, actor, 'fulfillment.return', 'online_order', id, location, { return_id: row.id, restocked: true, note: input.note ?? null });
    return orderDetail(trx, actor.orgId, id, location);
  });
}

export async function receiveCommerceWebhook(db: Kysely<unknown>, source: string, input: CommerceWebhookInput): Promise<{ order: Row; duplicate: boolean }> {
  const org = await orgId(db);
  return db.transaction().execute(async trx => {
    // Serialize repeats of the same event or the same external order within the organization.
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`${org}:${source}:${input.external_id}:${input.event_id}`}))`.execute(trx);
    const location = (await sql<{ id: string }>`SELECT id FROM locations
      WHERE organization_id=${org} AND id=${input.location_id} AND is_active AND archived_at IS NULL`.execute(trx)).rows[0];
    if (!location) throw new PlatformError('Location not found', 404);

    const receipt = (await sql<{ id: string; order_id: string | null }>`SELECT id, order_id FROM webhook_receipts
      WHERE organization_id=${org} AND source=${source} AND event_id=${input.event_id}`.execute(trx)).rows[0];
    if (receipt) {
      if (receipt.order_id) return { order: await orderDetail(trx, org, receipt.order_id), duplicate: true };
      const existing = await findByExternal(trx, org, source, input.external_id);
      if (existing) return { order: existing, duplicate: true };
    }

    const existing = await findByExternal(trx, org, source, input.external_id);
    if (existing) {
      if (!receipt) {
        await sql`INSERT INTO webhook_receipts(organization_id,source,event_id,order_id) VALUES (${org},${source},${input.event_id},${existing.id})
          ON CONFLICT(organization_id,source,event_id) DO NOTHING`.execute(trx);
      }
      return { order: existing, duplicate: true };
    }

    const productIds = [...new Set(input.lines.map(line => line.product_id))];
    const products = (await sql<{ id: string; name: string; sku: string }>`SELECT id, name, sku FROM products
      WHERE organization_id=${org} AND archived_at IS NULL AND id IN (${sql.join(productIds.map(id => sql`${id}`))})`.execute(trx)).rows;
    const byId = new Map(products.map(product => [product.id, product]));
    input.lines.forEach((line, index) => {
      if (!byId.has(line.product_id)) throw new PlatformError(`Line ${index + 1}: product not found`, 404);
    });

    const order = (await sql<{ id: string }>`INSERT INTO online_orders(organization_id,location_id,source,external_id,status,customer_name,currency_code,total)
      VALUES (${org},${location.id},${source},${input.external_id},'new',${input.customer_name},${input.currency},0) RETURNING id`.execute(trx)).rows[0];
    if (!order) throw new Error('Online order creation failed');
    for (const [index, line] of input.lines.entries()) {
      const product = byId.get(line.product_id);
      if (!product) throw new PlatformError('Product not found', 404);
      await sql`INSERT INTO online_order_lines(organization_id,location_id,order_id,line_no,product_id,product_name,product_sku,quantity,unit_price,line_total)
        VALUES (${org},${location.id},${order.id},${index + 1},${product.id},${product.name},${product.sku},
          ${line.quantity}::numeric,${line.unit_price}::numeric,round(${line.quantity}::numeric * ${line.unit_price}::numeric, 2))`.execute(trx);
    }
    await sql`UPDATE online_orders SET total=(SELECT coalesce(sum(line_total),0) FROM online_order_lines WHERE order_id=${order.id})
      WHERE organization_id=${org} AND id=${order.id}`.execute(trx);
    // Stock is reserved at intake in this same transaction. Insufficient stock rejects the order.
    await reserveOnlineOrderStock(trx, org, location.id, order.id, input.lines.map(line => ({ productId: line.product_id, quantity: line.quantity })));
    await sql`INSERT INTO online_order_events(organization_id,location_id,order_id,from_status,to_status,actor_user_id,actor_type)
      VALUES (${org},${location.id},${order.id},NULL,'new',NULL,'system')`.execute(trx);
    await sql`INSERT INTO webhook_receipts(organization_id,source,event_id,order_id) VALUES (${org},${source},${input.event_id},${order.id})`.execute(trx);
    const detail = await orderDetail(trx, org, order.id);
    await auditAuth(trx, null, 'online_order.receive', 'online_order', order.id, location.id, { source, external_id: input.external_id, event_id: input.event_id });
    return { order: detail, duplicate: false };
  });
}

async function findByExternal(db: DB, org: string, source: string, externalId: string): Promise<Row | null> {
  const row = (await sql<{ id: string }>`SELECT id FROM online_orders
    WHERE organization_id=${org} AND source=${source} AND external_id=${externalId}`.execute(db)).rows[0];
  return row ? orderDetail(db, org, row.id) : null;
}
