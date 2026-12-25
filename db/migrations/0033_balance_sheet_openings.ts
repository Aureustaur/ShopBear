import { sql, type Kysely } from 'kysely';

// One opening row per location: manual cash and owner equity amounts at a start date.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE balance_sheet_openings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, as_of date NOT NULL,
      cash_amount numeric(14,2) NOT NULL CHECK(cash_amount >= 0),
      owner_equity_amount numeric(14,2) NOT NULL,
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE balance_sheet_openings;`.execute(db);
}
