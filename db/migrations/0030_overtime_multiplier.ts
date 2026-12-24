import { sql, type Kysely } from 'kysely';

// Per-location overtime pay multiplier: overtime minutes count this many times toward pay hours.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE overtime_rules ADD COLUMN overtime_multiplier numeric(4,2) NOT NULL DEFAULT 1.50
    CHECK(overtime_multiplier >= 1 AND overtime_multiplier <= 10);`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE overtime_rules DROP COLUMN overtime_multiplier;`.execute(db);
}
