import { sql, type Kysely } from 'kysely';

// Per-location base currency and append-only manual exchange rates to that base currency.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE location_currency_settings (
      location_id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES organizations(id),
      base_currency text NOT NULL DEFAULT 'USD' CHECK(base_currency ~ '^[A-Z]{3}$'),
      updated_by uuid REFERENCES users(id), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, location_id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id)
    );

    CREATE TABLE currency_exchange_rates (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      sequence bigint GENERATED ALWAYS AS IDENTITY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL,
      currency_code text NOT NULL CHECK(currency_code ~ '^[A-Z]{3}$'),
      rate_to_base numeric(20,10) NOT NULL CHECK(rate_to_base > 0),
      effective_date date NOT NULL,
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(sequence), UNIQUE(organization_id, id), UNIQUE(location_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id)
    );
    CREATE INDEX currency_exchange_rates_lookup ON currency_exchange_rates(location_id, currency_code, effective_date DESC, sequence DESC);

    CREATE FUNCTION prevent_currency_rate_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Exchange rates are immutable'; END $$;
    CREATE TRIGGER currency_exchange_rate_immutable BEFORE UPDATE OR DELETE ON currency_exchange_rates
      FOR EACH ROW EXECUTE FUNCTION prevent_currency_rate_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE currency_exchange_rates;
    DROP TABLE location_currency_settings;
    DROP FUNCTION prevent_currency_rate_changes();
  `.execute(db);
}
