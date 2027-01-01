import { sql, type Kysely } from 'kysely';

// Add signed match amounts so one statement line or journal entry can be matched in parts.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE bank_statement_line_matches ADD COLUMN amount numeric(30,2);
    UPDATE bank_statement_line_matches m SET amount = l.amount
      FROM bank_statement_lines l WHERE l.location_id=m.location_id AND l.id=m.line_id;
    ALTER TABLE bank_statement_line_matches ALTER COLUMN amount SET NOT NULL;
    ALTER TABLE bank_statement_line_matches ADD CONSTRAINT bank_statement_line_matches_amount_nonzero CHECK(amount <> 0);

    CREATE OR REPLACE FUNCTION guard_bank_statement_line_match() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE line_amount numeric; bank_amount numeric; matched_line numeric; matched_entry numeric;
      BEGIN
        IF NEW.amount IS NULL OR NEW.amount = 0 THEN
          RAISE EXCEPTION 'Match amount must not be zero';
        END IF;
        SELECT l.amount INTO line_amount FROM bank_statement_lines l
          WHERE l.organization_id=NEW.organization_id AND l.location_id=NEW.location_id AND l.id=NEW.line_id FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Bank statement line not found'; END IF;
        IF EXISTS (SELECT 1 FROM bank_statement_line_voids v WHERE v.line_id=NEW.line_id) THEN
          RAISE EXCEPTION 'Bank statement line is voided';
        END IF;
        SELECT COALESCE(sum(m.amount), 0) INTO matched_line FROM bank_statement_line_matches m
          WHERE m.line_id=NEW.line_id
            AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id);
        IF abs(line_amount) - abs(matched_line) = 0 THEN
          RAISE EXCEPTION 'Bank statement line is already matched';
        END IF;
        IF sign(NEW.amount) <> sign(line_amount) THEN
          RAISE EXCEPTION 'Match amount must have the same direction as the statement line';
        END IF;
        PERFORM 1 FROM journal_entries e
          WHERE e.organization_id=NEW.organization_id AND e.location_id=NEW.location_id AND e.id=NEW.journal_entry_id FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Journal entry not found'; END IF;
        SELECT COALESCE(sum(debit - credit), 0) INTO bank_amount FROM journal_lines
          WHERE entry_id=NEW.journal_entry_id AND account_code='bank';
        IF bank_amount = 0 OR sign(bank_amount) <> sign(line_amount) THEN
          RAISE EXCEPTION 'The statement amount must have the same direction as the bank line on the journal entry';
        END IF;
        SELECT COALESCE(sum(m.amount), 0) INTO matched_entry FROM bank_statement_line_matches m
          WHERE m.journal_entry_id=NEW.journal_entry_id
            AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id);
        IF abs(bank_amount) - abs(matched_entry) = 0 THEN
          RAISE EXCEPTION 'Journal entry is already matched';
        END IF;
        IF abs(NEW.amount) > abs(line_amount - matched_line) THEN
          RAISE EXCEPTION 'Match amount is more than the remaining statement amount';
        END IF;
        IF abs(NEW.amount) > abs(bank_amount - matched_entry) THEN
          RAISE EXCEPTION 'Match amount is more than the remaining bank entry amount';
        END IF;
        RETURN NEW;
      END $$;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION guard_bank_statement_line_match() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE line_amount numeric; bank_amount numeric;
      BEGIN
        SELECT l.amount INTO line_amount FROM bank_statement_lines l
          WHERE l.organization_id=NEW.organization_id AND l.location_id=NEW.location_id AND l.id=NEW.line_id FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Bank statement line not found'; END IF;
        IF EXISTS (SELECT 1 FROM bank_statement_line_voids v WHERE v.line_id=NEW.line_id) THEN
          RAISE EXCEPTION 'Bank statement line is voided';
        END IF;
        PERFORM 1 FROM journal_entries e
          WHERE e.organization_id=NEW.organization_id AND e.location_id=NEW.location_id AND e.id=NEW.journal_entry_id FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Journal entry not found'; END IF;
        SELECT COALESCE(sum(debit - credit), 0) INTO bank_amount FROM journal_lines
          WHERE entry_id=NEW.journal_entry_id AND account_code='bank';
        IF bank_amount = 0 OR bank_amount <> line_amount THEN
          RAISE EXCEPTION 'The statement amount must equal the bank line amount on the journal entry';
        END IF;
        IF EXISTS (SELECT 1 FROM bank_statement_line_matches m WHERE m.line_id=NEW.line_id
          AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id)) THEN
          RAISE EXCEPTION 'Bank statement line is already matched';
        END IF;
        IF EXISTS (SELECT 1 FROM bank_statement_line_matches m WHERE m.journal_entry_id=NEW.journal_entry_id
          AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id)) THEN
          RAISE EXCEPTION 'Journal entry is already matched';
        END IF;
        RETURN NEW;
      END $$;
    ALTER TABLE bank_statement_line_matches DROP CONSTRAINT bank_statement_line_matches_amount_nonzero;
    ALTER TABLE bank_statement_line_matches DROP COLUMN amount;
  `.execute(db);
}
