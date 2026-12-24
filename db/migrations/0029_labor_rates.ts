import { sql, type Kysely } from 'kysely';

// Billable hourly rates per location: one default row (user_id null) and optional per-user rows.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE labor_rates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, user_id uuid REFERENCES users(id),
      hourly_rate numeric(12,2) NOT NULL CHECK(hourly_rate >= 0),
      updated_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id), UNIQUE NULLS NOT DISTINCT (location_id,user_id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE labor_rates;`.execute(db);
}
