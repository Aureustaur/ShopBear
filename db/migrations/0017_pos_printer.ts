import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE pos_printer_settings (
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid PRIMARY KEY REFERENCES locations(id),
      host text CHECK(host IS NULL OR (length(trim(host)) > 0 AND host ~ '^[A-Za-z0-9._:-]+$')),
      port integer NOT NULL DEFAULT 9100 CHECK(port BETWEEN 1 AND 65535),
      is_enabled boolean NOT NULL DEFAULT true,
      updated_by uuid REFERENCES users(id),
      updated_at timestamptz NOT NULL DEFAULT now(),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id)
    );
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE pos_printer_settings;`.execute(db);
}
