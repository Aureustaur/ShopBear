import { sql, type Kysely } from 'kysely';

// Append-only fixed assets at cost per location, used to show fixed assets on the balance sheet.
// Voids are separate rows so the original asset record stays unchanged.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE fixed_assets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, name text NOT NULL CHECK(length(trim(name)) > 0),
      asset_tag text CHECK(asset_tag IS NULL OR length(trim(asset_tag)) > 0),
      acquired_date date NOT NULL,
      cost numeric(14,2) NOT NULL CHECK(cost > 0),
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE INDEX fixed_assets_location_date ON fixed_assets(location_id, acquired_date);
    CREATE TABLE fixed_asset_voids (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, asset_id uuid NOT NULL UNIQUE,
      reason text NOT NULL CHECK(length(trim(reason)) > 0),
      voided_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,asset_id) REFERENCES fixed_assets(location_id,id)
    );
    CREATE FUNCTION prevent_fixed_asset_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Fixed assets and their voids are immutable'; END $$;
    CREATE TRIGGER fixed_asset_immutable BEFORE UPDATE OR DELETE ON fixed_assets FOR EACH ROW EXECUTE FUNCTION prevent_fixed_asset_changes();
    CREATE TRIGGER fixed_asset_void_immutable BEFORE UPDATE OR DELETE ON fixed_asset_voids FOR EACH ROW EXECUTE FUNCTION prevent_fixed_asset_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE fixed_asset_voids;
    DROP TABLE fixed_assets;
    DROP FUNCTION prevent_fixed_asset_changes();
  `.execute(db);
}
