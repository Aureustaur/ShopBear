import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE expense_receipts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL,
      expense_id uuid NOT NULL,
      media_asset_id uuid NOT NULL UNIQUE,
      uploaded_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,expense_id) REFERENCES expenses(location_id,id),
      FOREIGN KEY(organization_id,media_asset_id) REFERENCES media_assets(organization_id,id)
    );
    CREATE INDEX expense_receipts_expense ON expense_receipts (organization_id, expense_id, created_at, id);
    CREATE FUNCTION prevent_expense_receipt_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Expense receipts are immutable'; END $$;
    CREATE TRIGGER expense_receipt_immutable BEFORE UPDATE OR DELETE ON expense_receipts FOR EACH ROW EXECUTE FUNCTION prevent_expense_receipt_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE expense_receipts;
    DROP FUNCTION prevent_expense_receipt_changes();
  `.execute(db);
}
