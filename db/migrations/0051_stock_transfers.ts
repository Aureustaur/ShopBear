import { sql, type Kysely } from 'kysely';

// Inter-location stock transfers for bulk products: request, send, receive, or cancel.
// Transfer lines, send dispatches, and status history are append-only rows.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE stock_transfers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      from_location_id uuid NOT NULL,
      to_location_id uuid NOT NULL,
      status text NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','in_transit','received','cancelled')),
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      requested_by uuid REFERENCES users(id), requested_at timestamptz NOT NULL DEFAULT now(),
      sent_by uuid REFERENCES users(id), sent_at timestamptz,
      received_by uuid REFERENCES users(id), received_at timestamptz,
      cancelled_by uuid REFERENCES users(id), cancelled_at timestamptz,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CHECK(from_location_id <> to_location_id),
      CHECK(
        (status='requested' AND sent_at IS NULL AND received_at IS NULL AND cancelled_at IS NULL) OR
        (status='in_transit' AND sent_at IS NOT NULL AND received_at IS NULL AND cancelled_at IS NULL) OR
        (status='received' AND sent_at IS NOT NULL AND received_at IS NOT NULL AND cancelled_at IS NULL) OR
        (status='cancelled' AND sent_at IS NULL AND received_at IS NULL AND cancelled_at IS NOT NULL)
      ),
      UNIQUE(organization_id, id),
      FOREIGN KEY(organization_id, from_location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY(organization_id, to_location_id) REFERENCES locations(organization_id, id)
    );
    CREATE INDEX stock_transfers_from_location ON stock_transfers(from_location_id, status);
    CREATE INDEX stock_transfers_to_location ON stock_transfers(to_location_id, status);

    CREATE TABLE stock_transfer_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      transfer_id uuid NOT NULL,
      product_id uuid NOT NULL,
      quantity numeric(14,3) NOT NULL CHECK(quantity > 0),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id), UNIQUE(transfer_id, product_id),
      FOREIGN KEY(organization_id, transfer_id) REFERENCES stock_transfers(organization_id, id),
      FOREIGN KEY(organization_id, product_id) REFERENCES products(organization_id, id)
    );

    CREATE TABLE stock_transfer_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      transfer_id uuid NOT NULL,
      event_type text NOT NULL CHECK(event_type IN ('requested','sent','received','cancelled')),
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      actor_user_id uuid REFERENCES users(id),
      actor_type text NOT NULL DEFAULT 'user' CHECK(actor_type IN ('user','api_key','system')),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id),
      FOREIGN KEY(organization_id, transfer_id) REFERENCES stock_transfers(organization_id, id)
    );
    CREATE INDEX stock_transfer_events_transfer ON stock_transfer_events(transfer_id, sequence);

    CREATE TABLE stock_transfer_dispatches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      transfer_id uuid NOT NULL,
      transfer_line_id uuid NOT NULL UNIQUE,
      product_id uuid NOT NULL,
      quantity numeric(14,3) NOT NULL CHECK(quantity > 0),
      unit_cost numeric(18,6) NOT NULL CHECK(unit_cost >= 0),
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id), UNIQUE(transfer_id, product_id),
      FOREIGN KEY(organization_id, transfer_id) REFERENCES stock_transfers(organization_id, id),
      FOREIGN KEY(organization_id, transfer_line_id) REFERENCES stock_transfer_lines(organization_id, id),
      FOREIGN KEY(organization_id, product_id) REFERENCES products(organization_id, id)
    );

    CREATE FUNCTION prevent_stock_transfer_record_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Stock transfer lines, dispatches, and history are immutable'; END $$;
    CREATE TRIGGER stock_transfer_line_immutable BEFORE UPDATE OR DELETE ON stock_transfer_lines
      FOR EACH ROW EXECUTE FUNCTION prevent_stock_transfer_record_changes();
    CREATE TRIGGER stock_transfer_event_immutable BEFORE UPDATE OR DELETE ON stock_transfer_events
      FOR EACH ROW EXECUTE FUNCTION prevent_stock_transfer_record_changes();
    CREATE TRIGGER stock_transfer_dispatch_immutable BEFORE UPDATE OR DELETE ON stock_transfer_dispatches
      FOR EACH ROW EXECUTE FUNCTION prevent_stock_transfer_record_changes();

    CREATE FUNCTION guard_stock_transfer_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Stock transfers cannot be deleted'; END IF;
        IF NEW.organization_id <> OLD.organization_id OR NEW.from_location_id <> OLD.from_location_id
          OR NEW.to_location_id <> OLD.to_location_id OR NEW.note IS DISTINCT FROM OLD.note
          OR NEW.requested_by IS DISTINCT FROM OLD.requested_by OR NEW.requested_at <> OLD.requested_at THEN
          RAISE EXCEPTION 'Stock transfer details cannot be changed';
        END IF;
        IF NEW.status <> OLD.status AND NOT (
          (OLD.status = 'requested' AND NEW.status IN ('in_transit','cancelled')) OR
          (OLD.status = 'in_transit' AND NEW.status = 'received')
        ) THEN
          RAISE EXCEPTION 'Invalid stock transfer status change';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER stock_transfer_update_guard BEFORE UPDATE OR DELETE ON stock_transfers
      FOR EACH ROW EXECUTE FUNCTION guard_stock_transfer_update();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE stock_transfer_dispatches;
    DROP TABLE stock_transfer_events;
    DROP TABLE stock_transfer_lines;
    DROP TABLE stock_transfers;
    DROP FUNCTION guard_stock_transfer_update();
    DROP FUNCTION prevent_stock_transfer_record_changes();
  `.execute(db);
}
