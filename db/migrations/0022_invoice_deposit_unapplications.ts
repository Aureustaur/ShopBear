import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE invoice_deposit_unapplications (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, application_id uuid NOT NULL, deposit_id uuid NOT NULL, invoice_id uuid NOT NULL,
      amount numeric(14,2) NOT NULL CHECK(amount>0), reason text,
      unapplied_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(organization_id,application_id) REFERENCES invoice_deposit_applications(organization_id,id),
      FOREIGN KEY(location_id,deposit_id) REFERENCES invoice_deposits(location_id,id),
      FOREIGN KEY(location_id,invoice_id) REFERENCES invoices(location_id,id)
    );
    CREATE INDEX invoice_deposit_unapplications_application_idx ON invoice_deposit_unapplications(application_id);
    CREATE INDEX invoice_deposit_unapplications_deposit_idx ON invoice_deposit_unapplications(deposit_id);
    CREATE INDEX invoice_deposit_unapplications_invoice_idx ON invoice_deposit_unapplications(invoice_id);
    CREATE TRIGGER invoice_deposit_unapplication_immutable BEFORE UPDATE OR DELETE ON invoice_deposit_unapplications FOR EACH ROW EXECUTE FUNCTION prevent_invoice_record_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE invoice_deposit_unapplications;`.execute(db);
}
