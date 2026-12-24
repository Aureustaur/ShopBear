import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE backup_settings (
      organization_id uuid PRIMARY KEY REFERENCES organizations(id),
      enabled boolean NOT NULL DEFAULT true,
      interval_hours integer NOT NULL DEFAULT 24 CHECK(interval_hours BETWEEN 1 AND 168),
      keep_daily integer NOT NULL DEFAULT 7 CHECK(keep_daily BETWEEN 1 AND 90),
      keep_weekly integer NOT NULL DEFAULT 4 CHECK(keep_weekly BETWEEN 1 AND 52),
      keep_monthly integer NOT NULL DEFAULT 6 CHECK(keep_monthly BETWEEN 1 AND 24),
      offsite_enabled boolean NOT NULL DEFAULT false,
      updated_by uuid REFERENCES users(id),
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE backup_runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      trigger text NOT NULL CHECK(trigger IN ('scheduled','manual')),
      status text NOT NULL CHECK(status IN ('running','succeeded','failed')),
      file_name text, size_bytes bigint, sha256 text,
      started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz, error text,
      offsite_status text NOT NULL DEFAULT 'not_configured' CHECK(offsite_status IN ('not_configured','pending','synced','failed')),
      offsite_attempts integer NOT NULL DEFAULT 0, offsite_error text, offsite_synced_at timestamptz,
      next_offsite_attempt_at timestamptz, created_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id)
    );
    CREATE INDEX backup_runs_org_started ON backup_runs (organization_id, started_at DESC);
    CREATE UNIQUE INDEX backup_runs_one_running ON backup_runs (organization_id) WHERE status='running';
    INSERT INTO permissions(code) VALUES ('backups.read'),('backups.manage');
    INSERT INTO role_permissions(role_code,permission_code)
      SELECT 'SuperAdmin', code FROM unnest(ARRAY['backups.read','backups.manage']) AS code;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission_code IN ('backups.read','backups.manage');
    DELETE FROM permissions WHERE code IN ('backups.read','backups.manage');
    DROP TABLE backup_runs; DROP TABLE backup_settings;
  `.execute(db);
}
