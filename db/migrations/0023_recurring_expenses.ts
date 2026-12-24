import { sql, type Kysely } from 'kysely';

const categories = "('rent','utilities','insurance','supplies','parts_purchase','fees','other')";
const frequencies = "('weekly','monthly','quarterly','yearly')";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE recurring_expenses (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, vendor_id uuid,
      category text NOT NULL CHECK(category IN ${sql.raw(categories)}),
      description text NOT NULL CHECK(length(trim(description))>0),
      amount numeric(14,2) NOT NULL CHECK(amount>0), tax_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK(tax_amount>=0),
      frequency text NOT NULL CHECK(frequency IN ${sql.raw(frequencies)}),
      next_due_date date NOT NULL, anchor_day smallint NOT NULL CHECK(anchor_day BETWEEN 1 AND 31),
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(organization_id,vendor_id) REFERENCES vendors(organization_id,id)
    );
    CREATE INDEX recurring_expenses_location_due ON recurring_expenses(location_id, is_active, next_due_date);
    CREATE TABLE recurring_expense_postings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, schedule_id uuid NOT NULL, expense_id uuid NOT NULL, due_date date NOT NULL,
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(schedule_id, due_date),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,schedule_id) REFERENCES recurring_expenses(location_id,id),
      FOREIGN KEY(location_id,expense_id) REFERENCES expenses(location_id,id)
    );
    CREATE INDEX recurring_expense_postings_expense_idx ON recurring_expense_postings(expense_id);
    CREATE TRIGGER recurring_expense_posting_immutable BEFORE UPDATE OR DELETE ON recurring_expense_postings FOR EACH ROW EXECUTE FUNCTION prevent_expense_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE recurring_expense_postings; DROP TABLE recurring_expenses;`.execute(db);
}
