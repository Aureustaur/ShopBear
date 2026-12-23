import { sql, type Kysely } from 'kysely';

const stages = "('estimate','intake','diagnosis','waiting_on_parts','in_progress','quality_check','ready','invoiced_closed')";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE work_orders (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, customer_id uuid NOT NULL, equipment_id uuid,
      number bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
      stage text NOT NULL DEFAULT 'estimate' CHECK (stage IN ${sql.raw(stages)}),
      estimate_at timestamptz, intake_at timestamptz, diagnosis_at timestamptz, waiting_on_parts_at timestamptz,
      in_progress_at timestamptz, quality_check_at timestamptz, ready_at timestamptz, invoiced_closed_at timestamptz,
      created_by uuid REFERENCES users(id), updated_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id), UNIQUE (location_id, id),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY (organization_id, customer_id) REFERENCES customers(organization_id, id),
      FOREIGN KEY (organization_id, equipment_id) REFERENCES customer_assets(organization_id, id)
    );
    CREATE INDEX work_orders_location_stage ON work_orders (location_id, stage);
    CREATE TABLE work_order_stage_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, work_order_id uuid NOT NULL,
      from_stage text CHECK (from_stage IN ${sql.raw(stages)}),
      to_stage text NOT NULL CHECK (to_stage IN ${sql.raw(stages)}),
      actor_user_id uuid REFERENCES users(id), actor_type text NOT NULL CHECK (actor_type IN ('user','api_key')),
      sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE, created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY (location_id, work_order_id) REFERENCES work_orders(location_id, id)
    );
    CREATE INDEX work_order_stage_events_order ON work_order_stage_events (work_order_id, sequence);
    CREATE FUNCTION prevent_work_order_stage_event_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Work order stage events are immutable'; END $$;
    CREATE TRIGGER work_order_stage_event_immutable BEFORE UPDATE OR DELETE ON work_order_stage_events
      FOR EACH ROW EXECUTE FUNCTION prevent_work_order_stage_event_changes();
    CREATE TABLE work_order_notes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, work_order_id uuid NOT NULL, body text NOT NULL CHECK (length(trim(body)) > 0),
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY (location_id, work_order_id) REFERENCES work_orders(location_id, id)
    );
    CREATE FUNCTION prevent_work_order_note_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Work order notes are immutable'; END $$;
    CREATE TRIGGER work_order_note_immutable BEFORE UPDATE OR DELETE ON work_order_notes
      FOR EACH ROW EXECUTE FUNCTION prevent_work_order_note_changes();
    CREATE TABLE work_order_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, work_order_id uuid NOT NULL, product_id uuid, reservation_id uuid REFERENCES stock_reservations(id),
      description text NOT NULL CHECK (length(trim(description)) > 0),
      quantity numeric(14,3) NOT NULL CHECK (quantity > 0), unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0),
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY (location_id, work_order_id) REFERENCES work_orders(location_id, id),
      FOREIGN KEY (organization_id, product_id) REFERENCES products(organization_id, id)
    );
    CREATE TABLE quotes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, customer_id uuid NOT NULL, work_order_id uuid,
      status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','sent','approved','declined','converted')),
      notes text, sent_at timestamptz, approved_at timestamptz, declined_at timestamptz, converted_at timestamptz,
      created_by uuid REFERENCES users(id), updated_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id), UNIQUE (location_id, id),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY (organization_id, customer_id) REFERENCES customers(organization_id, id),
      FOREIGN KEY (location_id, work_order_id) REFERENCES work_orders(location_id, id)
    );
    CREATE TABLE quote_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, quote_id uuid NOT NULL, product_id uuid,
      description text NOT NULL CHECK (length(trim(description)) > 0),
      quantity numeric(14,3) NOT NULL CHECK (quantity > 0), unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0),
      position integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY (location_id, quote_id) REFERENCES quotes(location_id, id) ON DELETE CASCADE,
      FOREIGN KEY (organization_id, product_id) REFERENCES products(organization_id, id)
    );
    CREATE TABLE sales_tasks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, title text NOT NULL CHECK (length(trim(title)) > 0), notes text,
      customer_id uuid, work_order_id uuid, quote_id uuid, assignee_user_id uuid REFERENCES users(id),
      due_at timestamptz NOT NULL, status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
      completed_at timestamptz, completed_by uuid REFERENCES users(id),
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY (organization_id, customer_id) REFERENCES customers(organization_id, id),
      FOREIGN KEY (location_id, work_order_id) REFERENCES work_orders(location_id, id),
      FOREIGN KEY (location_id, quote_id) REFERENCES quotes(location_id, id)
    );
    CREATE INDEX sales_tasks_location_status ON sales_tasks (location_id, status, due_at);
    INSERT INTO permissions(code) VALUES ('work_orders.read'),('work_orders.write'),('work_orders.stage'),
      ('quotes.read'),('quotes.write'),('sales_tasks.read'),('sales_tasks.write');
    INSERT INTO role_permissions(role_code,permission_code)
      SELECT role_code, permission_code FROM unnest(ARRAY['SuperAdmin','Manager']) AS role_code
      CROSS JOIN unnest(ARRAY['work_orders.read','work_orders.write','work_orders.stage','quotes.read','quotes.write','sales_tasks.read','sales_tasks.write']) AS permission_code;
    INSERT INTO role_permissions(role_code,permission_code) VALUES
      ('Tech','work_orders.read'),('Tech','work_orders.stage'),('Tech','quotes.read'),('Tech','sales_tasks.read'),
      ('Counter','work_orders.read'),('Counter','quotes.read'),('Counter','quotes.write'),('Counter','sales_tasks.read'),('Counter','sales_tasks.write');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission_code IN ('work_orders.read','work_orders.write','work_orders.stage','quotes.read','quotes.write','sales_tasks.read','sales_tasks.write');
    DELETE FROM permissions WHERE code IN ('work_orders.read','work_orders.write','work_orders.stage','quotes.read','quotes.write','sales_tasks.read','sales_tasks.write');
    DROP TABLE sales_tasks; DROP TABLE quote_lines; DROP TABLE quotes; DROP TABLE work_order_lines;
    DROP TABLE work_order_notes; DROP FUNCTION prevent_work_order_note_changes();
    DROP TABLE work_order_stage_events; DROP FUNCTION prevent_work_order_stage_event_changes();
    DROP TABLE work_orders;
  `.execute(db);
}
