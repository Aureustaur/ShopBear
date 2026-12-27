import { sql, type Kysely } from 'kysely';

// Completes backups: optional media archive fields, verification/restore state,
// multiple offsite targets with per-target sync jobs, and admin alerts.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE backup_runs
      ADD COLUMN media_file_name text,
      ADD COLUMN media_size_bytes bigint,
      ADD COLUMN media_sha256 text,
      ADD COLUMN verified_status text NOT NULL DEFAULT 'unverified'
        CHECK (verified_status IN ('unverified', 'verified', 'failed')),
      ADD COLUMN verified_at timestamptz,
      ADD COLUMN verification_error text;

    CREATE TABLE backup_targets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      name text NOT NULL CHECK (length(trim(name)) > 0),
      remote_target text NOT NULL CHECK (length(trim(remote_target)) > 0),
      is_active boolean NOT NULL DEFAULT true,
      created_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      disabled_at timestamptz,
      disabled_by uuid REFERENCES users(id),
      UNIQUE (organization_id, name),
      UNIQUE (organization_id, id)
    );
    CREATE INDEX backup_targets_org ON backup_targets (organization_id, created_at);

    CREATE TABLE backup_run_targets (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      backup_run_id uuid NOT NULL,
      target_id uuid NOT NULL,
      kind text NOT NULL CHECK (kind IN ('dump', 'media')),
      file_name text NOT NULL,
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'synced', 'failed')),
      attempts integer NOT NULL DEFAULT 0,
      error text,
      next_attempt_at timestamptz,
      synced_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (backup_run_id, target_id, kind),
      FOREIGN KEY (organization_id, backup_run_id) REFERENCES backup_runs (organization_id, id) ON DELETE CASCADE,
      FOREIGN KEY (organization_id, target_id) REFERENCES backup_targets (organization_id, id)
    );
    CREATE INDEX backup_run_targets_due ON backup_run_targets (status, next_attempt_at);

    CREATE TABLE admin_alerts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      kind text NOT NULL CHECK (kind IN ('backup_failed', 'offsite_failed', 'restore_failed')),
      message text NOT NULL CHECK (length(trim(message)) > 0),
      backup_run_id uuid,
      created_at timestamptz NOT NULL DEFAULT now(),
      acknowledged_at timestamptz,
      acknowledged_by uuid REFERENCES users(id),
      UNIQUE (organization_id, id)
    );
    CREATE INDEX admin_alerts_org_created ON admin_alerts (organization_id, created_at DESC);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE admin_alerts;
    DROP TABLE backup_run_targets;
    DROP TABLE backup_targets;
    ALTER TABLE backup_runs
      DROP COLUMN verification_error,
      DROP COLUMN verified_at,
      DROP COLUMN verified_status,
      DROP COLUMN media_sha256,
      DROP COLUMN media_size_bytes,
      DROP COLUMN media_file_name;
  `.execute(db);
}
