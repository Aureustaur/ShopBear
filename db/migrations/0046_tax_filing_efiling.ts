import { sql, type Kysely } from 'kysely';

// Configurable tax filing form layouts and append-only e-filing submission records with status events.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE tax_form_layouts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL,
      jurisdiction_level text NOT NULL CHECK(jurisdiction_level IN ('state', 'county', 'city')),
      jurisdiction_name text NOT NULL CHECK(length(trim(jurisdiction_name)) > 0),
      form_title text NOT NULL CHECK(length(trim(form_title)) > 0),
      form_number text CHECK(form_number IS NULL OR length(trim(form_number)) > 0),
      account_reference text CHECK(account_reference IS NULL OR length(trim(account_reference)) > 0),
      fields jsonb NOT NULL,
      footer_text text CHECK(footer_text IS NULL OR length(trim(footer_text)) > 0),
      updated_by uuid REFERENCES users(id), updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(location_id, jurisdiction_level, jurisdiction_name),
      UNIQUE(organization_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      CHECK(jsonb_typeof(fields) = 'array' AND jsonb_array_length(fields) > 0)
    );

    CREATE TABLE tax_filing_submissions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      sequence bigint GENERATED ALWAYS AS IDENTITY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL,
      jurisdiction_level text NOT NULL CHECK(jurisdiction_level IN ('state', 'county', 'city')),
      jurisdiction_name text NOT NULL CHECK(length(trim(jurisdiction_name)) > 0),
      rate numeric(9,6) NOT NULL CHECK(rate >= 0 AND rate <= 1),
      filing_from date NOT NULL, filing_to date NOT NULL,
      payload jsonb NOT NULL,
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(sequence), UNIQUE(organization_id, id), UNIQUE(location_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      CHECK(filing_from <= filing_to)
    );
    CREATE INDEX tax_filing_submissions_location ON tax_filing_submissions(location_id, entered_at DESC, sequence DESC);

    CREATE TABLE tax_filing_submission_events (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      sequence bigint GENERATED ALWAYS AS IDENTITY,
      organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, submission_id uuid NOT NULL,
      status text NOT NULL CHECK(status IN ('draft', 'submitted', 'accepted', 'rejected')),
      reference text CHECK(reference IS NULL OR length(trim(reference)) > 0),
      note text CHECK(note IS NULL OR length(trim(note)) > 0),
      entered_by uuid REFERENCES users(id), entered_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE(sequence), UNIQUE(organization_id, id),
      FOREIGN KEY(organization_id, location_id) REFERENCES locations(organization_id, id),
      FOREIGN KEY(location_id, submission_id) REFERENCES tax_filing_submissions(location_id, id)
    );
    CREATE INDEX tax_filing_submission_events_submission ON tax_filing_submission_events(submission_id, sequence);

    CREATE FUNCTION prevent_tax_filing_changes() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Tax filing submissions and their events are immutable'; END $$;
    CREATE TRIGGER tax_filing_submission_immutable BEFORE UPDATE OR DELETE ON tax_filing_submissions
      FOR EACH ROW EXECUTE FUNCTION prevent_tax_filing_changes();
    CREATE TRIGGER tax_filing_submission_event_immutable BEFORE UPDATE OR DELETE ON tax_filing_submission_events
      FOR EACH ROW EXECUTE FUNCTION prevent_tax_filing_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE tax_filing_submission_events;
    DROP TABLE tax_filing_submissions;
    DROP TABLE tax_form_layouts;
    DROP FUNCTION prevent_tax_filing_changes();
  `.execute(db);
}
