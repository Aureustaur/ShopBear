import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE organizations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL CHECK (length(trim(name)) > 0),
      currency_code text NOT NULL DEFAULT 'USD' CHECK (currency_code ~ '^[A-Z]{3}$'),
      default_locale text NOT NULL DEFAULT 'en-US',
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX organizations_one_install ON organizations ((true));
    CREATE TABLE locations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      name text NOT NULL CHECK (length(trim(name)) > 0), code text NOT NULL CHECK (length(trim(code)) > 0),
      timezone text NOT NULL DEFAULT 'UTC', address_line1 text, address_line2 text, city text, region text,
      postal_code text, country text, phone text, email text, is_active boolean NOT NULL DEFAULT true,
      archived_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, code), UNIQUE (organization_id, id)
    );
    CREATE TABLE media_assets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid, kind text NOT NULL, original_filename text NOT NULL, storage_key text NOT NULL UNIQUE,
      mime_type text NOT NULL, byte_size integer NOT NULL CHECK (byte_size > 0 AND byte_size <= 2097152),
      sha256 text NOT NULL, content bytea NOT NULL, uploaded_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (organization_id, id), FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id)
    );
    CREATE TABLE branding_config (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id), location_id uuid,
      brand_name text, legal_name text, logo_asset_id uuid, favicon_asset_id uuid, receipt_logo_asset_id uuid,
      primary_color text, primary_foreground text, accent text, background text, surface text, text_color text, muted text,
      success text, warning text, danger text, receipt_header text, receipt_footer text, invoice_header text,
      invoice_footer text, email_footer text, support_email text, support_phone text, website text, tax_id text,
      extra jsonb NOT NULL DEFAULT '{}'::jsonb, updated_by uuid, updated_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY (organization_id, logo_asset_id) REFERENCES media_assets(organization_id, id),
      FOREIGN KEY (organization_id, favicon_asset_id) REFERENCES media_assets(organization_id, id),
      FOREIGN KEY (organization_id, receipt_logo_asset_id) REFERENCES media_assets(organization_id, id),
      CHECK (primary_color IS NULL OR primary_color ~ '^#[0-9a-fA-F]{6}$'),
      CHECK (primary_foreground IS NULL OR primary_foreground ~ '^#[0-9a-fA-F]{6}$'),
      CHECK (accent IS NULL OR accent ~ '^#[0-9a-fA-F]{6}$'),
      CHECK (background IS NULL OR background ~ '^#[0-9a-fA-F]{6}$'),
      CHECK (surface IS NULL OR surface ~ '^#[0-9a-fA-F]{6}$'),
      CHECK (text_color IS NULL OR text_color ~ '^#[0-9a-fA-F]{6}$'),
      CHECK (muted IS NULL OR muted ~ '^#[0-9a-fA-F]{6}$'),
      CHECK (success IS NULL OR success ~ '^#[0-9a-fA-F]{6}$'),
      CHECK (warning IS NULL OR warning ~ '^#[0-9a-fA-F]{6}$'),
      CHECK (danger IS NULL OR danger ~ '^#[0-9a-fA-F]{6}$')
    );
    CREATE UNIQUE INDEX branding_default_unique ON branding_config (organization_id) WHERE location_id IS NULL;
    CREATE UNIQUE INDEX branding_location_unique ON branding_config (organization_id, location_id) WHERE location_id IS NOT NULL;
    CREATE TABLE audit_logs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid, actor_user_id uuid, actor_type text NOT NULL CHECK (actor_type IN ('user', 'api_key', 'system')),
      action text NOT NULL, entity_type text NOT NULL, entity_id uuid NOT NULL, before jsonb, after jsonb,
      metadata jsonb NOT NULL DEFAULT '{}'::jsonb, request_id text, ip text, created_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY (organization_id, location_id) REFERENCES locations(organization_id, id)
    );
    CREATE FUNCTION prevent_audit_changes() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      RAISE EXCEPTION 'audit logs are append-only';
    END $$;
    CREATE TRIGGER audit_logs_immutable BEFORE UPDATE OR DELETE ON audit_logs
      FOR EACH ROW EXECUTE FUNCTION prevent_audit_changes();
    CREATE TABLE document_sequences (
      location_id uuid NOT NULL REFERENCES locations(id), key text NOT NULL, prefix text NOT NULL DEFAULT '',
      next_number bigint NOT NULL DEFAULT 1 CHECK (next_number > 0), PRIMARY KEY (location_id, key)
    );
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE document_sequences;
    DROP TABLE audit_logs;
    DROP FUNCTION prevent_audit_changes();
    DROP TABLE branding_config;
    DROP TABLE media_assets;
    DROP TABLE locations;
    DROP TABLE organizations;
  `.execute(db);
}
