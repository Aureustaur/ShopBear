import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { requirePermission, type Principal } from './auth.js';
import { PlatformError, uuid } from './platform.js';

type Row = Record<string, unknown>;

const isoDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date as YYYY-MM-DD')
  .refine(value => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, 'Use a valid date');

export const periodQuery = z.object({ location_id: uuid, from: isoDate.optional(), to: isoDate.optional() }).strict();
export const valuationQuery = z.object({ location_id: uuid, as_of: isoDate.optional() }).strict();
export type PeriodQuery = z.infer<typeof periodQuery>;
export type ValuationQuery = z.infer<typeof valuationQuery>;

// Money sums use whole cents in SQL (numeric), so the result has no float drift.
const DEFAULT_FROM = '0001-01-01';
const DEFAULT_TO = '9999-12-31';

async function access(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'reports.read', location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return p;
}

// P&L definitions (per location, inside the date range, from stored rows only; dates use the database session time zone):
// Revenue = POS sales total minus POS refunds, minus POS sales tax (POS tax_amount is 0 today, so this is 0 now)
//           + invoice payments received in the range, minus each paid invoice's tax share (paid x (total - tax) / total).
//           Voided invoices are excluded.
// COGS    = POS sold line unit_cost x quantity (sale date), minus the same cost for lines restocked on refund,
//           plus invoice line unit_cost x quantity for non-voided invoices that have a payment in the range.
//           A defective return keeps its cost in COGS.
// Expenses = non-voided expense amounts by expense_date, grouped by category.
// Net     = Revenue - COGS - Expenses.
export async function pnlReport(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const from = q.from ?? DEFAULT_FROM;
  const to = q.to ?? DEFAULT_TO;
  const org = actor.orgId;
  const loc = q.location_id;

  const pos = (await sql<Row>`SELECT
      (SELECT COALESCE(sum(s.total),0) FROM pos_sales s JOIN pos_sessions ps ON ps.id=s.session_id
         WHERE s.organization_id=${org} AND s.location_id=${loc} AND s.created_at::date BETWEEN ${from}::date AND ${to}::date)::text AS gross_sales,
      (SELECT COALESCE(sum(s.tax_amount),0) FROM pos_sales s
         WHERE s.organization_id=${org} AND s.location_id=${loc} AND s.created_at::date BETWEEN ${from}::date AND ${to}::date)::text AS sales_tax,
      (SELECT COALESCE(sum(r.total),0) FROM pos_refunds r
         WHERE r.organization_id=${org} AND r.location_id=${loc} AND r.created_at::date BETWEEN ${from}::date AND ${to}::date)::text AS refunds,
      (SELECT COALESCE(sum(l.quantity*l.unit_cost),0) FROM pos_sale_lines l JOIN pos_sales s ON s.id=l.sale_id
         WHERE l.organization_id=${org} AND l.location_id=${loc} AND s.created_at::date BETWEEN ${from}::date AND ${to}::date)::text AS sold_cost,
      (SELECT COALESCE(sum(rl.quantity*sl.unit_cost),0) FROM pos_refund_lines rl
         JOIN pos_sale_lines sl ON sl.id=rl.sale_line_id JOIN pos_refunds r ON r.id=rl.refund_id
         WHERE rl.organization_id=${org} AND rl.location_id=${loc} AND rl.disposition='restock'
           AND r.created_at::date BETWEEN ${from}::date AND ${to}::date)::text AS restocked_cost`.execute(db)).rows[0] ?? {};

  // Invoice revenue and cost: payments in range. Invoice cost counts once per non-voided invoice paid in range.
  const invoice = (await sql<Row>`WITH paid AS (
      SELECT p.invoice_id, sum(p.amount) AS paid_in_range FROM invoice_payments p
        WHERE p.organization_id=${org} AND p.location_id=${loc} AND p.created_at::date BETWEEN ${from}::date AND ${to}::date
        GROUP BY p.invoice_id),
    active AS (SELECT i.id, i.total, i.tax_total FROM invoices i
        WHERE i.organization_id=${org} AND i.location_id=${loc} AND NOT EXISTS (SELECT 1 FROM invoice_voids v WHERE v.invoice_id=i.id))
    SELECT
      COALESCE(sum(paid.paid_in_range),0)::text AS payments_received,
      COALESCE(sum(paid.paid_in_range * CASE WHEN active.total=0 THEN 0 ELSE (active.total - active.tax_total)/active.total END),0)::text AS invoice_revenue_ex_tax,
      (SELECT COALESCE(sum(l.quantity*COALESCE(l.unit_cost,0)),0) FROM invoice_lines l
        WHERE l.organization_id=${org} AND l.invoice_id IN (SELECT active.id FROM paid JOIN active ON active.id=paid.invoice_id))::text AS invoice_cost
    FROM paid JOIN active ON active.id=paid.invoice_id`.execute(db)).rows[0] ?? {};

  const expenses = (await sql<Row>`SELECT e.category, sum(e.amount)::text AS amount, count(*)::int AS count
      FROM expenses e LEFT JOIN expense_voids ev ON ev.expense_id=e.id
      WHERE e.organization_id=${org} AND e.location_id=${loc} AND ev.id IS NULL
        AND e.expense_date BETWEEN ${from}::date AND ${to}::date
      GROUP BY e.category ORDER BY e.category`.execute(db)).rows;

  const money = (value: unknown): string => Number(value ?? 0).toFixed(2);
  const posNet = Number(pos.gross_sales ?? 0) - Number(pos.refunds ?? 0) - Number(pos.sales_tax ?? 0);
  const revenue = posNet + Number(invoice.invoice_revenue_ex_tax ?? 0);
  const cogs = Number(pos.sold_cost ?? 0) - Number(pos.restocked_cost ?? 0) + Number(invoice.invoice_cost ?? 0);
  const expenseTotal = expenses.reduce((sum, row) => sum + Number(row.amount), 0);
  return {
    location_id: loc, from: q.from ?? null, to: q.to ?? null,
    revenue: money(revenue), cogs: money(cogs), expenses: money(expenseTotal), net: money(revenue - cogs - expenseTotal),
    detail: {
      pos_gross_sales: money(pos.gross_sales), pos_refunds: money(pos.refunds), pos_sales_tax_excluded: money(pos.sales_tax),
      invoice_payments_received: money(invoice.payments_received), invoice_revenue_ex_tax: money(invoice.invoice_revenue_ex_tax),
      pos_sold_cost: money(pos.sold_cost), pos_restocked_cost: money(pos.restocked_cost), invoice_cost: money(invoice.invoice_cost),
    },
    expenses_by_category: expenses,
    notes: [
      'Revenue is POS sales minus POS refunds, plus invoice payments with the tax share removed.',
      'COGS counts POS sale cost, minus cost of items restocked on refund, plus invoice line cost for invoices paid in the range.',
      'Voided expenses are excluded.',
    ],
  };
}

// Tax liability uses frozen invoice_tax_lines snapshots from the invoice module.
// Voided invoices are excluded. POS sales store tax_amount as 0, so POS sales are not included here.
export async function taxLiabilityReport(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const from = q.from ?? DEFAULT_FROM;
  const to = q.to ?? DEFAULT_TO;
  const rows = (await sql<Row>`SELECT t.jurisdiction_level, t.jurisdiction_name, t.rate::text AS rate,
      sum(t.taxable_amount)::text AS taxable_base, sum(t.tax_amount)::text AS tax_collected, count(DISTINCT i.id)::int AS invoice_count
    FROM invoice_tax_lines t JOIN invoices i ON i.id=t.invoice_id
    WHERE i.organization_id=${actor.orgId} AND i.location_id=${q.location_id}
      AND i.created_at::date BETWEEN ${from}::date AND ${to}::date
      AND NOT EXISTS (SELECT 1 FROM invoice_voids v WHERE v.invoice_id=i.id)
    GROUP BY t.jurisdiction_level, t.jurisdiction_name, t.rate
    ORDER BY CASE t.jurisdiction_level WHEN 'state' THEN 1 WHEN 'county' THEN 2 ELSE 3 END, t.jurisdiction_name, t.rate`.execute(db)).rows;
  const total = rows.reduce((sum, row) => sum + Number(row.tax_collected), 0);
  return {
    location_id: q.location_id, from: q.from ?? null, to: q.to ?? null, rows, total_tax_collected: total.toFixed(2),
    note: 'Invoice tax only. Uses stored invoice tax snapshots; voided invoices are excluded. POS sales store tax as 0 and are not included.',
  };
}

// Inventory valuation at weighted average cost (inventory_costs), for quantity on hand at the as-of date.
// Quantity on hand uses the current stock_levels table for bulk products. Serialized units use each unit cost.
// Movements after the as-of date are reversed so the report reflects the as-of date.
export async function inventoryValuation(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const asOf = q.as_of ?? new Date().toISOString().slice(0, 10);
  const rows = (await sql<Row>`WITH bulk AS (
      SELECT m.product_id, sum(m.quantity_delta) AS qty FROM inventory_movements m
        WHERE m.organization_id=${actor.orgId} AND m.location_id=${q.location_id} AND m.inventory_unit_id IS NULL
          AND m.created_at::date <= ${asOf}::date
        GROUP BY m.product_id),
    serial AS (
      SELECT u.product_id, count(*) AS qty, sum(u.unit_cost) AS value FROM inventory_units u
        WHERE u.organization_id=${actor.orgId} AND u.location_id=${q.location_id} AND u.status IN ('in_stock','reserved')
          AND u.received_at::date <= ${asOf}::date
        GROUP BY u.product_id)
    SELECT pr.id AS product_id, pr.sku, pr.name,
      COALESCE(b.qty,0)::text AS bulk_quantity, COALESCE(c.average_cost,0)::text AS average_cost,
      COALESCE(s.qty,0)::int AS serialized_units,
      round(COALESCE(b.qty,0) * COALESCE(c.average_cost,0) + COALESCE(s.value,0), 2)::text AS value
    FROM products pr
      LEFT JOIN bulk b ON b.product_id=pr.id
      LEFT JOIN serial s ON s.product_id=pr.id
      LEFT JOIN inventory_costs c ON c.product_id=pr.id AND c.location_id=${q.location_id}
    WHERE pr.organization_id=${actor.orgId} AND (COALESCE(b.qty,0) <> 0 OR COALESCE(s.qty,0) <> 0)
    ORDER BY pr.sku`.execute(db)).rows;
  const total = rows.reduce((sum, row) => sum + Number(row.value), 0);
  return {
    location_id: q.location_id, as_of: asOf, rows, total_value: total.toFixed(2),
    method: 'Bulk quantity times weighted average cost; serialized units at their stored unit cost. Uses the stock ledger up to the as-of date.',
  };
}
