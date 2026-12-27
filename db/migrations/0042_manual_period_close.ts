import { sql, type Kysely } from 'kysely';

// A period close locks manual accounting entries through a selected date.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE manual_period_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      sequence bigint GENERATED ALWAYS AS IDENTITY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL,
      event_type text NOT NULL CHECK (event_type IN ('close', 'reopen')),
      closed_through date,
      note text CHECK (note IS NULL OR length(trim(note)) > 0),
      reason text CHECK (reason IS NULL OR length(trim(reason)) > 0),
      entered_by uuid REFERENCES users(id),
      entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(sequence), UNIQUE(organization_id, id), UNIQUE(location_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      CHECK ((event_type = 'close' AND closed_through IS NOT NULL AND reason IS NULL) OR
        (event_type = 'reopen' AND closed_through IS NULL AND note IS NULL AND reason IS NOT NULL))
    );
    CREATE INDEX manual_period_events_location_sequence ON manual_period_events(location_id, sequence DESC);

    CREATE FUNCTION prevent_manual_period_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Manual accounting period events are immutable'; END $$;
    CREATE TRIGGER manual_period_event_immutable BEFORE UPDATE OR DELETE ON manual_period_events
      FOR EACH ROW EXECUTE FUNCTION prevent_manual_period_changes();

    -- Close and reopen writes lock the location row so entry inserts wait and
    -- then see the latest period state.
    CREATE FUNCTION lock_manual_period_location() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM locations WHERE id = NEW.location_id FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Location not found'; END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER manual_period_event_lock BEFORE INSERT ON manual_period_events
      FOR EACH ROW EXECUTE FUNCTION lock_manual_period_location();

    CREATE FUNCTION guard_closed_manual_entry() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE closed date;
      BEGIN
        PERFORM 1 FROM locations WHERE id = NEW.location_id FOR SHARE;
        SELECT CASE WHEN e.event_type = 'close' THEN e.closed_through ELSE NULL END
          INTO closed
          FROM manual_period_events e
          WHERE e.organization_id = NEW.organization_id AND e.location_id = NEW.location_id
          ORDER BY e.sequence DESC LIMIT 1;
        IF closed IS NOT NULL AND NEW.entry_date <= closed THEN
          RAISE EXCEPTION 'Manual entries dated on or before the closed-through date are locked';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER journal_entry_period_close_guard BEFORE INSERT ON journal_entries
      FOR EACH ROW EXECUTE FUNCTION guard_closed_manual_entry();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TRIGGER journal_entry_period_close_guard ON journal_entries;
    DROP FUNCTION guard_closed_manual_entry();
    DROP TABLE manual_period_events;
    DROP FUNCTION lock_manual_period_location();
    DROP FUNCTION prevent_manual_period_changes();
  `.execute(db);
}
