import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    -- A deferred entry check closes each entry in the same transaction that
    -- creates it. Existing entries are already closed. This is independent of
    -- transaction IDs, savepoints, and transaction ID reuse after a restore.
    CREATE TABLE journal_closed_entries (
      entry_id uuid PRIMARY KEY REFERENCES journal_entries(id)
    );
    INSERT INTO journal_closed_entries(entry_id) SELECT id FROM journal_entries;
    CREATE TRIGGER journal_closed_immutable BEFORE UPDATE OR DELETE ON journal_closed_entries
      FOR EACH ROW EXECUTE FUNCTION prevent_journal_changes();

    CREATE OR REPLACE FUNCTION guard_journal_line_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        -- Lock before checking closure: a concurrent transaction must wait for
        -- the creator to commit and see its closed marker before inserting.
        PERFORM 1 FROM journal_entries e WHERE e.id = NEW.entry_id
          AND e.location_id = NEW.location_id FOR UPDATE;
        IF NOT FOUND OR EXISTS (SELECT 1 FROM journal_closed_entries WHERE entry_id = NEW.entry_id) THEN
          RAISE EXCEPTION 'Accounting lines must be inserted with their entry';
        END IF;
        RETURN NEW;
      END $$;

    CREATE OR REPLACE FUNCTION check_journal_entry() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE line_count bigint; debit_total numeric; credit_total numeric;
        original_day date; original_reversal uuid;
      BEGIN
        SELECT count(*), COALESCE(sum(debit), 0), COALESCE(sum(credit), 0)
          INTO line_count, debit_total, credit_total FROM journal_lines WHERE entry_id = NEW.id;
        IF line_count < 2 OR debit_total <> credit_total THEN
          RAISE EXCEPTION 'Accounting entries must have at least two lines and equal debits and credits';
        END IF;
        IF NEW.reversal_of IS NOT NULL THEN
          SELECT entry_date, reversal_of INTO original_day, original_reversal
            FROM journal_entries WHERE id = NEW.reversal_of;
          IF original_reversal IS NOT NULL THEN
            RAISE EXCEPTION 'A reversal cannot be reversed';
          END IF;
          IF NEW.entry_date < original_day THEN
            RAISE EXCEPTION 'Reversal date cannot be before the original entry date';
          END IF;
          IF EXISTS (
            (SELECT account_code, debit, credit FROM journal_lines WHERE entry_id = NEW.id
             EXCEPT ALL SELECT account_code, credit, debit FROM journal_lines WHERE entry_id = NEW.reversal_of)
            UNION ALL
            (SELECT account_code, credit, debit FROM journal_lines WHERE entry_id = NEW.reversal_of
             EXCEPT ALL SELECT account_code, debit, credit FROM journal_lines WHERE entry_id = NEW.id)
          ) THEN
            RAISE EXCEPTION 'Reversal lines must swap the original debits and credits';
          END IF;
        END IF;
        INSERT INTO journal_closed_entries(entry_id) VALUES (NEW.id);
        RETURN NULL;
      END $$;
    -- Once the entry check closes it, no more lines can be inserted. The
    -- line-level deferred check is therefore redundant.
    DROP TRIGGER journal_line_balanced ON journal_lines;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION guard_journal_line_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = NEW.entry_id
          AND e.location_id = NEW.location_id
          AND e.xmin::text::numeric = mod(pg_current_xact_id()::text::numeric, 4294967296)) THEN
          RAISE EXCEPTION 'Accounting lines must be inserted with their entry';
        END IF;
        RETURN NEW;
      END $$;
    CREATE OR REPLACE FUNCTION check_journal_entry() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE target_id uuid; line_count bigint; debit_total numeric; credit_total numeric;
        original_id uuid; entry_day date; original_day date;
      BEGIN
        IF TG_TABLE_NAME = 'journal_entries' THEN target_id := NEW.id;
        ELSE target_id := NEW.entry_id; END IF;
        SELECT count(*), COALESCE(sum(debit), 0), COALESCE(sum(credit), 0)
          INTO line_count, debit_total, credit_total FROM journal_lines WHERE entry_id = target_id;
        IF line_count < 2 OR debit_total <> credit_total THEN
          RAISE EXCEPTION 'Accounting entries must have at least two lines and equal debits and credits';
        END IF;
        SELECT reversal_of, entry_date INTO original_id, entry_day FROM journal_entries WHERE id = target_id;
        IF original_id IS NOT NULL THEN
          SELECT entry_date INTO original_day FROM journal_entries WHERE id = original_id;
          IF entry_day < original_day THEN
            RAISE EXCEPTION 'Reversal date cannot be before the original entry date';
          END IF;
          IF EXISTS (
            (SELECT account_code, debit, credit FROM journal_lines WHERE entry_id = target_id
             EXCEPT ALL SELECT account_code, credit, debit FROM journal_lines WHERE entry_id = original_id)
            UNION ALL
            (SELECT account_code, credit, debit FROM journal_lines WHERE entry_id = original_id
             EXCEPT ALL SELECT account_code, debit, credit FROM journal_lines WHERE entry_id = target_id)
          ) THEN
            RAISE EXCEPTION 'Reversal lines must swap the original debits and credits';
          END IF;
        END IF;
        RETURN NULL;
      END $$;
    CREATE CONSTRAINT TRIGGER journal_line_balanced AFTER INSERT ON journal_lines
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_entry();
    DROP TABLE journal_closed_entries;
  `.execute(db);
}
