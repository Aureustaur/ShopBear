import { sql, type Kysely } from 'kysely';

const methods = "('cash','card','check','bank_transfer','other')";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE invoice_deposit_refunds (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, deposit_id uuid NOT NULL, amount numeric(14,2) NOT NULL CHECK(amount>0),
      method text NOT NULL CHECK(method IN ${sql.raw(methods)}), reference text,
      refunded_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,deposit_id) REFERENCES invoice_deposits(location_id,id)
    );
    CREATE INDEX invoice_deposit_refunds_deposit_idx ON invoice_deposit_refunds(deposit_id);
    CREATE TRIGGER invoice_deposit_refund_immutable BEFORE UPDATE OR DELETE ON invoice_deposit_refunds FOR EACH ROW EXECUTE FUNCTION prevent_invoice_record_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE invoice_deposit_refunds;`.execute(db);
}
