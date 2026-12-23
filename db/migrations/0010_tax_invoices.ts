import { sql, type Kysely } from 'kysely';

const productTypes = "('part_bulk','part_serialized','service','non_inventory')";
const levels = "('state','county','city')";
const methods = "('cash','card','check','bank_transfer','other')";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE locations ADD COLUMN county text;
    CREATE TABLE tax_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, jurisdiction_level text NOT NULL CHECK(jurisdiction_level IN ${sql.raw(levels)}),
      jurisdiction_name text NOT NULL CHECK(length(trim(jurisdiction_name))>0),
      rate numeric(9,6) NOT NULL CHECK(rate>=0 AND rate<=1),
      effective_from date NOT NULL, effective_to date,
      is_active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      CHECK(effective_to IS NULL OR effective_to>=effective_from),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE TABLE tax_item_taxability (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, product_type text NOT NULL CHECK(product_type IN ${sql.raw(productTypes)}),
      taxable boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(location_id,product_type),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE TABLE invoices (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, customer_id uuid, number bigint NOT NULL CHECK(number>0),
      customer_name text NOT NULL CHECK(length(trim(customer_name))>0), customer_tax_exempt boolean NOT NULL,
      location_name text NOT NULL CHECK(length(trim(location_name))>0),
      location_jurisdiction jsonb NOT NULL DEFAULT '{}'::jsonb,
      subtotal numeric(14,2) NOT NULL CHECK(subtotal>=0), tax_total numeric(14,2) NOT NULL CHECK(tax_total>=0),
      total numeric(14,2) NOT NULL CHECK(total>=0),
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id), UNIQUE(location_id,number),
      CHECK(total=subtotal+tax_total),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(organization_id,customer_id) REFERENCES customers(organization_id,id)
    );
    CREATE TABLE invoice_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, invoice_id uuid NOT NULL, line_no integer NOT NULL CHECK(line_no>0), product_id uuid, product_type text NOT NULL CHECK(product_type IN ${sql.raw(productTypes)}),
      description text NOT NULL CHECK(length(trim(description))>0),
      quantity numeric(14,3) NOT NULL CHECK(quantity>0), unit_price numeric(14,4) NOT NULL CHECK(unit_price>=0),
      unit_cost numeric(14,4) CHECK(unit_cost IS NULL OR unit_cost>=0),
      line_subtotal numeric(14,2) NOT NULL CHECK(line_subtotal>=0), taxable boolean NOT NULL,
      tax_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK(tax_amount>=0),
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id), UNIQUE(location_id,id), UNIQUE(invoice_id,line_no),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,invoice_id) REFERENCES invoices(location_id,id),
      FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id)
    );
    CREATE TABLE invoice_tax_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, invoice_id uuid NOT NULL, jurisdiction_level text NOT NULL CHECK(jurisdiction_level IN ${sql.raw(levels)}),
      jurisdiction_name text NOT NULL CHECK(length(trim(jurisdiction_name))>0), rate numeric(9,6) NOT NULL CHECK(rate>=0 AND rate<=1),
      taxable_amount numeric(14,2) NOT NULL CHECK(taxable_amount>=0), tax_amount numeric(14,2) NOT NULL CHECK(tax_amount>=0),
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,invoice_id) REFERENCES invoices(location_id,id)
    );
    CREATE TABLE invoice_payments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, invoice_id uuid NOT NULL, amount numeric(14,2) NOT NULL CHECK(amount>0),
      method text NOT NULL CHECK(method IN ${sql.raw(methods)}), reference text,
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,invoice_id) REFERENCES invoices(location_id,id)
    );
    CREATE TABLE invoice_voids (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, invoice_id uuid NOT NULL UNIQUE, reason text,
      voided_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,invoice_id) REFERENCES invoices(location_id,id)
    );
    CREATE FUNCTION prevent_invoice_record_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Invoices, invoice lines, payments, and voids are immutable'; END $$;
    CREATE TRIGGER invoice_immutable BEFORE UPDATE OR DELETE ON invoices FOR EACH ROW EXECUTE FUNCTION prevent_invoice_record_changes();
    CREATE TRIGGER invoice_line_immutable BEFORE UPDATE OR DELETE ON invoice_lines FOR EACH ROW EXECUTE FUNCTION prevent_invoice_record_changes();
    CREATE TRIGGER invoice_tax_line_immutable BEFORE UPDATE OR DELETE ON invoice_tax_lines FOR EACH ROW EXECUTE FUNCTION prevent_invoice_record_changes();
    CREATE TRIGGER invoice_payment_immutable BEFORE UPDATE OR DELETE ON invoice_payments FOR EACH ROW EXECUTE FUNCTION prevent_invoice_record_changes();
    CREATE TRIGGER invoice_void_immutable BEFORE UPDATE OR DELETE ON invoice_voids FOR EACH ROW EXECUTE FUNCTION prevent_invoice_record_changes();
    INSERT INTO permissions(code) VALUES ('invoices.read'),('invoices.write'),('tax.manage');
    INSERT INTO role_permissions(role_code,permission_code)
      SELECT role_code, permission_code FROM unnest(ARRAY['SuperAdmin','Manager']) role_code
      CROSS JOIN unnest(ARRAY['invoices.read','invoices.write','tax.manage']) permission_code;
    INSERT INTO role_permissions(role_code,permission_code) VALUES ('Counter','invoices.read'),('Counter','invoices.write'),('Tech','invoices.read');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission_code IN ('invoices.read','invoices.write','tax.manage');
    DELETE FROM permissions WHERE code IN ('invoices.read','invoices.write','tax.manage');
    DROP TABLE invoice_voids; DROP TABLE invoice_payments; DROP TABLE invoice_tax_lines; DROP TABLE invoice_lines; DROP TABLE invoices;
    DROP TABLE tax_item_taxability; DROP TABLE tax_rules;
    DROP FUNCTION prevent_invoice_record_changes();
    ALTER TABLE locations DROP COLUMN county;
  `.execute(db);
}
