import { sql, type Kysely } from 'kysely';

// Source tracking for automatic ledger postings. Manual entries keep the defaults.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE journal_entries
      ADD COLUMN source_type text NOT NULL DEFAULT 'manual',
      ADD COLUMN source_id text,
      ADD COLUMN automatic boolean NOT NULL DEFAULT false;
    ALTER TABLE journal_entries
      ADD CONSTRAINT journal_entries_automatic_source
      CHECK (
        (automatic = false AND source_type = 'manual' AND source_id IS NULL) OR
        (automatic = true AND source_type <> 'manual' AND source_id IS NOT NULL)
      );
    CREATE UNIQUE INDEX journal_entries_automatic_source_unique
      ON journal_entries(organization_id, location_id, source_type, source_id)
      WHERE automatic = true;
    CREATE INDEX journal_entries_source ON journal_entries(location_id, source_type, source_id);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP INDEX journal_entries_source;
    DROP INDEX journal_entries_automatic_source_unique;
    ALTER TABLE journal_entries DROP CONSTRAINT journal_entries_automatic_source;
    ALTER TABLE journal_entries
      DROP COLUMN automatic,
      DROP COLUMN source_id,
      DROP COLUMN source_type;
  `.execute(db);
}
