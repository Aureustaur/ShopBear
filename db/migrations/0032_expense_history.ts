import { sql, type Kysely } from 'kysely';

// Baselines describe current rows at migration time, not their earlier history.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    LOCK TABLE expenses, expense_voids IN ACCESS EXCLUSIVE MODE;
    CREATE TABLE expense_history (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
      organization_id uuid NOT NULL REFERENCES organizations(id), location_id uuid NOT NULL,
      expense_id uuid NOT NULL,
      event_type text NOT NULL CHECK(event_type IN ('baseline','created','updated','voided')),
      expense_date date NOT NULL, vendor_id uuid,
      category text NOT NULL, description text NOT NULL,
      amount numeric(14,2) NOT NULL, tax_amount numeric(14,2) NOT NULL,
      void_reason text, recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(organization_id,expense_id) REFERENCES expenses(organization_id,id),
      FOREIGN KEY(location_id,expense_id) REFERENCES expenses(location_id,id),
      CHECK((event_type='voided' AND void_reason IS NOT NULL) OR
        (event_type IN ('created','updated') AND void_reason IS NULL) OR event_type='baseline')
    );
    CREATE INDEX expense_history_expense_sequence ON expense_history(organization_id, location_id, expense_id, sequence);

    INSERT INTO expense_history (organization_id, location_id, expense_id, event_type, expense_date,
      vendor_id, category, description, amount, tax_amount, void_reason)
    SELECT e.organization_id, e.location_id, e.id, 'baseline', e.expense_date,
      e.vendor_id, e.category, e.description, e.amount, e.tax_amount, v.reason
    FROM expenses e LEFT JOIN expense_voids v
      ON v.organization_id=e.organization_id AND v.location_id=e.location_id AND v.expense_id=e.id;

    CREATE FUNCTION capture_expense_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO expense_history (organization_id, location_id, expense_id, event_type, expense_date,
          vendor_id, category, description, amount, tax_amount)
        VALUES (NEW.organization_id, NEW.location_id, NEW.id,
          CASE WHEN TG_OP='INSERT' THEN 'created' ELSE 'updated' END, NEW.expense_date,
          NEW.vendor_id, NEW.category, NEW.description, NEW.amount, NEW.tax_amount);
        RETURN NEW;
      END $$;
    CREATE TRIGGER expense_history_snapshot AFTER INSERT OR UPDATE ON expenses
      FOR EACH ROW EXECUTE FUNCTION capture_expense_snapshot();

    CREATE FUNCTION capture_expense_void_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO expense_history (organization_id, location_id, expense_id, event_type, expense_date,
          vendor_id, category, description, amount, tax_amount, void_reason)
        SELECT e.organization_id, e.location_id, e.id, 'voided', e.expense_date,
          e.vendor_id, e.category, e.description, e.amount, e.tax_amount, NEW.reason
        FROM expenses e WHERE e.id=NEW.expense_id AND e.organization_id=NEW.organization_id AND e.location_id=NEW.location_id;
        RETURN NEW;
      END $$;
    CREATE TRIGGER expense_history_void_snapshot AFTER INSERT ON expense_voids
      FOR EACH ROW EXECUTE FUNCTION capture_expense_void_snapshot();

    CREATE FUNCTION prevent_expense_history_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Expense history is immutable'; END $$;
    CREATE TRIGGER expense_history_immutable BEFORE UPDATE OR DELETE ON expense_history
      FOR EACH ROW EXECUTE FUNCTION prevent_expense_history_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TRIGGER expense_history_void_snapshot ON expense_voids;
    DROP TRIGGER expense_history_snapshot ON expenses;
    DROP FUNCTION capture_expense_void_snapshot();
    DROP FUNCTION capture_expense_snapshot();
    DROP TABLE expense_history;
    DROP FUNCTION prevent_expense_history_changes();
  `.execute(db);
}
