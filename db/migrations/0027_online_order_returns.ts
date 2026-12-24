import { sql, type Kysely } from 'kysely';

// A shipped online order can be returned once. The return row records the actor and optional note.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE online_order_returns (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, order_id uuid NOT NULL, note text, restocked boolean NOT NULL DEFAULT true,
      actor_user_id uuid REFERENCES users(id), actor_type text NOT NULL CHECK(actor_type IN ('user','api_key')),
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id), UNIQUE(location_id,id), UNIQUE(order_id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,order_id) REFERENCES online_orders(location_id,id)
    );
    CREATE FUNCTION prevent_online_order_return_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Online order returns are immutable'; END $$;
    CREATE TRIGGER online_order_return_immutable BEFORE UPDATE OR DELETE ON online_order_returns FOR EACH ROW EXECUTE FUNCTION prevent_online_order_return_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE online_order_returns;
    DROP FUNCTION prevent_online_order_return_changes();
  `.execute(db);
}
