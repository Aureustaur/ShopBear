import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE store_credits (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, code text NOT NULL CHECK(length(trim(code))>0),
      original_amount numeric(14,2) NOT NULL CHECK(original_amount>0),
      balance numeric(14,2) NOT NULL CHECK(balance>=0 AND balance<=original_amount),
      is_active boolean NOT NULL DEFAULT true, created_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id), UNIQUE(location_id,code),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
    CREATE TABLE store_credit_transactions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, credit_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('issue','redeem')),
      amount numeric(14,2) NOT NULL CHECK(amount>0), sale_id uuid, refund_id uuid,
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      CHECK((kind='issue' AND refund_id IS NOT NULL AND sale_id IS NULL) OR (kind='redeem' AND sale_id IS NOT NULL AND refund_id IS NULL)),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,credit_id) REFERENCES store_credits(location_id,id),
      FOREIGN KEY(location_id,sale_id) REFERENCES pos_sales(location_id,id),
      FOREIGN KEY(location_id,refund_id) REFERENCES pos_refunds(location_id,id)
    );
    CREATE INDEX store_credit_transactions_credit ON store_credit_transactions(credit_id);
    ALTER TABLE pos_payments ADD COLUMN store_credit_id uuid;
    ALTER TABLE pos_payments ADD CONSTRAINT pos_payments_store_credit_fk
      FOREIGN KEY(location_id,store_credit_id) REFERENCES store_credits(location_id,id);
    DO $$
    DECLARE c record;
    BEGIN
      FOR c IN SELECT conname FROM pg_constraint
        WHERE conrelid='pos_payments'::regclass AND contype='c' AND pg_get_constraintdef(oid) LIKE '%tender_type%'
      LOOP
        EXECUTE format('ALTER TABLE pos_payments DROP CONSTRAINT %I', c.conname);
      END LOOP;
    END $$;
    ALTER TABLE pos_payments ADD CONSTRAINT pos_payments_tender_type_check CHECK(tender_type IN ('cash','card','store_credit'));
    ALTER TABLE pos_payments ADD CONSTRAINT pos_payments_store_credit_check CHECK(tender_type <> 'store_credit' OR store_credit_id IS NOT NULL);
    CREATE TABLE pos_drawer_kicks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, session_id uuid NOT NULL, reason text CHECK(reason IS NULL OR length(reason)<=500),
      created_by uuid REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,session_id) REFERENCES pos_sessions(location_id,id)
    );
    CREATE INDEX pos_drawer_kicks_session ON pos_drawer_kicks(session_id);
    CREATE FUNCTION prevent_store_credit_transaction_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Store credit transactions are immutable'; END $$;
    CREATE TRIGGER store_credit_transaction_immutable BEFORE UPDATE OR DELETE ON store_credit_transactions FOR EACH ROW EXECUTE FUNCTION prevent_store_credit_transaction_changes();
    CREATE TRIGGER pos_drawer_kick_immutable BEFORE UPDATE OR DELETE ON pos_drawer_kicks FOR EACH ROW EXECUTE FUNCTION prevent_pos_record_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE pos_drawer_kicks;
    DROP TABLE store_credit_transactions;
    -- Store credit tenders cannot stay in pos_payments under the old tender check; remove them to roll back.
    DROP TRIGGER pos_payment_immutable ON pos_payments;
    DELETE FROM pos_payments WHERE tender_type='store_credit';
    CREATE TRIGGER pos_payment_immutable BEFORE UPDATE OR DELETE ON pos_payments FOR EACH ROW EXECUTE FUNCTION prevent_pos_record_changes();
    DO $$
    DECLARE c record;
    BEGIN
      FOR c IN SELECT conname FROM pg_constraint
        WHERE conrelid='pos_payments'::regclass AND contype='c' AND (pg_get_constraintdef(oid) LIKE '%tender_type%' OR pg_get_constraintdef(oid) LIKE '%store_credit_id%')
      LOOP
        EXECUTE format('ALTER TABLE pos_payments DROP CONSTRAINT %I', c.conname);
      END LOOP;
    END $$;
    ALTER TABLE pos_payments DROP COLUMN store_credit_id;
    ALTER TABLE pos_payments ADD CONSTRAINT pos_payments_tender_type_check CHECK(tender_type IN ('cash','card'));
    DROP TABLE store_credits;
    DROP FUNCTION prevent_store_credit_transaction_changes();
  `.execute(db);
}
