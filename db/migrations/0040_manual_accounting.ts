import { sql, type Kysely } from 'kysely';

// Manual accounting entries are separate from the existing financial reports.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE journal_entries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL,
      entry_date date NOT NULL,
      note text CHECK (note IS NULL OR length(trim(note)) > 0),
      entered_by uuid REFERENCES users(id),
      entered_at timestamptz NOT NULL DEFAULT now(),
      reversal_of uuid UNIQUE,
      reversal_reason text,
      UNIQUE(organization_id, id), UNIQUE(location_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY(location_id, reversal_of) REFERENCES journal_entries(location_id, id),
      CHECK (reversal_of IS DISTINCT FROM id),
      CHECK ((reversal_of IS NULL AND reversal_reason IS NULL) OR
        (reversal_of IS NOT NULL AND reversal_reason IS NOT NULL AND length(trim(reversal_reason)) > 0))
    );
    CREATE INDEX journal_entries_location_date ON journal_entries(location_id, entry_date);

    CREATE TABLE journal_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL,
      entry_id uuid NOT NULL,
      account_code text NOT NULL CHECK (account_code IN (
        'cash', 'bank', 'invoice_receivables', 'inventory', 'fixed_assets',
        'accounts_payable', 'sales_tax_owed', 'customer_deposits', 'store_credit',
        'owner_equity', 'income', 'expenses'
      )),
      debit numeric(14,2) NOT NULL DEFAULT 0,
      credit numeric(14,2) NOT NULL DEFAULT 0,
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY(location_id, entry_id) REFERENCES journal_entries(location_id, id),
      CHECK (debit <> 'NaN'::numeric AND credit <> 'NaN'::numeric AND
        ((debit > 0 AND credit = 0) OR (credit > 0 AND debit = 0)))
    );
    CREATE INDEX journal_lines_entry ON journal_lines(entry_id);

    CREATE FUNCTION prevent_journal_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Accounting entries and lines are immutable'; END $$;
    CREATE TRIGGER journal_entry_immutable BEFORE UPDATE OR DELETE ON journal_entries
      FOR EACH ROW EXECUTE FUNCTION prevent_journal_changes();
    CREATE TRIGGER journal_line_immutable BEFORE UPDATE OR DELETE ON journal_lines
      FOR EACH ROW EXECUTE FUNCTION prevent_journal_changes();

    -- Lines must be inserted with their entry, not added to an already saved entry.
    CREATE FUNCTION guard_journal_line_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = NEW.entry_id
          AND e.location_id = NEW.location_id
          AND e.xmin::text::numeric = mod(pg_current_xact_id()::text::numeric, 4294967296)) THEN
          RAISE EXCEPTION 'Accounting lines must be inserted with their entry';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER journal_line_insert_guard BEFORE INSERT ON journal_lines
      FOR EACH ROW EXECUTE FUNCTION guard_journal_line_insert();

    -- Deferred checks allow the entry and its lines to be inserted in one transaction.
    CREATE FUNCTION check_journal_entry() RETURNS trigger LANGUAGE plpgsql AS $$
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
    CREATE CONSTRAINT TRIGGER journal_entry_balanced AFTER INSERT ON journal_entries
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_entry();
    CREATE CONSTRAINT TRIGGER journal_line_balanced AFTER INSERT ON journal_lines
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_entry();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE journal_lines;
    DROP TABLE journal_entries;
    DROP FUNCTION check_journal_entry();
    DROP FUNCTION guard_journal_line_insert();
    DROP FUNCTION prevent_journal_changes();
  `.execute(db);
}
