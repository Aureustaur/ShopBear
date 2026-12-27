import { createHash, createHmac } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { PlatformError, uuid, getBranding } from './platform.js';
import { createAdminAlert } from './alert-delivery.js';

type DB = Kysely<unknown> | import('kysely').Transaction<unknown>;
type Row = Record<string, unknown>;

export const MAX_SYNC_ATTEMPTS = 5;
const SEND_TIMEOUT_MS = 5000;

const CONNECTOR_NOTES = [
  'The outbound sync sends signed JSON webhook events to the store URL. Only the generic webhook contract is supported; platform-specific store APIs and credentials are not used.',
  'The shared secret is never shown after it is saved. Signatures use HMAC-SHA256 over the exact request body in the x-shopbear-signature header.',
  'Stock snapshots are sent only when you queue them, and tracking updates are queued in the same transaction when an order ships while the connector is enabled.',
  'Failed jobs retry up to 5 times with a growing delay, then stop as failed. Internet outages do not block local shop operations.',
];

const SYNC_NOTES = [
  'Outbound sync jobs send one signed JSON webhook per job to the location store connector. Jobs retry up to 5 times, then stop as failed.',
  'Due jobs are retried by the server every minute while it runs; Process due jobs runs them now. Stock snapshots are not automatic: queue a stock sync when stock changes. Tracking updates are queued when an order ships and the connector is enabled.',
  'The queue is a generic signed JSON contract, not a specific store platform API. Shipping labels are printable local pages and do not come from a carrier API.',
];

const httpUrl = z.string().trim().min(1).max(500).refine(value => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch { return false; }
}, 'Use an http or https URL');

export const connectorInput = z.object({
  location_id: uuid,
  platform: z.enum(['custom', 'woocommerce', 'shopify']),
  webhook_url: httpUrl,
  secret: z.string().trim().min(8).max(200).optional(),
  enabled: z.boolean(),
}).strict();
export type ConnectorInput = z.infer<typeof connectorInput>;

export const syncLocationInput = z.object({ location_id: uuid }).strict();
export type SyncLocationInput = z.infer<typeof syncLocationInput>;

export const syncJobsQuery = z.object({
  location_id: uuid,
  limit: z.coerce.number().int().min(1).max(100).optional(),
}).strict();

async function access(db: DB, p: Principal | null, permission: string, location: string): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, permission, location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId}
    AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return p;
}

function actorUserId(p: Principal): string | null {
  return p.kind === 'session' ? p.userId : null;
}

type ConnectorRecord = {
  id: string; location_id: string; platform: string; webhook_url: string; secret: string;
  enabled: boolean; updated_by: string | null; created_at: string; updated_at: string;
};

async function connectorRecord(db: DB, org: string, location: string): Promise<ConnectorRecord | null> {
  const row = (await sql<ConnectorRecord>`SELECT id, location_id, platform, webhook_url, secret, enabled, updated_by, created_at, updated_at
    FROM commerce_connectors WHERE organization_id=${org} AND location_id=${location}`.execute(db)).rows[0];
  return row ?? null;
}

function publicConnector(row: ConnectorRecord): Row {
  return {
    id: row.id, location_id: row.location_id, platform: row.platform, webhook_url: row.webhook_url,
    enabled: row.enabled, secret_configured: true, updated_by: row.updated_by, created_at: row.created_at, updated_at: row.updated_at,
  };
}

export async function getCommerceConnector(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Row> {
  const actor = await access(db, p, 'fulfillment.read', location);
  const connector = await connectorRecord(db, actor.orgId, location);
  return { location_id: location, connector: connector ? publicConnector(connector) : null, notes: CONNECTOR_NOTES };
}

export async function saveCommerceConnector(db: Kysely<unknown>, p: Principal | null, input: ConnectorInput): Promise<Row> {
  const actor = await access(db, p, 'fulfillment.write', input.location_id);
  return db.transaction().execute(async trx => {
    await sql`SELECT 1 FROM locations WHERE organization_id=${actor.orgId} AND id=${input.location_id} FOR UPDATE`.execute(trx);
    const existing = await connectorRecord(trx, actor.orgId, input.location_id);
    if (!input.secret && !existing) throw new PlatformError('Enter a shared secret of at least 8 characters', 400);
    const secret = input.secret ?? existing?.secret;
    if (!secret) throw new PlatformError('Enter a shared secret of at least 8 characters', 400);
    const saved = (await sql<ConnectorRecord>`INSERT INTO commerce_connectors(organization_id, location_id, platform, webhook_url, secret, enabled, updated_by)
      VALUES (${actor.orgId}, ${input.location_id}, ${input.platform}, ${input.webhook_url}, ${secret}, ${input.enabled}, ${actorUserId(actor)})
      ON CONFLICT(location_id) DO UPDATE SET platform=EXCLUDED.platform, webhook_url=EXCLUDED.webhook_url, secret=EXCLUDED.secret,
        enabled=EXCLUDED.enabled, updated_by=EXCLUDED.updated_by, updated_at=now()
      RETURNING id, location_id, platform, webhook_url, secret, enabled, updated_by, created_at, updated_at`.execute(trx)).rows[0];
    if (!saved) throw new Error('Store connector save failed');
    const before = existing ? publicConnector(existing) : null;
    await auditAuth(trx, actor, 'commerce_connector.update', 'commerce_connector', saved.id, input.location_id, {
      before, after: publicConnector(saved), secret_changed: Boolean(input.secret),
    });
    return { location_id: input.location_id, connector: publicConnector(saved), notes: CONNECTOR_NOTES };
  });
}

const jobColumns = sql`id, organization_id, location_id, job_type, payload, status, attempts, max_attempts, last_error,
  next_attempt_at, sent_at, created_by, created_at, updated_at`;

type JobRecord = {
  id: string; organization_id: string; location_id: string; job_type: 'stock_snapshot' | 'tracking_update';
  payload: unknown; status: 'pending' | 'sent' | 'failed'; attempts: number; max_attempts: number;
  last_error: string | null; next_attempt_at: string | null; sent_at: string | null; created_by: string | null;
  created_at: string; updated_at: string;
};

async function insertJob(db: DB, org: string, location: string, jobType: JobRecord['job_type'], payload: unknown, createdBy: string | null): Promise<JobRecord> {
  const job = (await sql<JobRecord>`INSERT INTO commerce_sync_jobs(organization_id, location_id, job_type, payload, created_by)
    VALUES (${org}, ${location}, ${jobType}, ${JSON.stringify(payload)}::jsonb, ${createdBy}) RETURNING ${jobColumns}`.execute(db)).rows[0];
  if (!job) throw new Error('Commerce sync job creation failed');
  return job;
}

export async function queueStockSnapshot(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Row> {
  const actor = await access(db, p, 'fulfillment.write', location);
  return db.transaction().execute(async trx => {
    const connector = await connectorRecord(trx, actor.orgId, location);
    if (!connector || !connector.enabled) {
      return { queued: false, job: null, reason: 'Store connector is not configured or is disabled', notes: SYNC_NOTES };
    }
    const items = (await sql<Row>`WITH bulk AS (
        SELECT product_id, sum(quantity_on_hand) AS qty FROM stock_levels
        WHERE organization_id=${actor.orgId} AND location_id=${location} GROUP BY product_id
      ), serial AS (
        SELECT product_id, count(*)::numeric AS qty FROM inventory_units
        WHERE organization_id=${actor.orgId} AND location_id=${location} AND status IN ('in_stock','reserved') GROUP BY product_id
      )
      SELECT p.id AS product_id, p.sku::text AS sku,
        (COALESCE(b.qty, 0) + COALESCE(s.qty, 0))::numeric(14,3)::text AS quantity_on_hand,
        COALESCE((SELECT sum(r.quantity) FROM stock_reservations r
          WHERE r.organization_id=${actor.orgId} AND r.location_id=${location} AND r.product_id=p.id AND r.status='active'), 0)::numeric(14,3)::text AS reserved,
        ((COALESCE(b.qty, 0) + COALESCE(s.qty, 0)) - COALESCE((SELECT sum(r.quantity) FROM stock_reservations r
          WHERE r.organization_id=${actor.orgId} AND r.location_id=${location} AND r.product_id=p.id AND r.status='active'), 0))::numeric(14,3)::text AS available
      FROM products p
      LEFT JOIN bulk b ON b.product_id=p.id
      LEFT JOIN serial s ON s.product_id=p.id
      WHERE p.organization_id=${actor.orgId} AND p.archived_at IS NULL AND (COALESCE(b.qty, 0) + COALESCE(s.qty, 0)) > 0
      ORDER BY p.sku`.execute(trx)).rows;
    const payload = { event: 'stock.update', location_id: location, generated_at: new Date().toISOString(), items };
    const job = await insertJob(trx, actor.orgId, location, 'stock_snapshot', payload, actorUserId(actor));
    await auditAuth(trx, actor, 'commerce_sync.enqueue', 'commerce_sync_job', job.id, location, { job_type: 'stock_snapshot', item_count: items.length });
    return { queued: true, job, reason: null, notes: SYNC_NOTES };
  });
}

// Called inside the shipping transaction so the tracking event commits with the shipment.
export async function enqueueTrackingUpdate(db: DB, org: string, location: string, orderId: string, createdBy: string | null): Promise<Row | null> {
  const connector = await connectorRecord(db, org, location);
  if (!connector || !connector.enabled) return null;
  const order = (await sql<{ id: string; external_id: string; source: string; customer_name: string; currency_code: string; total: string; shipped_at: string | null }>`
    SELECT id, external_id, source, customer_name, currency_code, total::text AS total, shipped_at
    FROM online_orders WHERE organization_id=${org} AND location_id=${location} AND id=${orderId}`.execute(db)).rows[0];
  if (!order) return null;
  const shipment = (await sql<{ carrier: string; tracking_number: string }>`SELECT carrier, tracking_number FROM online_order_shipments
    WHERE organization_id=${org} AND location_id=${location} AND order_id=${orderId}`.execute(db)).rows[0];
  if (!shipment) return null;
  const lines = (await sql<Row>`SELECT product_id, product_name, product_sku, quantity::text AS quantity, unit_price::text AS unit_price,
    line_total::text AS line_total FROM online_order_lines
    WHERE organization_id=${org} AND location_id=${location} AND order_id=${orderId} ORDER BY line_no`.execute(db)).rows;
  const payload = {
    event: 'order.tracking', location_id: location, order_id: order.id, external_id: order.external_id, source: order.source,
    customer_name: order.customer_name, currency_code: order.currency_code, total: order.total, shipped_at: order.shipped_at,
    carrier: shipment.carrier, tracking_number: shipment.tracking_number, lines,
  };
  return insertJob(db, org, location, 'tracking_update', payload, createdBy);
}

export async function listCommerceSyncJobs(db: Kysely<unknown>, p: Principal | null, q: z.infer<typeof syncJobsQuery>): Promise<Row> {
  const actor = await access(db, p, 'fulfillment.read', q.location_id);
  const limit = q.limit ?? 50;
  const jobs = (await sql<JobRecord>`SELECT ${jobColumns} FROM commerce_sync_jobs
    WHERE organization_id=${actor.orgId} AND location_id=${q.location_id}
    ORDER BY created_at DESC, id DESC LIMIT ${limit}`.execute(db)).rows;
  return { location_id: q.location_id, jobs, notes: SYNC_NOTES };
}

function sanitizeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 500);
}

async function recordSyncFailure(db: Kysely<unknown>, job: JobRecord, location: string, reason: string): Promise<void> {
  try {
    await createAdminAlert(db, job.organization_id, 'commerce_sync_failed',
      `Commerce sync job ${job.id} (${job.job_type}) failed for location ${location}: ${reason}`, null);
  } catch (error) {
    console.error('Commerce sync alert creation failed', job.id, error instanceof Error ? error.message : error);
  }
}

async function deliverJob(job: JobRecord, connector: ConnectorRecord): Promise<void> {
  const body = JSON.stringify(job.payload ?? {});
  const signature = createHmac('sha256', connector.secret).update(body).digest('hex');
  const response = await fetch(connector.webhook_url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-shopbear-signature': signature,
      'x-shopbear-event': job.job_type,
      'user-agent': 'ShopBear-Sync/0.1',
    },
    body,
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.text()).trim().slice(0, 200); } catch { /* Keep the status only. */ }
    throw new Error(`Store responded with status ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  await response.arrayBuffer().catch(() => undefined);
}

async function processLocationJobs(db: Kysely<unknown>, org: string, location: string, actor: Principal | null): Promise<{ processed: number; sent: number; failed: number; remaining: number }> {
  const due = (await sql<JobRecord>`SELECT ${jobColumns} FROM commerce_sync_jobs
    WHERE organization_id=${org} AND location_id=${location} AND status='pending'
      AND attempts < max_attempts AND (next_attempt_at IS NULL OR next_attempt_at <= now())
    ORDER BY created_at, id LIMIT 20`.execute(db)).rows;
  let sent = 0;
  let failed = 0;
  let processed = 0;
  for (const job of due) {
    // Claim the job by counting the attempt and pushing the next due time forward, so two runs do not send twice.
    const claimed = (await sql<JobRecord>`UPDATE commerce_sync_jobs
      SET attempts=attempts+1, next_attempt_at=now() + interval '5 minutes', updated_at=now()
      WHERE id=${job.id} AND organization_id=${org} AND status='pending' AND attempts < max_attempts
        AND (next_attempt_at IS NULL OR next_attempt_at <= now())
      RETURNING ${jobColumns}`.execute(db)).rows[0];
    if (!claimed) continue;
    processed++;
    const connector = await connectorRecord(db, org, location);
    if (!connector || !connector.enabled) {
      await sql`UPDATE commerce_sync_jobs SET status='failed', last_error='Store connector is not configured or is disabled',
        next_attempt_at=NULL, updated_at=now() WHERE id=${claimed.id}`.execute(db);
      await recordSyncFailure(db, claimed, location, 'Store connector is not configured or is disabled');
      failed++;
      continue;
    }
    try {
      await deliverJob(claimed, connector);
      await sql`UPDATE commerce_sync_jobs SET status='sent', sent_at=now(), last_error=NULL, next_attempt_at=NULL, updated_at=now()
        WHERE id=${claimed.id}`.execute(db);
      await auditAuth(db, actor, 'commerce_sync.send', 'commerce_sync_job', claimed.id, location, { job_type: claimed.job_type, attempts: claimed.attempts });
      sent++;
    } catch (error) {
      const message = sanitizeError(error);
      const exhausted = claimed.attempts >= claimed.max_attempts;
      if (exhausted) {
        await sql`UPDATE commerce_sync_jobs SET status='failed', last_error=${message}, next_attempt_at=NULL, updated_at=now()
          WHERE id=${claimed.id}`.execute(db);
        await recordSyncFailure(db, claimed, location, message);
        failed++;
      } else {
        // Retry after a growing delay: 1 minute per attempt so far.
        await sql`UPDATE commerce_sync_jobs SET status='pending', last_error=${message},
          next_attempt_at=now() + (${claimed.attempts} * interval '1 minute'), updated_at=now() WHERE id=${claimed.id}`.execute(db);
      }
    }
  }
  return { processed, sent, failed, remaining: Math.max(0, due.length - processed) };
}

export async function processDueCommerceSync(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Row> {
  const actor = await access(db, p, 'fulfillment.write', location);
  const outcome = await processLocationJobs(db, actor.orgId, location, actor);
  return { location_id: location, ...outcome, notes: SYNC_NOTES };
}

// Runs due outbound sync jobs for every active location, for the scheduler.
export async function processAllDueCommerceSync(db: Kysely<unknown>): Promise<{ location_count: number; processed: number; sent: number; failed: number }> {
  const locations = (await sql<{ organization_id: string; location_id: string }>`SELECT DISTINCT j.organization_id, j.location_id
    FROM commerce_sync_jobs j JOIN locations l ON l.organization_id=j.organization_id AND l.id=j.location_id AND l.is_active AND l.archived_at IS NULL
    WHERE j.status='pending' AND j.attempts < j.max_attempts AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= now())
    ORDER BY j.organization_id, j.location_id`.execute(db)).rows;
  let processed = 0;
  let sent = 0;
  let failed = 0;
  for (const item of locations) {
    try {
      const outcome = await processLocationJobs(db, item.organization_id, item.location_id, null);
      processed += outcome.processed;
      sent += outcome.sent;
      failed += outcome.failed;
    } catch (error) {
      console.error('Commerce sync job processing failed', item.location_id, error instanceof Error ? error.message : error);
    }
  }
  return { location_count: locations.length, processed, sent, failed };
}

// Retries due outbound sync jobs every minute while the server runs.
export function startCommerceSyncScheduler(db: Kysely<unknown>): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void processAllDueCommerceSync(db)
      .catch((error: unknown) => { console.error('Commerce sync scheduler tick failed', error instanceof Error ? error.message : error); })
      .finally(() => { busy = false; });
  }, 60_000);
  timer.unref();
  return () => clearInterval(timer);
}

const LABEL_SCRIPT = "document.getElementById('print-label').addEventListener('click',function(){window.print();});";
const LABEL_SCRIPT_HASH = `sha256-${createHash('sha256').update(LABEL_SCRIPT, 'utf8').digest('base64')}`;
export const shippingLabelCsp = `default-src 'none'; style-src 'unsafe-inline'; script-src '${LABEL_SCRIPT_HASH}'; base-uri 'none'; form-action 'none'`;

function clean(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r\n?/g, '\n');
}
function oneLine(value: unknown): string {
  return clean(value).replace(/\s*\n\s*/g, ' ').trim();
}
function esc(value: unknown): string {
  return clean(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function dateOnly(value: unknown): string {
  if (value === null || value === undefined) return '';
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? oneLine(value).slice(0, 10) : parsed.toISOString().slice(0, 10);
}

// A simple deterministic printed barcode block built from a hash, not a carrier tracking barcode standard.
function labelBars(tracking: string): string {
  const bytes = createHash('sha256').update(tracking).digest();
  const bars: string[] = [];
  for (let index = 0; index < 48; index++) {
    const byte = bytes[index % bytes.length] ?? 0;
    const width = 1 + (byte % 3);
    bars.push(`<span style="width:${width}px"></span>`);
    if ((byte & 4) !== 0) bars.push('<span class="gap" style="width:2px"></span>');
  }
  return bars.join('');
}

type LabelOrder = {
  id: string; location_id: string; source: string; external_id: string; customer_name: string; status: string;
  currency_code: string; total: string; shipped_at: string | null;
};
type LabelShipment = { carrier: string; tracking_number: string; note: string | null; created_at: string };

export async function shippingLabelPage(db: Kysely<unknown>, p: Principal | null, location: string, id: string): Promise<{ html: string; filename: string; csp: string }> {
  const actor = await access(db, p, 'fulfillment.read', location);
  const order = (await sql<LabelOrder>`SELECT id, location_id, source, external_id, customer_name, status, currency_code,
    total::text AS total, shipped_at FROM online_orders
    WHERE organization_id=${actor.orgId} AND location_id=${location} AND id=${id}`.execute(db)).rows[0];
  if (!order) throw new PlatformError('Online order not found', 404);
  if (order.status !== 'shipped') throw new PlatformError('Shipping label is available after the order is shipped', 409);
  const shipment = (await sql<LabelShipment>`SELECT carrier, tracking_number, note, created_at FROM online_order_shipments
    WHERE organization_id=${actor.orgId} AND location_id=${location} AND order_id=${id}`.execute(db)).rows[0];
  if (!shipment) throw new PlatformError('Add a carrier and tracking number when marking the order shipped', 409);
  const lines = (await sql<{ product_name: string; product_sku: string; quantity: string }>`SELECT product_name, product_sku, quantity::text AS quantity
    FROM online_order_lines WHERE organization_id=${actor.orgId} AND location_id=${location} AND order_id=${id} ORDER BY line_no`.execute(db)).rows;
  const locationRow = (await sql<Row>`SELECT name, address_line1, address_line2, city, region, county, postal_code, country, phone, email
    FROM locations WHERE organization_id=${actor.orgId} AND id=${location}`.execute(db)).rows[0] ?? {};
  let branding: Row;
  try { branding = await getBranding(db, location); }
  catch (error) {
    if (error instanceof PlatformError && error.status === 404) branding = await getBranding(db, null);
    else throw error;
  }
  const brand = oneLine(branding.brand_name) || oneLine(locationRow.name) || 'ShopBear';
  const primary = /^#[0-9a-fA-F]{6}$/.test(oneLine(branding.primary)) ? oneLine(branding.primary) : '#1f2937';
  const cityLine = [oneLine(locationRow.city), oneLine(locationRow.region), oneLine(locationRow.postal_code)].filter(Boolean).join(', ');
  const fromParts = [oneLine(locationRow.name), oneLine(locationRow.address_line1), oneLine(locationRow.address_line2), cityLine, oneLine(locationRow.country), oneLine(locationRow.phone)]
    .filter(Boolean).map(part => `<div>${esc(part)}</div>`).join('');
  const lineRows = lines.map(line => `<tr><td class="num">${esc(oneLine(line.quantity))}</td><td>${esc(oneLine(line.product_sku))}</td><td>${esc(oneLine(line.product_name))}</td></tr>`).join('');
  const tracking = oneLine(shipment.tracking_number);
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shipping label - ${esc(oneLine(order.external_id))} - ${esc(brand)}</title>
<style>
  :root { color-scheme: light; --label-primary: ${esc(primary)}; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 20px; background: #f3f4f6; color: #111827; font-family: Arial, Helvetica, sans-serif; font-size: 12px; }
  .toolbar { max-width: 560px; margin: 0 auto 12px; text-align: right; }
  .toolbar button { padding: 8px 14px; border: 0; border-radius: 6px; background: var(--label-primary); color: #ffffff; font: inherit; font-weight: 700; cursor: pointer; }
  .label { max-width: 560px; margin: 0 auto; padding: 18px; background: #ffffff; border: 2px solid #111827; }
  .head { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 2px solid var(--label-primary); padding-bottom: 8px; }
  .head .brand { font-size: 16px; font-weight: 800; color: var(--label-primary); }
  .head .carrier { font-size: 14px; font-weight: 800; letter-spacing: 0.04em; text-transform: uppercase; }
  .parties { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin: 12px 0; }
  .parties h2 { margin: 0 0 4px; font-size: 10px; color: #6b7280; letter-spacing: 0.06em; text-transform: uppercase; }
  .strong { font-weight: 700; }
  .muted { color: #4b5563; }
  table { width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 6px; }
  th { text-align: left; border-bottom: 1px solid #d1d5db; padding: 4px; color: #4b5563; font-size: 10px; text-transform: uppercase; }
  td { border-bottom: 1px solid #e5e7eb; padding: 4px; vertical-align: top; }
  .num { text-align: right; white-space: nowrap; }
  .tracking { margin-top: 14px; border-top: 2px dashed #111827; padding-top: 10px; text-align: center; }
  .bars { display: flex; align-items: flex-end; justify-content: center; height: 56px; gap: 1px; }
  .bars span { display: block; height: 56px; background: #111827; }
  .bars .gap { background: transparent; }
  .tracking-text { margin-top: 6px; font-size: 14px; font-weight: 800; letter-spacing: 0.08em; word-break: break-all; }
  .note { margin-top: 8px; color: #4b5563; font-size: 11px; }
  @media print {
    @page { size: 4in 6in; margin: 6mm; }
    body { padding: 0; background: #ffffff; }
    .no-print { display: none !important; }
    .label { max-width: none; margin: 0; padding: 0; border: 0; }
    .label, .label * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  }
</style>
</head>
<body>
<div class="toolbar no-print"><button id="print-label" type="button">Print label</button></div>
<article class="label">
  <header class="head"><div class="brand">${esc(brand)}</div><div class="carrier">${esc(oneLine(shipment.carrier))}</div></header>
  <section class="parties">
    <div><h2>Ship to</h2><div class="strong">${esc(oneLine(order.customer_name))}</div>
      <div class="muted">Order ${esc(oneLine(order.external_id))} (${esc(oneLine(order.source))})</div></section>
    <div><h2>From</h2>${fromParts}</div>
  </section>
  <table>
    <thead><tr><th class="num">Qty</th><th>SKU</th><th>Item</th></tr></thead>
    <tbody>${lineRows}</tbody>
  </table>
  <div class="tracking">
    <div class="bars" aria-hidden="true">${labelBars(tracking)}</div>
    <div class="tracking-text">${esc(tracking)}</div>
    <div class="muted">Shipped ${esc(dateOnly(shipment.created_at || order.shipped_at))}</div>
  </div>
  ${oneLine(shipment.note) ? `<div class="note">${esc(oneLine(shipment.note))}</div>` : ''}
  <div class="note">Local printable address and tracking label. The printed barcode block is not a carrier barcode standard.</div>
</article>
<script>${LABEL_SCRIPT}</script>
</body>
</html>
`;
  return { html, filename: `label-${oneLine(order.external_id).replace(/[^0-9A-Za-z_-]/g, '') || order.id}.html`, csp: shippingLabelCsp };
}

