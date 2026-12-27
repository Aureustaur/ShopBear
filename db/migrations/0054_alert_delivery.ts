import { sql, type Kysely } from 'kysely';

// Adds commerce sync failure alerts and a durable queue for email and webhook delivery.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE admin_alerts DROP CONSTRAINT admin_alerts_kind_check;
    ALTER TABLE admin_alerts ADD CONSTRAINT admin_alerts_kind_check
      CHECK (kind IN ('backup_failed', 'offsite_failed', 'restore_failed', 'commerce_sync_failed'));

    CREATE TABLE admin_alert_deliveries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      alert_id uuid NOT NULL,
      channel text NOT NULL CHECK (channel IN ('email', 'webhook')),
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')),
      attempts integer NOT NULL DEFAULT 0,
      last_error text,
      next_attempt_at timestamptz,
      sent_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (alert_id, channel),
      FOREIGN KEY (organization_id, alert_id) REFERENCES admin_alerts (organization_id, id) ON DELETE CASCADE
    );
    CREATE INDEX admin_alert_deliveries_due ON admin_alert_deliveries (status, next_attempt_at);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE admin_alert_deliveries;
    DELETE FROM admin_alerts WHERE kind = 'commerce_sync_failed';
    ALTER TABLE admin_alerts DROP CONSTRAINT admin_alerts_kind_check;
    ALTER TABLE admin_alerts ADD CONSTRAINT admin_alerts_kind_check
      CHECK (kind IN ('backup_failed', 'offsite_failed', 'restore_failed'));
  `.execute(db);
}
