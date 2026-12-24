import { sql, type Kysely } from 'kysely';

const levels = "('state','county','city')";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE pos_sale_lines
      ADD COLUMN taxable boolean NOT NULL DEFAULT false,
      ADD COLUMN tax_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK(tax_amount>=0);
    CREATE TABLE pos_sale_tax_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, sale_id uuid NOT NULL, jurisdiction_level text NOT NULL CHECK(jurisdiction_level IN ${sql.raw(levels)}),
      jurisdiction_name text NOT NULL CHECK(length(trim(jurisdiction_name))>0), rate numeric(9,6) NOT NULL CHECK(rate>=0 AND rate<=1),
      taxable_amount numeric(14,2) NOT NULL CHECK(taxable_amount>=0), tax_amount numeric(14,2) NOT NULL CHECK(tax_amount>=0),
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,sale_id) REFERENCES pos_sales(location_id,id)
    );
    CREATE INDEX pos_sale_tax_lines_sale ON pos_sale_tax_lines(sale_id);
    CREATE INDEX pos_sale_tax_lines_location_date ON pos_sale_tax_lines(location_id, created_at);
    ALTER TABLE pos_refunds ADD COLUMN tax_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK(tax_amount>=0);
    ALTER TABLE pos_refund_lines ADD COLUMN tax_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK(tax_amount>=0);
    CREATE TABLE pos_refund_tax_lines (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id uuid NOT NULL REFERENCES organizations(id),
      location_id uuid NOT NULL, refund_id uuid NOT NULL, sale_line_id uuid NOT NULL,
      jurisdiction_level text NOT NULL CHECK(jurisdiction_level IN ${sql.raw(levels)}),
      jurisdiction_name text NOT NULL CHECK(length(trim(jurisdiction_name))>0), rate numeric(9,6) NOT NULL CHECK(rate>=0 AND rate<=1),
      taxable_amount numeric(14,2) NOT NULL CHECK(taxable_amount>=0), tax_amount numeric(14,2) NOT NULL CHECK(tax_amount>=0),
      created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,id),
      FOREIGN KEY(organization_id,location_id) REFERENCES locations(organization_id,id),
      FOREIGN KEY(location_id,refund_id) REFERENCES pos_refunds(location_id,id),
      FOREIGN KEY(location_id,sale_line_id) REFERENCES pos_sale_lines(location_id,id)
    );
    CREATE INDEX pos_refund_tax_lines_location_date ON pos_refund_tax_lines(location_id, created_at);
    CREATE TRIGGER pos_sale_tax_line_immutable BEFORE UPDATE OR DELETE ON pos_sale_tax_lines FOR EACH ROW EXECUTE FUNCTION prevent_pos_record_changes();
    CREATE TRIGGER pos_refund_tax_line_immutable BEFORE UPDATE OR DELETE ON pos_refund_tax_lines FOR EACH ROW EXECUTE FUNCTION prevent_pos_record_changes();
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TABLE pos_refund_tax_lines;
    DROP TABLE pos_sale_tax_lines;
    ALTER TABLE pos_refund_lines DROP COLUMN tax_amount;
    ALTER TABLE pos_refunds DROP COLUMN tax_amount;
    ALTER TABLE pos_sale_lines DROP COLUMN tax_amount, DROP COLUMN taxable;
  `.execute(db);
}
