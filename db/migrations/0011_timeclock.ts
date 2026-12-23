import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE shift_entries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users(id),
      clocked_in_at timestamptz NOT NULL DEFAULT now(), clocked_out_at timestamptz,
      clocked_out_by uuid REFERENCES users(id), clocked_out_reason text, note text,
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id), UNIQUE(location_id,id),
      CHECK(clocked_out_at IS NULL OR clocked_out_at >= clocked_in_at),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE UNIQUE INDEX one_open_shift_per_user ON shift_entries(organization_id, user_id) WHERE clocked_out_at IS NULL;
    CREATE INDEX shift_entries_location_in ON shift_entries(location_id, clocked_in_at);
    CREATE TABLE shift_breaks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, shift_entry_id uuid NOT NULL,
      started_at timestamptz NOT NULL DEFAULT now(), ended_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id), UNIQUE(location_id,id),
      CHECK(ended_at IS NULL OR ended_at >= started_at),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,shift_entry_id) REFERENCES shift_entries(location_id,id)
    );
    CREATE UNIQUE INDEX one_open_break_per_shift ON shift_breaks(shift_entry_id) WHERE ended_at IS NULL;
    CREATE TABLE shift_adjustments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, shift_entry_id uuid NOT NULL,
      minutes integer NOT NULL CHECK(minutes BETWEEN -1440 AND 1440), reason text NOT NULL CHECK(length(trim(reason))>0),
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,shift_entry_id) REFERENCES shift_entries(location_id,id)
    );
    CREATE TABLE job_timers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, work_order_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users(id),
      started_at timestamptz NOT NULL DEFAULT now(), stopped_at timestamptz,
      elapsed_minutes integer CHECK(elapsed_minutes IS NULL OR elapsed_minutes >= 0),
      rounded_minutes integer CHECK(rounded_minutes IS NULL OR rounded_minutes > 0),
      work_order_line_id uuid, note text, created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      CHECK(stopped_at IS NULL OR stopped_at >= started_at),
      CHECK((stopped_at IS NULL AND elapsed_minutes IS NULL AND rounded_minutes IS NULL AND work_order_line_id IS NULL)
        OR (stopped_at IS NOT NULL AND elapsed_minutes IS NOT NULL AND rounded_minutes IS NOT NULL AND work_order_line_id IS NOT NULL)),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,work_order_id) REFERENCES work_orders(location_id,id),
      FOREIGN KEY(organization_id,work_order_line_id) REFERENCES work_order_lines(organization_id,id)
    );
    CREATE UNIQUE INDEX one_running_timer_per_user ON job_timers(organization_id, user_id) WHERE stopped_at IS NULL;
    CREATE INDEX job_timers_work_order ON job_timers(work_order_id, started_at);
    CREATE FUNCTION prevent_shift_entry_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Shift entries cannot be deleted'; END IF;
        IF OLD.clocked_out_at IS NOT NULL THEN RAISE EXCEPTION 'Closed shifts are immutable'; END IF;
        IF NEW.organization_id <> OLD.organization_id OR NEW.location_id <> OLD.location_id OR NEW.user_id <> OLD.user_id
          OR NEW.clocked_in_at <> OLD.clocked_in_at OR NEW.created_at <> OLD.created_at OR NEW.note IS DISTINCT FROM OLD.note THEN
          RAISE EXCEPTION 'Shift start fields are immutable';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER shift_entry_immutable BEFORE UPDATE OR DELETE ON shift_entries FOR EACH ROW EXECUTE FUNCTION prevent_shift_entry_changes();
    CREATE FUNCTION prevent_shift_break_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Shift breaks cannot be deleted'; END IF;
        IF OLD.ended_at IS NOT NULL THEN RAISE EXCEPTION 'Closed breaks are immutable'; END IF;
        IF NEW.organization_id <> OLD.organization_id OR NEW.location_id <> OLD.location_id OR NEW.shift_entry_id <> OLD.shift_entry_id
          OR NEW.started_at <> OLD.started_at OR NEW.created_at <> OLD.created_at THEN
          RAISE EXCEPTION 'Break start fields are immutable';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER shift_break_immutable BEFORE UPDATE OR DELETE ON shift_breaks FOR EACH ROW EXECUTE FUNCTION prevent_shift_break_changes();
    CREATE FUNCTION prevent_shift_adjustment_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Shift adjustments are immutable'; END $$;
    CREATE TRIGGER shift_adjustment_immutable BEFORE UPDATE OR DELETE ON shift_adjustments FOR EACH ROW EXECUTE FUNCTION prevent_shift_adjustment_changes();
    CREATE FUNCTION prevent_stopped_timer_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Job timers cannot be deleted'; END IF;
        IF OLD.stopped_at IS NOT NULL THEN RAISE EXCEPTION 'Stopped job timers are immutable'; END IF;
        IF NEW.organization_id <> OLD.organization_id OR NEW.location_id <> OLD.location_id OR NEW.work_order_id <> OLD.work_order_id
          OR NEW.user_id <> OLD.user_id OR NEW.started_at <> OLD.started_at OR NEW.created_at <> OLD.created_at OR NEW.note IS DISTINCT FROM OLD.note THEN
          RAISE EXCEPTION 'Job timer start fields are immutable';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER job_timer_immutable BEFORE UPDATE OR DELETE ON job_timers FOR EACH ROW EXECUTE FUNCTION prevent_stopped_timer_changes();
    INSERT INTO permissions(code) VALUES ('timeclock.read'),('timeclock.write'),('timeclock.manage');
    INSERT INTO role_permissions(role_code,permission_code)
      SELECT role_code, permission_code FROM unnest(ARRAY['SuperAdmin','Manager']) role_code
      CROSS JOIN unnest(ARRAY['timeclock.read','timeclock.write','timeclock.manage']) permission_code;
    INSERT INTO role_permissions(role_code,permission_code) VALUES
      ('Tech','timeclock.read'),('Tech','timeclock.write'),('Counter','timeclock.read'),('Counter','timeclock.write');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission_code IN ('timeclock.read','timeclock.write','timeclock.manage');
    DELETE FROM permissions WHERE code IN ('timeclock.read','timeclock.write','timeclock.manage');
    DROP TABLE job_timers; DROP TABLE shift_adjustments; DROP TABLE shift_breaks; DROP TABLE shift_entries;
    DROP FUNCTION prevent_stopped_timer_changes(); DROP FUNCTION prevent_shift_adjustment_changes();
    DROP FUNCTION prevent_shift_break_changes(); DROP FUNCTION prevent_shift_entry_changes();
  `.execute(db);
}
