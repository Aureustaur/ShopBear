import { createHmac } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { emailConfigured, sendAlertEmail } from './invoice-delivery.js';

type DB = Kysely<unknown> | Transaction<unknown>;

export const alertKinds = ['backup_failed', 'offsite_failed', 'restore_failed', 'commerce_sync_failed'] as const;
export type AlertKind = (typeof alertKinds)[number];
export type AlertChannel = 'email' | 'webhook';

const MAX_ALERT_DELIVERY_ATTEMPTS = 5;
const WEBHOOK_TIMEOUT_MS = 5000;

const ALERT_LABELS: Record<AlertKind, string> = {
  backup_failed: 'Backup failed',
  offsite_failed: 'Offsite backup upload failed',
  restore_failed: 'Restore failed',
  commerce_sync_failed: 'Commerce sync failed',
};

function envTrim(name: string): string | null {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : null;
}

function messageText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).trim().slice(0, 500) || 'Alert delivery failed';
}

function timestamp(value: Date | string): string {
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

// A channel is queued when its target environment variable is set. Bad settings fail
// each delivery attempt with a stored error instead of blocking the alert itself.
export function alertDeliveryChannels(): AlertChannel[] {
  const channels: AlertChannel[] = [];
  if (envTrim('ALERT_EMAIL_TO')) channels.push('email');
  if (envTrim('ALERT_WEBHOOK_URL')) channels.push('webhook');
  return channels;
}

export async function createAdminAlert(db: DB, org: string, kind: AlertKind, message: string, backupRunId: string | null = null): Promise<string> {
  const text = message.trim().slice(0, 500) || `${ALERT_LABELS[kind]} alert`;
  const row = (await sql<{ id: string }>`INSERT INTO admin_alerts(organization_id, kind, message, backup_run_id)
    VALUES (${org}, ${kind}, ${text}, ${backupRunId}) RETURNING id`.execute(db)).rows[0];
  if (!row) throw new Error('Admin alert creation failed');
  for (const channel of alertDeliveryChannels()) {
    try {
      await sql`INSERT INTO admin_alert_deliveries(organization_id, alert_id, channel, next_attempt_at)
        VALUES (${org}, ${row.id}, ${channel}, now()) ON CONFLICT(alert_id, channel) DO NOTHING`.execute(db);
    } catch (error) {
      console.error('Alert delivery queue failed', row.id, channel, messageText(error));
    }
  }
  return row.id;
}

type DueDelivery = {
  id: string; organization_id: string; alert_id: string; channel: AlertChannel; attempts: number;
  kind: AlertKind; message: string; backup_run_id: string | null; created_at: Date | string;
};

async function deliverEmail(delivery: DueDelivery): Promise<void> {
  const to = envTrim('ALERT_EMAIL_TO');
  if (!to) throw new Error('ALERT_EMAIL_TO is not configured');
  if (!emailConfigured()) throw new Error('Email delivery is not configured');
  const label = ALERT_LABELS[delivery.kind] ?? delivery.kind;
  const lines = [
    `${label}`,
    '',
    `Message: ${delivery.message}`,
    `Kind: ${delivery.kind}`,
    `Alert id: ${delivery.alert_id}`,
    ...(delivery.backup_run_id ? [`Backup run: ${delivery.backup_run_id}`] : []),
    `Created: ${timestamp(delivery.created_at)}`,
  ];
  await sendAlertEmail(to, `ShopBear alert: ${label}`, lines.join('\n'));
}

async function deliverWebhook(delivery: DueDelivery): Promise<void> {
  const raw = envTrim('ALERT_WEBHOOK_URL');
  if (!raw) throw new Error('ALERT_WEBHOOK_URL is not configured');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('ALERT_WEBHOOK_URL must be an http or https URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('ALERT_WEBHOOK_URL must be an http or https URL');
  const body = JSON.stringify({
    event: 'admin_alert',
    alert_id: delivery.alert_id,
    organization_id: delivery.organization_id,
    kind: delivery.kind,
    message: delivery.message,
    backup_run_id: delivery.backup_run_id,
    created_at: timestamp(delivery.created_at),
  });
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-shopbear-event': 'admin_alert',
    'user-agent': 'ShopBear-Alerts/0.1',
  };
  const secret = envTrim('ALERT_WEBHOOK_SECRET');
  if (secret) headers['x-shopbear-signature'] = createHmac('sha256', secret).update(body).digest('hex');
  const response = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS) });
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.text()).trim().slice(0, 200); } catch { /* Keep the status only. */ }
    throw new Error(`Alert webhook responded with status ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  await response.arrayBuffer().catch(() => undefined);
}

export async function processAlertDeliveryQueue(db: Kysely<unknown>): Promise<{ processed: number; sent: number; failed: number }> {
  // Recover a delivery left in sending by a server crash or restart.
  await sql`UPDATE admin_alert_deliveries SET status='pending', updated_at=now(),
    last_error=COALESCE(last_error, 'Alert delivery did not finish')
    WHERE status='sending' AND updated_at < now() - interval '5 minutes'`.execute(db);
  const due = (await sql<DueDelivery>`SELECT d.id, d.organization_id, d.alert_id, d.channel, d.attempts,
      a.kind, a.message, a.backup_run_id, a.created_at
    FROM admin_alert_deliveries d
    JOIN admin_alerts a ON a.organization_id=d.organization_id AND a.id=d.alert_id
    WHERE d.status='pending' AND d.attempts < ${MAX_ALERT_DELIVERY_ATTEMPTS}
      AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= now())
    ORDER BY d.created_at, d.id LIMIT 20`.execute(db)).rows;
  let sent = 0;
  let failed = 0;
  for (const delivery of due) {
    const claimed = (await sql<{ id: string }>`UPDATE admin_alert_deliveries SET status='sending', updated_at=now()
      WHERE id=${delivery.id} AND status='pending' RETURNING id`.execute(db)).rows[0];
    if (!claimed) continue;
    try {
      if (delivery.channel === 'email') await deliverEmail(delivery);
      else await deliverWebhook(delivery);
      await sql`UPDATE admin_alert_deliveries SET status='sent', attempts=attempts+1, last_error=null,
        sent_at=now(), next_attempt_at=null, updated_at=now() WHERE id=${delivery.id}`.execute(db);
      sent += 1;
    } catch (error) {
      const failure = messageText(error);
      const attempts = delivery.attempts + 1;
      if (attempts >= MAX_ALERT_DELIVERY_ATTEMPTS) {
        await sql`UPDATE admin_alert_deliveries SET status='failed', attempts=${attempts}, last_error=${failure},
          next_attempt_at=null, updated_at=now() WHERE id=${delivery.id}`.execute(db);
      } else {
        const nextAttempt = new Date(Date.now() + Math.min(5 * 2 ** attempts, 1440) * 60_000);
        await sql`UPDATE admin_alert_deliveries SET status='pending', attempts=${attempts}, last_error=${failure},
          next_attempt_at=${nextAttempt}, updated_at=now() WHERE id=${delivery.id}`.execute(db);
      }
      failed += 1;
    }
  }
  return { processed: due.length, sent, failed };
}

export function startAlertDeliveryScheduler(db: Kysely<unknown>): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void processAlertDeliveryQueue(db)
      .catch((error: unknown) => { console.error('Alert delivery queue tick failed', error instanceof Error ? error.message : error); })
      .finally(() => { busy = false; });
  }, 15_000);
  timer.unref();
  return () => clearInterval(timer);
}
