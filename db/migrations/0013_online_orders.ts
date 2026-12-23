import { sql, type Kysely } from 'kysely';

const statuses = "('new','picking','packed','shipped','cancelled')";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE online_orders (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, source text NOT NULL CHECK(length(trim(source))>0),
      external_id text NOT NULL CHECK(length(trim(external_id))>0),
      status text NOT NULL DEFAULT 'new' CHECK(status IN ${sql.raw(statuses)}),
      customer_name text NOT NULL CHECK(length(trim(customer_name))>0),
      currency_code text NOT NULL CHECK(currency_code ~ '^[A-Z]{3}$'),
      total numeric(14,2) NOT NULL CHECK(total>=0),
      received_at timestamptz NOT NULL DEFAULT now(), shipped_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id), UNIQUE(organization_id,source,external_id),
      CHECK((status='shipped') = (shipped_at IS NOT NULL)),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE INDEX online_orders_location_status ON online_orders(location_id, status, received_at);
    CREATE TABLE online_order_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, order_id uuid NOT NULL, line_no integer NOT NULL CHECK(line_no>0),
      product_id uuid NOT NULL, product_name text NOT NULL, product_sku text NOT NULL,
      quantity numeric(14,3) NOT NULL CHECK(quantity>0), unit_price numeric(14,2) NOT NULL CHECK(unit_price>=0),
      line_total numeric(14,2) NOT NULL CHECK(line_total>=0),
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id), UNIQUE(order_id,line_no),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,order_id) REFERENCES online_orders(location_id,id),
      FOREIGN KEY(organization_id,product_id) REFERENCES products(organization_id,id)
    );
    CREATE TABLE online_order_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, order_id uuid NOT NULL, from_status text, to_status text NOT NULL CHECK(to_status IN ${sql.raw(statuses)}),
      actor_user_id uuid REFERENCES users(id), actor_type text NOT NULL CHECK(actor_type IN ('user','api_key','system')),
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,order_id) REFERENCES online_orders(location_id,id)
    );
    CREATE TABLE webhook_receipts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      source text NOT NULL CHECK(length(trim(source))>0), event_id text NOT NULL CHECK(length(trim(event_id))>0),
      order_id uuid, received_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,source,event_id),
      FOREIGN KEY(organization_id,order_id) REFERENCES online_orders(organization_id,id)
    );
    CREATE FUNCTION prevent_online_order_history_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Online order lines and events are immutable'; END $$;
    CREATE TRIGGER online_order_line_immutable BEFORE UPDATE OR DELETE ON online_order_lines FOR EACH ROW EXECUTE FUNCTION prevent_online_order_history_changes();
    CREATE TRIGGER online_order_event_immutable BEFORE UPDATE OR DELETE ON online_order_events FOR EACH ROW EXECUTE FUNCTION prevent_online_order_history_changes();
    INSERT INTO permissions(code) VALUES ('fulfillment.read'),('fulfillment.write');
    INSERT INTO role_permissions(role_code,permission_code)
      SELECT role_code, permission_code FROM unnest(ARRAY['SuperAdmin','Manager']) AS role_code
      CROSS JOIN unnest(ARRAY['fulfillment.read','fulfillment.write']) AS permission_code;
    INSERT INTO role_permissions(role_code,permission_code) VALUES ('Counter','fulfillment.read'),('Counter','fulfillment.write');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission_code IN ('fulfillment.read','fulfillment.write');
    DELETE FROM permissions WHERE code IN ('fulfillment.read','fulfillment.write');
    DROP TABLE webhook_receipts; DROP TABLE online_order_events; DROP TABLE online_order_lines; DROP TABLE online_orders;
    DROP FUNCTION prevent_online_order_history_changes();
  `.execute(db);
}
