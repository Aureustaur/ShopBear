import { sql, type Kysely } from 'kysely';

const categories = "('rent','utilities','insurance','supplies','parts_purchase','fees','other')";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE expenses (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, expense_date date NOT NULL, vendor_id uuid,
      category text NOT NULL CHECK(category IN ${sql.raw(categories)}),
      description text NOT NULL CHECK(length(trim(description))>0),
      amount numeric(14,2) NOT NULL CHECK(amount>0), tax_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK(tax_amount>=0),
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(organization_id,vendor_id) REFERENCES vendors(organization_id,id)
    );
    CREATE INDEX expenses_location_date ON expenses(location_id, expense_date);
    CREATE TABLE expense_voids (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, expense_id uuid NOT NULL UNIQUE, reason text NOT NULL CHECK(length(trim(reason))>0),
      voided_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,expense_id) REFERENCES expenses(location_id,id)
    );
    CREATE FUNCTION prevent_expense_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Expenses and expense voids are immutable'; END $$;
    CREATE TRIGGER expense_immutable BEFORE UPDATE OR DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION prevent_expense_changes();
    CREATE TRIGGER expense_void_immutable BEFORE UPDATE OR DELETE ON expense_voids FOR EACH ROW EXECUTE FUNCTION prevent_expense_changes();
    INSERT INTO permissions(code) VALUES ('expenses.read'),('expenses.write'),('expenses.manage'),('reports.read');
    INSERT INTO role_permissions(role_code,permission_code)
      SELECT role_code, permission_code FROM unnest(ARRAY['SuperAdmin','Manager']) role_code
      CROSS JOIN unnest(ARRAY['expenses.read','expenses.write','expenses.manage','reports.read']) permission_code;
    INSERT INTO role_permissions(role_code,permission_code) VALUES ('Counter','expenses.read'),('Counter','expenses.write');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission_code IN ('expenses.read','expenses.write','expenses.manage','reports.read');
    DELETE FROM permissions WHERE code IN ('expenses.read','expenses.write','expenses.manage','reports.read');
    DROP TABLE expense_voids; DROP TABLE expenses;
    DROP FUNCTION prevent_expense_changes();
  `.execute(db);
}
