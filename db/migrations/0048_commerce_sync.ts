import { sql, type Kysely } from 'kysely';

// Per-location store connector settings and the outbound sync queue with retries.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE commerce_connectors (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL UNIQUE,
      platform text NOT NULL DEFAULT 'custom' CHECK (platform IN ('custom','woocommerce','shopify')),
      webhook_url text NOT NULL CHECK (webhook_url ~ '^https?://'),
      secret text NOT NULL CHECK (length(secret) >= 8),
      enabled boolean NOT NULL DEFAULT true,
      updated_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id), UNIQUE(organization_id, location_id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id)
    );
    CREATE TABLE commerce_sync_jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL,
      job_type text NOT NULL CHECK (job_type IN ('stock_snapshot','tracking_update')),
      payload jsonb NOT NULL,
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
      attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
      max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
      last_error text,
      next_attempt_at timestamptz,
      sent_at timestamptz,
      created_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id), UNIQUE(location_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id)
    );
    CREATE INDEX commerce_sync_jobs_due ON commerce_sync_jobs(location_id, status, next_attempt_at);
    CREATE FUNCTION prevent_commerce_sync_job_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Commerce sync jobs cannot be deleted'; END IF;
        IF NEW.job_type <> OLD.job_type OR NEW.payload IS DISTINCT FROM OLD.payload
          OR NEW.location_id <> OLD.location_id OR NEW.created_at <> OLD.created_at THEN
          RAISE EXCEPTION 'Commerce sync job type and payload cannot change';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER commerce_sync_job_guard BEFORE UPDATE OR DELETE ON commerce_sync_jobs
      FOR EACH ROW EXECUTE FUNCTION prevent_commerce_sync_job_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE commerce_sync_jobs;
    DROP TABLE commerce_connectors;
    DROP FUNCTION prevent_commerce_sync_job_changes();
  `.execute(db);
}
