import { sql, type Kysely } from 'kysely';

// Append-only vendor bills owed per location, with payments recorded against one bill, used to show accounts payable.
// Voids are separate rows so the original money records stay unchanged.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE vendor_bills (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, vendor_id uuid NOT NULL, bill_date date NOT NULL,
      due_date date CHECK(due_date IS NULL OR due_date >= bill_date),
      bill_number text CHECK(bill_number IS NULL OR length(trim(bill_number)) > 0),
      amount numeric(14,2) NOT NULL CHECK(amount > 0),
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(organization_id,vendor_id) REFERENCES vendors(organization_id,id)
    );
    CREATE INDEX vendor_bills_location_date ON vendor_bills(location_id, bill_date);
    CREATE TABLE vendor_bill_voids (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, bill_id uuid NOT NULL UNIQUE,
      reason text NOT NULL CHECK(length(trim(reason)) > 0),
      voided_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,bill_id) REFERENCES vendor_bills(location_id,id)
    );
    CREATE TABLE vendor_bill_payments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, bill_id uuid NOT NULL, payment_date date NOT NULL,
      amount numeric(14,2) NOT NULL CHECK(amount > 0),
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,bill_id) REFERENCES vendor_bills(location_id,id)
    );
    CREATE INDEX vendor_bill_payments_location_date ON vendor_bill_payments(location_id, payment_date);
    CREATE INDEX vendor_bill_payments_bill ON vendor_bill_payments(bill_id);
    CREATE TABLE vendor_bill_payment_voids (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, payment_id uuid NOT NULL UNIQUE,
      reason text NOT NULL CHECK(length(trim(reason)) > 0),
      voided_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,payment_id) REFERENCES vendor_bill_payments(location_id,id)
    );
    CREATE FUNCTION prevent_vendor_bill_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Vendor bills and their payments and voids are immutable'; END $$;
    CREATE TRIGGER vendor_bill_immutable BEFORE UPDATE OR DELETE ON vendor_bills FOR EACH ROW EXECUTE FUNCTION prevent_vendor_bill_changes();
    CREATE TRIGGER vendor_bill_void_immutable BEFORE UPDATE OR DELETE ON vendor_bill_voids FOR EACH ROW EXECUTE FUNCTION prevent_vendor_bill_changes();
    CREATE TRIGGER vendor_bill_payment_immutable BEFORE UPDATE OR DELETE ON vendor_bill_payments FOR EACH ROW EXECUTE FUNCTION prevent_vendor_bill_changes();
    CREATE TRIGGER vendor_bill_payment_void_immutable BEFORE UPDATE OR DELETE ON vendor_bill_payment_voids FOR EACH ROW EXECUTE FUNCTION prevent_vendor_bill_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE vendor_bill_payment_voids;
    DROP TABLE vendor_bill_payments;
    DROP TABLE vendor_bill_voids;
    DROP TABLE vendor_bills;
    DROP FUNCTION prevent_vendor_bill_changes();
  `.execute(db);
}
