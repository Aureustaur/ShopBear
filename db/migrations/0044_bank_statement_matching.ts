import { sql, type Kysely } from 'kysely';

// Append-only bank statement lines and manual matches to journal entries that touch the bank account.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE bank_statement_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, account_id uuid NOT NULL, line_date date NOT NULL,
      description text NOT NULL CHECK(length(trim(description)) > 0),
      amount numeric(30,2) NOT NULL CHECK(amount <> 0),
      reference text CHECK(reference IS NULL OR length(trim(reference)) > 0),
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id), UNIQUE(location_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY(location_id, account_id) REFERENCES bank_accounts(location_id, id)
    );
    CREATE INDEX bank_statement_lines_account_date ON bank_statement_lines(account_id, line_date);

    CREATE TABLE bank_statement_line_voids (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, line_id uuid NOT NULL UNIQUE,
      reason text NOT NULL CHECK(length(trim(reason)) > 0),
      voided_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY(location_id, line_id) REFERENCES bank_statement_lines(location_id, id)
    );

    CREATE TABLE bank_statement_line_matches (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, line_id uuid NOT NULL, journal_entry_id uuid NOT NULL,
      matched_by uuid REFERENCES users(id), matched_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id), UNIQUE(location_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY(location_id, line_id) REFERENCES bank_statement_lines(location_id, id),
      FOREIGN KEY(location_id, journal_entry_id) REFERENCES journal_entries(location_id, id)
    );
    CREATE INDEX bank_statement_line_matches_line ON bank_statement_line_matches(line_id);
    CREATE INDEX bank_statement_line_matches_entry ON bank_statement_line_matches(journal_entry_id);

    CREATE TABLE bank_statement_line_match_voids (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, match_id uuid NOT NULL UNIQUE,
      reason text NOT NULL CHECK(length(trim(reason)) > 0),
      voided_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY(location_id, match_id) REFERENCES bank_statement_line_matches(location_id, id)
    );

    CREATE FUNCTION guard_bank_statement_line_void() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM 1 FROM bank_statement_lines l
          WHERE l.organization_id=NEW.organization_id AND l.location_id=NEW.location_id AND l.id=NEW.line_id FOR UPDATE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Bank statement line not found'; END IF;
        IF EXISTS (SELECT 1 FROM bank_statement_line_matches m WHERE m.line_id=NEW.line_id
          AND NOT EXISTS (SELECT 1 FROM bank_statement_line_match_voids mv WHERE mv.match_id=m.id)) THEN
          RAISE EXCEPTION 'Unmatch the statement line first';
        END IF;
        RETURN NEW;
      END $$;
    CREATE TRIGGER bank_statement_line_void_guard BEFORE INSERT ON bank_statement_line_voids
      FOR EACH ROW EXECUTE FUNCTION guard_bank_statement_line_void();

    CREATE FUNCTION guard_bank_statement_line_match() RETURNS trigger LANGUAGE plpgsql AS $$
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
    CREATE TRIGGER bank_statement_line_match_guard BEFORE INSERT ON bank_statement_line_matches
      FOR EACH ROW EXECUTE FUNCTION guard_bank_statement_line_match();

    CREATE TRIGGER bank_statement_line_immutable BEFORE UPDATE OR DELETE ON bank_statement_lines
      FOR EACH ROW EXECUTE FUNCTION prevent_bank_changes();
    CREATE TRIGGER bank_statement_line_void_immutable BEFORE UPDATE OR DELETE ON bank_statement_line_voids
      FOR EACH ROW EXECUTE FUNCTION prevent_bank_changes();
    CREATE TRIGGER bank_statement_line_match_immutable BEFORE UPDATE OR DELETE ON bank_statement_line_matches
      FOR EACH ROW EXECUTE FUNCTION prevent_bank_changes();
    CREATE TRIGGER bank_statement_line_match_void_immutable BEFORE UPDATE OR DELETE ON bank_statement_line_match_voids
      FOR EACH ROW EXECUTE FUNCTION prevent_bank_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE bank_statement_line_match_voids;
    DROP TABLE bank_statement_line_matches;
    DROP TABLE bank_statement_line_voids;
    DROP TABLE bank_statement_lines;
    DROP FUNCTION guard_bank_statement_line_match();
    DROP FUNCTION guard_bank_statement_line_void();
  `.execute(db);
}
