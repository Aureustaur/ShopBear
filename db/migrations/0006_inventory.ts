import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE products (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      sku citext NOT NULL, name text NOT NULL CHECK(length(trim(name))>0), description text,
      product_type text NOT NULL CHECK(product_type IN ('part_bulk','part_serialized','service','non_inventory')),
      unit_of_measure text NOT NULL DEFAULT 'each', default_sale_price numeric(14,2) NOT NULL DEFAULT 0 CHECK(default_sale_price>=0),
      default_cost numeric(14,4) NOT NULL DEFAULT 0 CHECK(default_cost>=0), archived_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(organization_id,sku)
    );
    CREATE TABLE product_barcodes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      product_id uuid NOT NULL, barcode text NOT NULL CHECK(length(trim(barcode))>0),
      FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id), UNIQUE(organization_id,barcode)
    );
    CREATE TABLE bins (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id), location_id uuid NOT NULL,
      code citext NOT NULL, name text NOT NULL, archived_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id), UNIQUE(location_id,code),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE TABLE stock_levels (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id), location_id uuid NOT NULL,
      product_id uuid NOT NULL, bin_id uuid, quantity_on_hand numeric(14,3) NOT NULL DEFAULT 0 CHECK(quantity_on_hand>=0), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE NULLS NOT DISTINCT(location_id,product_id,bin_id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id), FOREIGN KEY(location_id,bin_id) REFERENCES bins(location_id,id)
    );
    CREATE TABLE inventory_costs (
      organization_id uuid NOT NULL REFERENCES organizations(id), location_id uuid NOT NULL, product_id uuid NOT NULL,
      average_cost numeric(18,6) NOT NULL DEFAULT 0 CHECK(average_cost>=0), PRIMARY KEY(location_id,product_id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id), FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id)
    );
    CREATE TABLE inventory_units (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id), location_id uuid NOT NULL,
      product_id uuid NOT NULL, bin_id uuid, serial_number text NOT NULL CHECK(length(trim(serial_number))>0),
      status text NOT NULL CHECK(status IN ('in_stock','reserved','sold','defective','quarantine','in_transit','returned')),
      unit_cost numeric(18,6) NOT NULL CHECK(unit_cost>=0), received_at timestamptz NOT NULL DEFAULT now(), received_by uuid REFERENCES users(id),
      UNIQUE(organization_id,id), UNIQUE(organization_id,product_id,serial_number),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id), FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id),
      FOREIGN KEY(location_id,bin_id) REFERENCES bins(location_id,id)
    );
    CREATE TABLE stock_reservations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id), location_id uuid NOT NULL,
      product_id uuid NOT NULL, bin_id uuid, inventory_unit_id uuid, quantity numeric(14,3) NOT NULL CHECK(quantity>0),
      reference_type text NOT NULL, reference_id text NOT NULL, status text NOT NULL DEFAULT 'active' CHECK(status IN ('active','released','consumed')),
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id), FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id),
      FOREIGN KEY(location_id,bin_id) REFERENCES bins(location_id,id), FOREIGN KEY(organization_id,inventory_unit_id) REFERENCES inventory_units(organization_id,id)
    );
    CREATE UNIQUE INDEX one_active_unit_reservation ON stock_reservations(inventory_unit_id) WHERE inventory_unit_id IS NOT NULL AND status='active';
    CREATE TABLE inventory_movements (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id), location_id uuid NOT NULL,
      product_id uuid NOT NULL, bin_id uuid, inventory_unit_id uuid, movement_type text NOT NULL,
      quantity_delta numeric(14,3) NOT NULL CHECK(quantity_delta<>0), unit_cost numeric(18,6) NOT NULL CHECK(unit_cost>=0),
      source_unit_cost numeric(18,6) CHECK(source_unit_cost>=0), sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
      CHECK ((quantity_delta > 0 AND source_unit_cost IS NOT NULL) OR (quantity_delta < 0 AND source_unit_cost IS NULL)),
      reference_type text, reference_id text, reason text, created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id), FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id),
      FOREIGN KEY(location_id,bin_id) REFERENCES bins(location_id,id), FOREIGN KEY(organization_id,inventory_unit_id) REFERENCES inventory_units(organization_id,id)
    );
    CREATE FUNCTION prevent_inventory_movement_changes() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Inventory movements are immutable'; END $$;
    CREATE TRIGGER inventory_movement_immutable BEFORE UPDATE OR DELETE ON inventory_movements FOR EACH ROW EXECUTE FUNCTION prevent_inventory_movement_changes();
    INSERT INTO permissions(code) VALUES ('inventory.read'),('inventory.write'),('inventory.adjust');
    INSERT INTO role_permissions(role_code,permission_code)
      SELECT role_code,permission_code FROM unnest(ARRAY['SuperAdmin','Manager']) role_code CROSS JOIN unnest(ARRAY['inventory.read','inventory.write','inventory.adjust']) permission_code;
    INSERT INTO role_permissions(role_code,permission_code) VALUES ('Tech','inventory.read'),('Counter','inventory.read');
  `.execute(db);
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission_code IN ('inventory.read','inventory.write','inventory.adjust');
    DELETE FROM permissions WHERE code IN ('inventory.read','inventory.write','inventory.adjust');
    DROP TABLE inventory_movements; DROP FUNCTION prevent_inventory_movement_changes(); DROP TABLE stock_reservations;
    DROP TABLE inventory_units; DROP TABLE inventory_costs; DROP TABLE stock_levels; DROP TABLE bins; DROP TABLE product_barcodes; DROP TABLE products;
  `.execute(db);
}
