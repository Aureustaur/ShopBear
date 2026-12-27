import { sql, type Kysely } from 'kysely';

// Append-only bank accounts per location and hand-entered statement balances, used to show bank balances on the balance sheet.
// Voids are separate rows so the original records stay unchanged.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE bank_accounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, name text NOT NULL CHECK(length(trim(name)) > 0),
      account_reference text CHECK(account_reference IS NULL OR length(trim(account_reference)) > 0),
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE INDEX bank_accounts_location ON bank_accounts(location_id);
    CREATE TABLE bank_account_voids (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, account_id uuid NOT NULL UNIQUE,
      reason text NOT NULL CHECK(length(trim(reason)) > 0),
      voided_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,account_id) REFERENCES bank_accounts(location_id,id)
    );
    CREATE TABLE bank_reconciliations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, account_id uuid NOT NULL, reconciliation_date date NOT NULL,
      statement_balance numeric(14,2) NOT NULL,
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,account_id) REFERENCES bank_accounts(location_id,id)
    );
    CREATE INDEX bank_reconciliations_account_date ON bank_reconciliations(account_id, reconciliation_date);
    CREATE TABLE bank_reconciliation_voids (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, reconciliation_id uuid NOT NULL UNIQUE,
      reason text NOT NULL CHECK(length(trim(reason)) > 0),
      voided_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,reconciliation_id) REFERENCES bank_reconciliations(location_id,id)
    );
    CREATE FUNCTION prevent_bank_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Bank accounts, reconciliations, and their voids are immutable'; END $$;
    CREATE TRIGGER bank_account_immutable BEFORE UPDATE OR DELETE ON bank_accounts FOR EACH ROW EXECUTE FUNCTION prevent_bank_changes();
    CREATE TRIGGER bank_account_void_immutable BEFORE UPDATE OR DELETE ON bank_account_voids FOR EACH ROW EXECUTE FUNCTION prevent_bank_changes();
    CREATE TRIGGER bank_reconciliation_immutable BEFORE UPDATE OR DELETE ON bank_reconciliations FOR EACH ROW EXECUTE FUNCTION prevent_bank_changes();
    CREATE TRIGGER bank_reconciliation_void_immutable BEFORE UPDATE OR DELETE ON bank_reconciliation_voids FOR EACH ROW EXECUTE FUNCTION prevent_bank_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE bank_reconciliation_voids;
    DROP TABLE bank_reconciliations;
    DROP TABLE bank_account_voids;
    DROP TABLE bank_accounts;
    DROP FUNCTION prevent_bank_changes();
  `.execute(db);
}
