import { sql, type Kysely } from 'kysely';

// Per-location weekly overtime threshold in minutes. Payroll weeks start Monday in the location timezone.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE overtime_rules (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL,
      weekly_threshold_minutes integer NOT NULL DEFAULT 2400 CHECK(weekly_threshold_minutes BETWEEN 0 AND 10080),
      updated_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE overtime_rules;`.execute(db);
}
