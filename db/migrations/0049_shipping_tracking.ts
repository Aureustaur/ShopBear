import { sql, type Kysely } from 'kysely';

// One immutable shipment record with carrier and tracking details per shipped online order.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE online_order_shipments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL,
      order_id uuid NOT NULL UNIQUE,
      carrier text NOT NULL CHECK(length(trim(carrier)) > 0),
      tracking_number text NOT NULL CHECK(length(trim(tracking_number)) > 0),
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      actor_user_id uuid REFERENCES users(id),
      actor_type text NOT NULL CHECK(actor_type IN ('user','api_key')),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id), UNIQUE(location_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY(location_id, order_id) REFERENCES online_orders(location_id, id)
    );
    CREATE FUNCTION prevent_online_order_shipment_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Online order shipments are immutable'; END $$;
    CREATE TRIGGER online_order_shipment_immutable BEFORE UPDATE OR DELETE ON online_order_shipments
      FOR EACH ROW EXECUTE FUNCTION prevent_online_order_shipment_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE online_order_shipments;
    DROP FUNCTION prevent_online_order_shipment_changes();
  `.execute(db);
}
