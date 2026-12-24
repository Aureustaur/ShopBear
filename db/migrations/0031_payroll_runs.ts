import { sql, type Kysely } from 'kysely';

// Payroll runs snapshot each user's minutes and pay hours for a closed date range at one location.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE payroll_runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, from_date date NOT NULL, to_date date NOT NULL,
      weekly_threshold_minutes integer NOT NULL CHECK(weekly_threshold_minutes >= 0),
      overtime_multiplier numeric(4,2) NOT NULL CHECK(overtime_multiplier >= 1 AND overtime_multiplier <= 10),
      shift_count integer NOT NULL CHECK(shift_count >= 0), employee_count integer NOT NULL CHECK(employee_count >= 0),
      regular_minutes integer NOT NULL CHECK(regular_minutes >= 0), overtime_minutes integer NOT NULL CHECK(overtime_minutes >= 0),
      pay_hours numeric(12,2) NOT NULL CHECK(pay_hours >= 0),
      note text, processed_by uuid REFERENCES users(id), processed_at timestamptz NOT NULL DEFAULT now(),
      CHECK(to_date >= from_date), UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE TABLE payroll_run_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, payroll_run_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES users(id),
      user_name text NOT NULL, shift_count integer NOT NULL CHECK(shift_count >= 0),
      regular_minutes integer NOT NULL CHECK(regular_minutes >= 0), overtime_minutes integer NOT NULL CHECK(overtime_minutes >= 0),
      pay_hours numeric(12,2) NOT NULL CHECK(pay_hours >= 0),
      UNIQUE(organization_id,id), UNIQUE(location_id,id), UNIQUE(payroll_run_id,user_id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(organization_id,payroll_run_id) REFERENCES payroll_runs(organization_id,id) ON DELETE CASCADE
    );
    CREATE INDEX payroll_runs_location_range ON payroll_runs(location_id, from_date, to_date);
    CREATE INDEX payroll_run_lines_run ON payroll_run_lines(payroll_run_id, user_name);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE payroll_run_lines; DROP TABLE payroll_runs;`.execute(db);
}
