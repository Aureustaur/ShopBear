import { sql, type Kysely } from 'kysely';

// Marks exchange-rate sources so optional feed imports sit beside manual rates.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE currency_exchange_rates
      ADD COLUMN source text NOT NULL DEFAULT 'manual' CHECK(source IN ('manual', 'feed')),
      ADD COLUMN source_name text CHECK(source_name IS NULL OR (length(trim(source_name)) > 0 AND length(source_name) <= 200));
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE currency_exchange_rates
      DROP COLUMN source_name,
      DROP COLUMN source;
  `.execute(db);
}
