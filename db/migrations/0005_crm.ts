import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE customers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, type text NOT NULL CHECK (type IN ('individual','business')),
      display_name text NOT NULL CHECK (length(trim(display_name)) > 0), first_name text, last_name text,
      email text, phone text, alt_phone text, address_line1 text, address_line2 text, city text, region text,
      postal_code text, country text, notes text, tax_exempt boolean NOT NULL DEFAULT false,
      resale_cert_no text, resale_cert_expires_at date, credit_limit numeric(14,2) CHECK (credit_limit >= 0),
      payment_terms_days integer CHECK (payment_terms_days >= 0), archived_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id), FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id)
    );
    CREATE INDEX customers_search_name ON customers (organization_id, display_name);
    CREATE TABLE customer_assets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, customer_id uuid NOT NULL, asset_type text NOT NULL CHECK (length(trim(asset_type)) > 0),
      make text, model text, serial_number text CHECK (serial_number IS NULL OR length(trim(serial_number)) > 0),
      vin text, purchase_date date, notes text, archived_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id), FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY (organization_id, customer_id) REFERENCES customers(organization_id, id)
    );
    CREATE UNIQUE INDEX customer_asset_serial_unique ON customer_assets (customer_id, asset_type, serial_number) WHERE serial_number IS NOT NULL;
    CREATE TABLE attachments (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id), location_id uuid NOT NULL,
      customer_id uuid, asset_id uuid, media_asset_id uuid NOT NULL, caption text, uploaded_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
      CHECK ((customer_id IS NOT NULL)::integer + (asset_id IS NOT NULL)::integer = 1),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY (organization_id, customer_id) REFERENCES customers(organization_id, id),
      FOREIGN KEY (organization_id, asset_id) REFERENCES customer_assets(organization_id, id),
      FOREIGN KEY (organization_id, media_asset_id) REFERENCES media_assets(organization_id, id)
    );
    INSERT INTO permissions(code) VALUES ('customers.read'), ('customers.write'), ('attachments.read'), ('attachments.write');
    INSERT INTO role_permissions(role_code, permission_code)
      SELECT role_code, permission_code FROM unnest(ARRAY['SuperAdmin','Manager','Tech','Counter']) AS role_code
      CROSS JOIN unnest(ARRAY['customers.read','customers.write','attachments.read','attachments.write']) AS permission_code;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission_code IN ('customers.read','customers.write','attachments.read','attachments.write');
    DELETE FROM permissions WHERE code IN ('customers.read','customers.write','attachments.read','attachments.write');
    DROP TABLE attachments; DROP TABLE customer_assets; DROP TABLE customers;
  `.execute(db);
}
