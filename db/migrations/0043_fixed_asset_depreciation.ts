import { sql, type Kysely } from 'kysely';

// Straight-line depreciation fields and append-only disposal records for fixed assets.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE fixed_assets
      ADD COLUMN useful_life_months integer CHECK(useful_life_months IS NULL OR (useful_life_months BETWEEN 1 AND 600)),
      ADD COLUMN salvage_value numeric(14,2) NOT NULL DEFAULT 0 CHECK(salvage_value >= 0);
    ALTER TABLE fixed_assets
      ADD CONSTRAINT fixed_assets_salvage_less_than_cost CHECK(salvage_value < cost);

    CREATE TABLE fixed_asset_disposals (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, asset_id uuid NOT NULL UNIQUE,
      disposal_date date NOT NULL,
      proceeds numeric(14,2) NOT NULL DEFAULT 0 CHECK(proceeds >= 0),
      reason text NOT NULL CHECK(length(trim(reason)) > 0),
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY(location_id, asset_id) REFERENCES fixed_assets(location_id, id)
    );
    CREATE INDEX fixed_asset_disposals_location ON fixed_asset_disposals(location_id, disposal_date);

    CREATE FUNCTION guard_fixed_asset_disposal() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE acquired date;
      BEGIN
        SELECT a.acquired_date INTO acquired FROM fixed_assets a
          WHERE a.organization_id=NEW.organization_id AND a.location_id=NEW.location_id AND a.id=NEW.asset_id
          FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Fixed asset not found'; END IF;
        IF EXISTS (SELECT 1 FROM fixed_asset_voids v WHERE v.asset_id=NEW.asset_id) THEN
          RAISE EXCEPTION 'Fixed asset is voided';
        END IF;
        IF NEW.disposal_date < acquired THEN
          RAISE EXCEPTION 'Disposal date cannot be before the acquired date';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER fixed_asset_disposal_guard BEFORE INSERT ON fixed_asset_disposals
      FOR EACH ROW EXECUTE FUNCTION guard_fixed_asset_disposal();
    CREATE TRIGGER fixed_asset_disposal_immutable BEFORE UPDATE OR DELETE ON fixed_asset_disposals
      FOR EACH ROW EXECUTE FUNCTION prevent_fixed_asset_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE fixed_asset_disposals;
    DROP FUNCTION guard_fixed_asset_disposal();
    ALTER TABLE fixed_assets
      DROP CONSTRAINT fixed_assets_salvage_less_than_cost,
      DROP COLUMN salvage_value,
      DROP COLUMN useful_life_months;
  `.execute(db);
}
