import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE invoice_deliveries (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL,
      invoice_id uuid NOT NULL,
      to_email text NOT NULL CHECK(length(trim(to_email))>0),
      subject text NOT NULL CHECK(length(trim(subject))>0),
      note text,
      status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','failed')),
      attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
      last_error text,
      next_attempt_at timestamptz,
      sent_at timestamptz,
      message_id text,
      created_by uuid REFERENCES users(id),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(organization_id,id), UNIQUE(location_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,invoice_id) REFERENCES invoices(location_id,id)
    );
    CREATE INDEX invoice_deliveries_invoice ON invoice_deliveries (organization_id, invoice_id, created_at DESC);
    CREATE INDEX invoice_deliveries_due ON invoice_deliveries (status, next_attempt_at) WHERE status IN ('pending','sending');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE invoice_deliveries;`.execute(db);
}
