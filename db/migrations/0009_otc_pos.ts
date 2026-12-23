import { sql, type Kysely } from 'kysely';

const paymentTypes = "('cash','card')";
const dispositions = "('restock','defective')";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE pos_registers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, code citext NOT NULL CHECK(length(trim(code))>0), name text NOT NULL CHECK(length(trim(name))>0),
      is_active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id), UNIQUE(location_id,code),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE TABLE pos_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, register_id uuid NOT NULL, status text NOT NULL CHECK(status IN ('open','closed')),
      opening_cash numeric(14,2) NOT NULL CHECK(opening_cash>=0),
      expected_cash numeric(14,2), counted_cash numeric(14,2) CHECK(counted_cash IS NULL OR counted_cash>=0),
      variance numeric(14,2), opened_by uuid REFERENCES users(id), closed_by uuid REFERENCES users(id),
      opened_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz,
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,register_id) REFERENCES pos_registers(location_id,id),
      CHECK((status='open' AND closed_at IS NULL) OR (status='closed' AND closed_at IS NOT NULL AND counted_cash IS NOT NULL))
    );
    CREATE UNIQUE INDEX one_open_session_per_register ON pos_sessions(register_id) WHERE status='open';
    CREATE TABLE pos_sales (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, session_id uuid NOT NULL, number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
      subtotal numeric(14,2) NOT NULL CHECK(subtotal>=0), tax_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK(tax_amount>=0),
      total numeric(14,2) NOT NULL CHECK(total>=0), change_due numeric(14,2) NOT NULL DEFAULT 0 CHECK(change_due>=0),
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,session_id) REFERENCES pos_sessions(location_id,id)
    );
    CREATE TABLE pos_sale_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, sale_id uuid NOT NULL, product_id uuid NOT NULL, bin_id uuid, inventory_unit_id uuid,
      description text NOT NULL CHECK(length(trim(description))>0), sku text NOT NULL,
      quantity numeric(14,3) NOT NULL CHECK(quantity>0), unit_price numeric(14,4) NOT NULL CHECK(unit_price>=0),
      unit_cost numeric(14,4) NOT NULL CHECK(unit_cost>=0), line_total numeric(14,2) NOT NULL CHECK(line_total>=0),
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id), UNIQUE(location_id,id),
      CHECK(inventory_unit_id IS NULL OR quantity=1),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,sale_id) REFERENCES pos_sales(location_id,id),
      FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id),
      FOREIGN KEY(location_id,bin_id) REFERENCES bins(location_id,id),
      FOREIGN KEY(organization_id,inventory_unit_id) REFERENCES inventory_units(organization_id,id)
    );
    CREATE TABLE pos_payments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, session_id uuid NOT NULL, sale_id uuid, refund_id uuid,
      tender_type text NOT NULL CHECK(tender_type IN ${sql.raw(paymentTypes)}),
      amount numeric(14,2) NOT NULL CHECK(amount>0), card_reference text,
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      CHECK((sale_id IS NULL) <> (refund_id IS NULL)),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,session_id) REFERENCES pos_sessions(location_id,id),
      FOREIGN KEY(location_id,sale_id) REFERENCES pos_sales(location_id,id)
    );
    CREATE TABLE pos_refunds (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, session_id uuid NOT NULL, sale_id uuid NOT NULL, total numeric(14,2) NOT NULL CHECK(total>0),
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,session_id) REFERENCES pos_sessions(location_id,id),
      FOREIGN KEY(location_id,sale_id) REFERENCES pos_sales(location_id,id)
    );
    CREATE TABLE pos_refund_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, refund_id uuid NOT NULL, sale_line_id uuid NOT NULL, product_id uuid NOT NULL,
      quantity numeric(14,3) NOT NULL CHECK(quantity>0), amount numeric(14,2) NOT NULL CHECK(amount>=0),
      disposition text NOT NULL CHECK(disposition IN ${sql.raw(dispositions)}), inventory_unit_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,refund_id) REFERENCES pos_refunds(location_id,id),
      FOREIGN KEY(location_id,sale_line_id) REFERENCES pos_sale_lines(location_id,id),
      FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id),
      FOREIGN KEY(organization_id,inventory_unit_id) REFERENCES inventory_units(organization_id,id)
    );
    CREATE FUNCTION prevent_pos_record_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'POS sales, payments, and refunds are immutable'; END $$;
    CREATE TRIGGER pos_sale_immutable BEFORE UPDATE OR DELETE ON pos_sales FOR EACH ROW EXECUTE FUNCTION prevent_pos_record_changes();
    CREATE TRIGGER pos_sale_line_immutable BEFORE UPDATE OR DELETE ON pos_sale_lines FOR EACH ROW EXECUTE FUNCTION prevent_pos_record_changes();
    CREATE TRIGGER pos_payment_immutable BEFORE UPDATE OR DELETE ON pos_payments FOR EACH ROW EXECUTE FUNCTION prevent_pos_record_changes();
    CREATE TRIGGER pos_refund_immutable BEFORE UPDATE OR DELETE ON pos_refunds FOR EACH ROW EXECUTE FUNCTION prevent_pos_record_changes();
    CREATE TRIGGER pos_refund_line_immutable BEFORE UPDATE OR DELETE ON pos_refund_lines FOR EACH ROW EXECUTE FUNCTION prevent_pos_record_changes();
    INSERT INTO permissions(code) VALUES ('pos.read'),('pos.write'),('pos.registers.manage');
    INSERT INTO role_permissions(role_code,permission_code)
      SELECT role_code, permission_code FROM unnest(ARRAY['SuperAdmin','Manager','Counter']) role_code
      CROSS JOIN unnest(ARRAY['pos.read','pos.write']) permission_code;
    INSERT INTO role_permissions(role_code,permission_code) VALUES ('SuperAdmin','pos.registers.manage'),('Manager','pos.registers.manage'),('Tech','pos.read');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission_code IN ('pos.read','pos.write','pos.registers.manage');
    DELETE FROM permissions WHERE code IN ('pos.read','pos.write','pos.registers.manage');
    DROP TABLE pos_refund_lines; DROP TABLE pos_refunds; DROP TABLE pos_payments; DROP TABLE pos_sale_lines; DROP TABLE pos_sales;
    DROP TABLE pos_sessions; DROP TABLE pos_registers; DROP FUNCTION prevent_pos_record_changes();
  `.execute(db);
}
