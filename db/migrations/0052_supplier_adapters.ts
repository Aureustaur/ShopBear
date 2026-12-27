import { sql, type Kysely } from 'kysely';

// Per-vendor supplier price and stock adapters with append-only quote snapshots.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE supplier_adapters (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      vendor_id uuid NOT NULL,
      adapter_type text NOT NULL DEFAULT 'json_http' CHECK(adapter_type IN ('json_http')),
      endpoint_url text NOT NULL CHECK(length(trim(endpoint_url)) > 0),
      is_enabled boolean NOT NULL DEFAULT true,
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      updated_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id, id), UNIQUE(organization_id, vendor_id),
      FOREIGN KEY(organization_id, vendor_id) REFERENCES vendors(organization_id, id)
    );

    CREATE TABLE supplier_quotes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      vendor_id uuid NOT NULL,
      product_id uuid NOT NULL,
      adapter_id uuid,
      unit_cost numeric(14,4) NOT NULL CHECK(unit_cost >= 0),
      available_quantity numeric(14,3) CHECK(available_quantity IS NULL OR available_quantity >= 0),
      currency text CHECK(currency IS NULL OR currency ~ '^[A-Z]{3}$'),
      source text NOT NULL CHECK(length(trim(source)) > 0),
      fetched_at timestamptz NOT NULL DEFAULT now(),
      fetched_by uuid REFERENCES users(id),
      UNIQUE(organization_id, id),
      FOREIGN KEY(organization_id, vendor_id) REFERENCES vendors(organization_id, id),
      FOREIGN KEY(organization_id, product_id) REFERENCES products(organization_id, id),
      FOREIGN KEY(organization_id, adapter_id) REFERENCES supplier_adapters(organization_id, id)
    );
    CREATE INDEX supplier_quotes_lookup ON supplier_quotes(organization_id, vendor_id, product_id, fetched_at DESC);

    CREATE FUNCTION prevent_supplier_quote_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Supplier quotes are immutable'; END $$;
    CREATE TRIGGER supplier_quote_immutable BEFORE UPDATE OR DELETE ON supplier_quotes
      FOR EACH ROW EXECUTE FUNCTION prevent_supplier_quote_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE supplier_quotes;
    DROP FUNCTION prevent_supplier_quote_changes();
    DROP TABLE supplier_adapters;
  `.execute(db);
}
