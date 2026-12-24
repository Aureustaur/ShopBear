import { sql, type Kysely } from 'kysely';

// Active expenses can be edited. Identity fields, deletes, voided rows, and recurring postings stay locked.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE FUNCTION guard_expense_updates() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Expenses cannot be deleted'; END IF;
        IF NEW.id IS DISTINCT FROM OLD.id OR NEW.organization_id IS DISTINCT FROM OLD.organization_id
          OR NEW.location_id IS DISTINCT FROM OLD.location_id OR NEW.created_by IS DISTINCT FROM OLD.created_by
          OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
          RAISE EXCEPTION 'Expense identity fields cannot change';
        END IF;
        IF EXISTS (SELECT 1 FROM expense_voids WHERE organization_id=OLD.organization_id AND expense_id=OLD.id) THEN
          RAISE EXCEPTION 'Voided expenses cannot be changed';
        END IF;
        IF EXISTS (SELECT 1 FROM recurring_expense_postings WHERE organization_id=OLD.organization_id AND expense_id=OLD.id) THEN
          RAISE EXCEPTION 'Recurring expense postings cannot be changed';
        END IF;
        RETURN NEW;
      END $$;
    DROP TRIGGER expense_immutable ON expenses;
    CREATE TRIGGER expense_editable BEFORE UPDATE OR DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION guard_expense_updates();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TRIGGER expense_editable ON expenses;
    CREATE TRIGGER expense_immutable BEFORE UPDATE OR DELETE ON expenses FOR EACH ROW EXECUTE FUNCTION prevent_expense_changes();
    DROP FUNCTION guard_expense_updates();
  `.execute(db);
}
