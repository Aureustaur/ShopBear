import { sql, type Kysely } from 'kysely';

// Groups matches from one automatic run so a manager can undo the whole run, and records its optional date window.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE bank_statement_line_match_runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, date_window_days integer CHECK(date_window_days IS NULL OR (date_window_days >= 0 AND date_window_days <= 30)),
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id), UNIQUE(location_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id)
    );
    ALTER TABLE bank_statement_line_matches ADD COLUMN auto_run_id uuid REFERENCES bank_statement_line_match_runs(id);
    CREATE INDEX bank_statement_line_matches_auto_run ON bank_statement_line_matches(auto_run_id);
    CREATE TRIGGER bank_statement_line_match_run_immutable BEFORE UPDATE OR DELETE ON bank_statement_line_match_runs
      FOR EACH ROW EXECUTE FUNCTION prevent_bank_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE bank_statement_line_match_runs;
    ALTER TABLE bank_statement_line_matches DROP COLUMN auto_run_id;
  `.execute(db);
}
