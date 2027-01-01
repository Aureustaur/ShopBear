import { sql, type Kysely } from 'kysely';

// Adds platform store API settings and state for automatic stock snapshot queueing.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE commerce_connectors
      ADD COLUMN api_url text CHECK (api_url IS NULL OR api_url ~ '^https?://'),
      ADD COLUMN api_key text,
      ADD COLUMN external_location_id text,
      ADD COLUMN auto_stock_sync boolean NOT NULL DEFAULT false;
    CREATE TABLE commerce_stock_sync_state (
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid PRIMARY KEY,
      last_snapshot_hash text NOT NULL CHECK (length(last_snapshot_hash) > 0),
      last_queued_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, location_id),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations (organization_id, id)
    );
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE commerce_stock_sync_state;
    ALTER TABLE commerce_connectors
      DROP COLUMN auto_stock_sync,
      DROP COLUMN external_location_id,
      DROP COLUMN api_key,
      DROP COLUMN api_url;
  `.execute(db);
}
