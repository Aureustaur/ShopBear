import { sql, type Kysely } from 'kysely';

// Append-only sales tax remittances paid to each tax authority, used to show sales tax owed.
// Voids are separate rows so the original money record stays unchanged.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE sales_tax_remittances (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, remittance_date date NOT NULL,
      jurisdiction_level text NOT NULL CHECK(jurisdiction_level IN ('state','county','city')),
      jurisdiction_name text NOT NULL CHECK(length(trim(jurisdiction_name)) > 0),
      amount numeric(14,2) NOT NULL CHECK(amount > 0),
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE INDEX sales_tax_remittances_location_date ON sales_tax_remittances(location_id, remittance_date);
    CREATE TABLE sales_tax_remittance_voids (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, remittance_id uuid NOT NULL UNIQUE,
      reason text NOT NULL CHECK(length(trim(reason)) > 0),
      voided_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,remittance_id) REFERENCES sales_tax_remittances(location_id,id)
    );
    CREATE FUNCTION prevent_sales_tax_remittance_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Sales tax remittances and their voids are immutable'; END $$;
    CREATE TRIGGER sales_tax_remittance_immutable BEFORE UPDATE OR DELETE ON sales_tax_remittances FOR EACH ROW EXECUTE FUNCTION prevent_sales_tax_remittance_changes();
    CREATE TRIGGER sales_tax_remittance_void_immutable BEFORE UPDATE OR DELETE ON sales_tax_remittance_voids FOR EACH ROW EXECUTE FUNCTION prevent_sales_tax_remittance_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE sales_tax_remittance_voids;
    DROP TABLE sales_tax_remittances;
    DROP FUNCTION prevent_sales_tax_remittance_changes();
  `.execute(db);
}
