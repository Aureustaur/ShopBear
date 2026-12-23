import { sql, type Kysely } from 'kysely';

const poStatuses = "('draft','ordered','partial','received','cancelled')";
const dispositions = "('good','damaged','quarantine')";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE vendors (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      name citext NOT NULL CHECK(length(trim(name))>0), contact_name text, email text, phone text, notes text,
      archived_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(organization_id,name)
    );
    CREATE TABLE vendor_products (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      vendor_id uuid NOT NULL, product_id uuid NOT NULL, vendor_sku text CHECK(vendor_sku IS NULL OR length(trim(vendor_sku))>0),
      unit_cost numeric(14,4) NOT NULL DEFAULT 0 CHECK(unit_cost>=0), lead_time_days integer NOT NULL DEFAULT 0 CHECK(lead_time_days>=0),
      min_qty numeric(14,3) CHECK(min_qty IS NULL OR min_qty>=0), max_qty numeric(14,3) CHECK(max_qty IS NULL OR max_qty>=0),
      is_preferred boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK(min_qty IS NULL OR max_qty IS NULL OR max_qty>=min_qty),
      UNIQUE(organization_id,id), UNIQUE(organization_id,vendor_id,product_id),
      FOREIGN KEY(organization_id,vendor_id) REFERENCES vendors(organization_id,id),
      FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id)
    );
    CREATE UNIQUE INDEX one_preferred_vendor_product ON vendor_products(organization_id,product_id) WHERE is_preferred;
    CREATE TABLE purchase_orders (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, vendor_id uuid NOT NULL, number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
      status text NOT NULL DEFAULT 'draft' CHECK(status IN ${sql.raw(poStatuses)}), notes text,
      subtotal numeric(14,2) NOT NULL DEFAULT 0 CHECK(subtotal>=0), total numeric(14,2) NOT NULL DEFAULT 0 CHECK(total>=0),
      ordered_at timestamptz, expected_at timestamptz, received_at timestamptz, cancelled_at timestamptz,
      created_by uuid REFERENCES users(id), updated_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(organization_id,vendor_id) REFERENCES vendors(organization_id,id)
    );
    CREATE INDEX purchase_orders_location_status ON purchase_orders(location_id,status);
    CREATE TABLE purchase_order_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, purchase_order_id uuid NOT NULL, product_id uuid NOT NULL,
      description text NOT NULL CHECK(length(trim(description))>0), vendor_sku text,
      quantity_ordered numeric(14,3) NOT NULL CHECK(quantity_ordered>0),
      quantity_received numeric(14,3) NOT NULL DEFAULT 0 CHECK(quantity_received>=0),
      quantity_damaged numeric(14,3) NOT NULL DEFAULT 0 CHECK(quantity_damaged>=0),
      quantity_quarantine numeric(14,3) NOT NULL DEFAULT 0 CHECK(quantity_quarantine>=0),
      unit_cost numeric(14,4) NOT NULL CHECK(unit_cost>=0), bin_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK(quantity_received+quantity_damaged+quantity_quarantine<=quantity_ordered),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,purchase_order_id) REFERENCES purchase_orders(location_id,id),
      FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id),
      FOREIGN KEY(location_id,bin_id) REFERENCES bins(location_id,id)
    );
    CREATE TABLE goods_receipts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, purchase_order_id uuid NOT NULL, number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
      notes text, received_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,purchase_order_id) REFERENCES purchase_orders(location_id,id)
    );
    CREATE TABLE goods_receipt_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, goods_receipt_id uuid NOT NULL, purchase_order_line_id uuid NOT NULL, product_id uuid NOT NULL,
      disposition text NOT NULL CHECK(disposition IN ${sql.raw(dispositions)}),
      quantity numeric(14,3) NOT NULL CHECK(quantity>0), unit_cost numeric(14,4) NOT NULL CHECK(unit_cost>=0),
      bin_id uuid, serial_number text, inventory_unit_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,goods_receipt_id) REFERENCES goods_receipts(location_id,id),
      FOREIGN KEY(location_id,purchase_order_line_id) REFERENCES purchase_order_lines(location_id,id),
      FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id),
      FOREIGN KEY(location_id,bin_id) REFERENCES bins(location_id,id),
      FOREIGN KEY(organization_id,inventory_unit_id) REFERENCES inventory_units(organization_id,id)
    );
    CREATE FUNCTION prevent_goods_receipt_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Goods receipts are immutable'; END $$;
    CREATE TRIGGER goods_receipt_immutable BEFORE UPDATE OR DELETE ON goods_receipts FOR EACH ROW EXECUTE FUNCTION prevent_goods_receipt_changes();
    CREATE TRIGGER goods_receipt_line_immutable BEFORE UPDATE OR DELETE ON goods_receipt_lines FOR EACH ROW EXECUTE FUNCTION prevent_goods_receipt_changes();
    INSERT INTO permissions(code) VALUES ('procurement.read'),('procurement.write'),('procurement.receive');
    INSERT INTO role_permissions(role_code,permission_code)
      SELECT role_code, permission_code FROM unnest(ARRAY['SuperAdmin','Manager']) role_code
      CROSS JOIN unnest(ARRAY['procurement.read','procurement.write','procurement.receive']) permission_code;
    INSERT INTO role_permissions(role_code,permission_code) VALUES
      ('Tech','procurement.read'),('Tech','procurement.receive'),('Counter','procurement.read');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission_code IN ('procurement.read','procurement.write','procurement.receive');
    DELETE FROM permissions WHERE code IN ('procurement.read','procurement.write','procurement.receive');
    DROP TABLE goods_receipt_lines; DROP TABLE goods_receipts; DROP FUNCTION prevent_goods_receipt_changes();
    DROP TABLE purchase_order_lines; DROP TABLE purchase_orders; DROP TABLE vendor_products; DROP TABLE vendors;
  `.execute(db);
}
