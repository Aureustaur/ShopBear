import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, can, type Principal } from './auth.js';
import { inventoryAccess, sendStockTransferStock, receiveStockTransferStock } from './inventory.js';
import { PlatformError, uuid } from './platform.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;

export const transferStatuses = ['requested', 'in_transit', 'received', 'cancelled'] as const;
export type TransferStatus = (typeof transferStatuses)[number];

const text = z.string().trim().max(2000);
const note = text.nullable().optional();
const quantity = z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,3})?$/.test(value) && Number(value) > 0, 'Use a positive quantity with at most 3 places');

export const createTransferInput = z.object({
  from_location_id: uuid, to_location_id: uuid, note,
  lines: z.array(z.object({ product_id: uuid, quantity }).strict()).min(1).max(200),
}).strict();
export const receiveTransferInput = z.object({ bin_id: uuid.nullable().optional() }).strict();
export const listTransfersQuery = z.object({ location_id: uuid, status: z.enum(transferStatuses).optional() }).strict();
export type CreateTransferInput = z.infer<typeof createTransferInput>;

const NOTES = [
  'Transfers move bulk and serialized stock between active locations. Serialized transfers choose available in-stock units oldest first when sent.',
  'Requesting a transfer does not move stock. Sending deducts stock from the source location; receiving adds it to the destination. Bulk stock uses the dispatched average cost. Serialized units keep their own cost and move into the receiving bin.',
  'In-transit transfers can only be received. Only requested transfers can be cancelled. Transfer lines, dispatches, and history cannot be changed.',
];

const transferSummary = sql`
  SELECT t.id, t.organization_id, t.from_location_id, fl.name AS from_location_name,
    t.to_location_id, tl.name AS to_location_name, t.status, t.note,
    t.requested_by, t.requested_at, t.sent_by, t.sent_at, t.received_by, t.received_at,
    t.cancelled_by, t.cancelled_at, t.updated_at,
    (SELECT count(*)::int FROM stock_transfer_lines l WHERE l.organization_id=t.organization_id AND l.transfer_id=t.id) AS line_count
  FROM stock_transfers t
  JOIN locations fl ON fl.organization_id=t.organization_id AND fl.id=t.from_location_id
  JOIN locations tl ON tl.organization_id=t.organization_id AND tl.id=t.to_location_id
`;

type TransferRecord = { id: string; from_location_id: string; to_location_id: string; status: TransferStatus };
type TransferEventType = 'requested' | 'sent' | 'received' | 'cancelled';

async function locateTransfer(db: DB, p: Principal, id: string, lock = false): Promise<TransferRecord> {
  const row = (await sql<TransferRecord>`SELECT id, from_location_id, to_location_id, status FROM stock_transfers
    WHERE organization_id=${p.orgId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Transfer not found', 404);
  return row;
}

async function recordEvent(db: DB, p: Principal, transferId: string, eventType: TransferEventType, eventNote: string | null): Promise<void> {
  await sql`INSERT INTO stock_transfer_events(organization_id, transfer_id, event_type, note, actor_user_id, actor_type)
    VALUES (${p.orgId}, ${transferId}, ${eventType}, ${eventNote}, ${p.kind === 'session' ? p.userId : null},
      ${p.kind === 'session' ? 'user' : 'api_key'})`.execute(db);
}

async function loadTransfer(db: DB, p: Principal, id: string): Promise<Row> {
  const header = (await sql<Row>`${transferSummary} WHERE t.organization_id=${p.orgId} AND t.id=${id}`.execute(db)).rows[0];
  if (!header) throw new PlatformError('Transfer not found', 404);
  const lines = (await sql<Row>`SELECT l.id, l.transfer_id, l.product_id, pr.sku AS product_sku, pr.name AS product_name,
      pr.product_type, l.quantity::text AS quantity, d.unit_cost::text AS dispatched_unit_cost, l.created_at,
      COALESCE((SELECT json_agg(u.serial_number ORDER BY u.serial_number)
        FROM inventory_movements m JOIN inventory_units u ON u.organization_id=m.organization_id AND u.id=m.inventory_unit_id
        WHERE m.organization_id=l.organization_id AND m.product_id=l.product_id AND m.movement_type='transfer_out'
          AND m.reference_type='stock_transfer' AND m.reference_id=l.transfer_id::text AND m.inventory_unit_id IS NOT NULL), '[]'::json) AS serial_numbers
    FROM stock_transfer_lines l
    JOIN products pr ON pr.organization_id=l.organization_id AND pr.id=l.product_id
    LEFT JOIN stock_transfer_dispatches d ON d.organization_id=l.organization_id AND d.transfer_line_id=l.id
    WHERE l.organization_id=${p.orgId} AND l.transfer_id=${id} ORDER BY l.created_at, l.id`.execute(db)).rows;
  const events = (await sql<Row>`SELECT e.id, e.transfer_id, e.event_type, e.note, e.actor_user_id, u.display_name AS actor_name,
      e.actor_type, e.created_at
    FROM stock_transfer_events e LEFT JOIN users u ON u.id=e.actor_user_id
    WHERE e.organization_id=${p.orgId} AND e.transfer_id=${id} ORDER BY e.sequence, e.id`.execute(db)).rows;
  return { ...header, lines, events, notes: NOTES };
}

async function readableTransfer(db: DB, p: Principal, id: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const transfer = await locateTransfer(db, p, id);
  const allowed = (await can(db, p, 'inventory.read', transfer.from_location_id))
    || (await can(db, p, 'inventory.read', transfer.to_location_id));
  if (!allowed) throw new PlatformError('Permission denied', 403);
  return loadTransfer(db, p, id);
}

export async function listTransfers(db: Kysely<unknown>, p: Principal | null, query: z.infer<typeof listTransfersQuery>): Promise<Row[]> {
  const actor = await inventoryAccess(db, p, 'inventory.read', query.location_id);
  const statusFilter = query.status ? sql`AND t.status=${query.status}` : sql``;
  const rows = (await sql<Row>`${transferSummary}
    WHERE t.organization_id=${actor.orgId} AND (t.from_location_id=${query.location_id} OR t.to_location_id=${query.location_id}) ${statusFilter}
    ORDER BY t.requested_at DESC, t.id DESC`.execute(db)).rows;
  return rows;
}

export async function getTransfer(db: Kysely<unknown>, p: Principal | null, id: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  return readableTransfer(db, p, id);
}

export async function createTransfer(db: Kysely<unknown>, p: Principal | null, input: CreateTransferInput): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  if (input.from_location_id === input.to_location_id) throw new PlatformError('Choose two different locations');
  if (new Set(input.lines.map(line => line.product_id)).size !== input.lines.length) {
    throw new PlatformError('Each product can appear only once on a transfer');
  }
  return db.transaction().execute(async trx => {
    await inventoryAccess(trx, actor, 'inventory.write', input.from_location_id);
    await inventoryAccess(trx, actor, 'inventory.write', input.to_location_id);
    const products = (await sql<{ id: string; product_type: string; archived_at: string | null }>`SELECT id, product_type, archived_at
      FROM products WHERE organization_id=${actor.orgId} AND id IN (${sql.join(input.lines.map(line => sql`${line.product_id}`))})`.execute(trx)).rows;
    for (const line of input.lines) {
      const prod = products.find(item => item.id === line.product_id);
      if (!prod || prod.archived_at) throw new PlatformError('Product not found', 404);
      if (prod.product_type === 'part_serialized') {
        if (!Number.isInteger(Number(line.quantity))) throw new PlatformError('Serialized transfers need a whole quantity');
        continue;
      }
      if (prod.product_type !== 'part_bulk') throw new PlatformError('Product does not track stock');
    }
    const saved = (await sql<{ id: string }>`INSERT INTO stock_transfers(organization_id, from_location_id, to_location_id, note, requested_by)
      VALUES (${actor.orgId}, ${input.from_location_id}, ${input.to_location_id}, ${input.note || null},
        ${actor.kind === 'session' ? actor.userId : null}) RETURNING id`.execute(trx)).rows[0];
    if (!saved) throw new Error('Transfer save failed');
    for (const line of input.lines) {
      await sql`INSERT INTO stock_transfer_lines(organization_id, transfer_id, product_id, quantity)
        VALUES (${actor.orgId}, ${saved.id}, ${line.product_id}, ${line.quantity}::numeric)`.execute(trx);
    }
    await recordEvent(trx, actor, saved.id, 'requested', input.note || null);
    const detail = await loadTransfer(trx, actor, saved.id);
    await auditAuth(trx, actor, 'inventory.transfer.request', 'stock_transfer', saved.id, input.from_location_id, detail);
    return detail;
  });
}

export async function sendTransfer(db: Kysely<unknown>, p: Principal | null, id: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const transfer = await locateTransfer(trx, actor, id, true);
    await inventoryAccess(trx, actor, 'inventory.write', transfer.from_location_id);
    if (transfer.status !== 'requested') throw new PlatformError('Only requested transfers can be sent', 409);
    const lines = (await sql<{ id: string; product_id: string; quantity: string }>`SELECT id, product_id, quantity::text AS quantity
      FROM stock_transfer_lines WHERE organization_id=${actor.orgId} AND transfer_id=${id} ORDER BY product_id`.execute(trx)).rows;
    for (const line of lines) {
      const sent = await sendStockTransferStock(trx, actor, {
        transferId: id, locationId: transfer.from_location_id, productId: line.product_id, quantity: line.quantity,
      });
      await sql`INSERT INTO stock_transfer_dispatches(organization_id, transfer_id, transfer_line_id, product_id, quantity, unit_cost)
        VALUES (${actor.orgId}, ${id}, ${line.id}, ${line.product_id}, ${line.quantity}::numeric, ${sent.unitCost}::numeric)`.execute(trx);
    }
    await sql`UPDATE stock_transfers SET status='in_transit', sent_by=${actor.kind === 'session' ? actor.userId : null},
      sent_at=now(), updated_at=now() WHERE organization_id=${actor.orgId} AND id=${id}`.execute(trx);
    await recordEvent(trx, actor, id, 'sent', null);
    const detail = await loadTransfer(trx, actor, id);
    await auditAuth(trx, actor, 'inventory.transfer.send', 'stock_transfer', id, transfer.from_location_id, detail);
    return detail;
  });
}

export async function receiveTransfer(db: Kysely<unknown>, p: Principal | null, id: string, input: z.infer<typeof receiveTransferInput>): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const transfer = await locateTransfer(trx, actor, id, true);
    await inventoryAccess(trx, actor, 'inventory.write', transfer.to_location_id);
    if (transfer.status !== 'in_transit') throw new PlatformError('Only in-transit transfers can be received', 409);
    const dispatches = (await sql<{ product_id: string; quantity: string; unit_cost: string }>`SELECT product_id, quantity::text AS quantity,
      unit_cost::text AS unit_cost FROM stock_transfer_dispatches
      WHERE organization_id=${actor.orgId} AND transfer_id=${id} ORDER BY product_id`.execute(trx)).rows;
    if (!dispatches.length) throw new PlatformError('Transfer has no dispatched lines', 409);
    for (const dispatch of dispatches) {
      await receiveStockTransferStock(trx, actor, {
        transferId: id, locationId: transfer.to_location_id, productId: dispatch.product_id,
        quantity: dispatch.quantity, unitCost: dispatch.unit_cost, binId: input.bin_id ?? null,
      });
    }
    await sql`UPDATE stock_transfers SET status='received', received_by=${actor.kind === 'session' ? actor.userId : null},
      received_at=now(), updated_at=now() WHERE organization_id=${actor.orgId} AND id=${id}`.execute(trx);
    await recordEvent(trx, actor, id, 'received', null);
    const detail = await loadTransfer(trx, actor, id);
    await auditAuth(trx, actor, 'inventory.transfer.receive', 'stock_transfer', id, transfer.to_location_id, detail);
    return detail;
  });
}

export async function cancelTransfer(db: Kysely<unknown>, p: Principal | null, id: string): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const actor = p;
  return db.transaction().execute(async trx => {
    const transfer = await locateTransfer(trx, actor, id, true);
    await inventoryAccess(trx, actor, 'inventory.write', transfer.from_location_id);
    if (transfer.status !== 'requested') throw new PlatformError('Only requested transfers can be cancelled', 409);
    await sql`UPDATE stock_transfers SET status='cancelled', cancelled_by=${actor.kind === 'session' ? actor.userId : null},
      cancelled_at=now(), updated_at=now() WHERE organization_id=${actor.orgId} AND id=${id}`.execute(trx);
    await recordEvent(trx, actor, id, 'cancelled', null);
    const detail = await loadTransfer(trx, actor, id);
    await auditAuth(trx, actor, 'inventory.transfer.cancel', 'stock_transfer', id, transfer.from_location_id, detail);
    return detail;
  });
}
