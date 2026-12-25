import { sql, type Kysely } from 'kysely';

// Append-only owner contributions and draws after a location's opening date.
// Voids are separate rows so the original money record stays unchanged.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE balance_sheet_owner_movements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, movement_date date NOT NULL,
      kind text NOT NULL CHECK(kind IN ('contribution','draw')),
      amount numeric(14,2) NOT NULL CHECK(amount > 0),
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE INDEX balance_sheet_owner_movements_location_date ON balance_sheet_owner_movements(location_id, movement_date);
    CREATE TABLE balance_sheet_owner_movement_voids (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, movement_id uuid NOT NULL UNIQUE,
      reason text NOT NULL CHECK(length(trim(reason)) > 0),
      voided_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,movement_id) REFERENCES balance_sheet_owner_movements(location_id,id)
    );
    CREATE FUNCTION prevent_balance_sheet_owner_movement_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Owner contributions, draws, and their voids are immutable'; END $$;
    CREATE TRIGGER balance_sheet_owner_movement_immutable BEFORE UPDATE OR DELETE ON balance_sheet_owner_movements FOR EACH ROW EXECUTE FUNCTION prevent_balance_sheet_owner_movement_changes();
    CREATE TRIGGER balance_sheet_owner_movement_void_immutable BEFORE UPDATE OR DELETE ON balance_sheet_owner_movement_voids FOR EACH ROW EXECUTE FUNCTION prevent_balance_sheet_owner_movement_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE balance_sheet_owner_movement_voids;
    DROP TABLE balance_sheet_owner_movements;
    DROP FUNCTION prevent_balance_sheet_owner_movement_changes();
  `.execute(db);
}
