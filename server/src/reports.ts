import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { requirePermission, type Principal } from './auth.js';
import { PlatformError, getBranding, uuid } from './platform.js';
import { taxFilingCsp, taxFilingHtml } from './tax-filing.js';
import { reportPdf, type PdfSection } from './report-pdf.js';

type Row = Record<string, unknown>;

const isoDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date as YYYY-MM-DD')
  .refine(value => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, 'Use a valid date');

export const periodQuery = z.object({ location_id: uuid, from: isoDate.optional(), to: isoDate.optional() }).strict();
export const storeCreditQuery = periodQuery.refine(q => !q.from || !q.to || q.from <= q.to, 'from must not be after to');
export const customerDepositsQuery = storeCreditQuery;
export const valuationQuery = z.object({ location_id: uuid, as_of: isoDate.optional() }).strict();
export const expenseHistoryQuery = z.object({ location_id: uuid, from: isoDate.optional(), to: isoDate.optional(), as_of: isoDate.optional() }).strict()
  .refine(q => !q.from || !q.to || q.from <= q.to, 'from must not be after to');
export const filingQuery = z.object({ location_id: uuid, from: isoDate, to: isoDate }).strict()
  .refine(q => q.from <= q.to, 'from must not be after to');
export type PeriodQuery = z.infer<typeof periodQuery>;
export type ValuationQuery = z.infer<typeof valuationQuery>;
export type ExpenseHistoryQuery = z.infer<typeof expenseHistoryQuery>;
export type FilingQuery = z.infer<typeof filingQuery>;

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
// Revenue = POS sales total minus POS refunds, minus net POS sales tax (sales tax minus refund tax)
//           + invoice payments and applied deposits received in the range, minus deposit unapplications in the range,
//           minus each paid invoice's tax share (paid x (total - tax) / total).
//           Voided invoices are excluded. Unapplied deposits and refunds of unapplied deposits are not revenue.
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
      (SELECT COALESCE(sum(rt.tax_amount),0) FROM pos_refund_tax_lines rt JOIN pos_refunds r ON r.id=rt.refund_id
         WHERE rt.organization_id=${org} AND rt.location_id=${loc} AND r.created_at::date BETWEEN ${from}::date AND ${to}::date)::text AS refund_tax,
      (SELECT COALESCE(sum(l.quantity*l.unit_cost),0) FROM pos_sale_lines l JOIN pos_sales s ON s.id=l.sale_id
         WHERE l.organization_id=${org} AND l.location_id=${loc} AND s.created_at::date BETWEEN ${from}::date AND ${to}::date)::text AS sold_cost,
      (SELECT COALESCE(sum(rl.quantity*sl.unit_cost),0) FROM pos_refund_lines rl
         JOIN pos_sale_lines sl ON sl.id=rl.sale_line_id JOIN pos_refunds r ON r.id=rl.refund_id
         WHERE rl.organization_id=${org} AND rl.location_id=${loc} AND rl.disposition='restock'
           AND r.created_at::date BETWEEN ${from}::date AND ${to}::date)::text AS restocked_cost`.execute(db)).rows[0] ?? {};

  // Invoice revenue and cost: payments and applied deposits, minus deposit unapplications, in range.
  // Invoice cost counts once per non-voided invoice with a positive paid amount in range.
  const invoice = (await sql<Row>`WITH payments AS (
      SELECT p.invoice_id, p.amount FROM invoice_payments p
        WHERE p.organization_id=${org} AND p.location_id=${loc} AND p.created_at::date BETWEEN ${from}::date AND ${to}::date
      UNION ALL
      SELECT a.invoice_id, a.amount FROM invoice_deposit_applications a
        WHERE a.organization_id=${org} AND a.location_id=${loc} AND a.created_at::date BETWEEN ${from}::date AND ${to}::date
      UNION ALL
      SELECT u.invoice_id, -u.amount FROM invoice_deposit_unapplications u
        WHERE u.organization_id=${org} AND u.location_id=${loc} AND u.created_at::date BETWEEN ${from}::date AND ${to}::date),
    paid AS (SELECT invoice_id, sum(amount) AS paid_in_range FROM payments GROUP BY invoice_id),
    active AS (SELECT i.id, i.total, i.tax_total FROM invoices i
        WHERE i.organization_id=${org} AND i.location_id=${loc} AND NOT EXISTS (SELECT 1 FROM invoice_voids v WHERE v.invoice_id=i.id))
    SELECT
      COALESCE(sum(paid.paid_in_range),0)::text AS payments_received,
      COALESCE(sum(paid.paid_in_range * CASE WHEN active.total=0 THEN 0 ELSE (active.total - active.tax_total)/active.total END),0)::text AS invoice_revenue_ex_tax,
      (SELECT COALESCE(sum(l.quantity*COALESCE(l.unit_cost,0)),0) FROM invoice_lines l
        WHERE l.organization_id=${org} AND l.invoice_id IN (SELECT active.id FROM paid JOIN active ON active.id=paid.invoice_id WHERE paid.paid_in_range > 0))::text AS invoice_cost
    FROM paid JOIN active ON active.id=paid.invoice_id`.execute(db)).rows[0] ?? {};

  const expenses = (await sql<Row>`SELECT e.category, sum(e.amount)::text AS amount, count(*)::int AS count
      FROM expenses e LEFT JOIN expense_voids ev ON ev.expense_id=e.id
      WHERE e.organization_id=${org} AND e.location_id=${loc} AND ev.id IS NULL
        AND e.expense_date BETWEEN ${from}::date AND ${to}::date
      GROUP BY e.category ORDER BY e.category`.execute(db)).rows;

  const money = (value: unknown): string => Number(value ?? 0).toFixed(2);
  const netSalesTax = Number(pos.sales_tax ?? 0) - Number(pos.refund_tax ?? 0);
  const posNet = Number(pos.gross_sales ?? 0) - Number(pos.refunds ?? 0) - netSalesTax;
  const revenue = posNet + Number(invoice.invoice_revenue_ex_tax ?? 0);
  const cogs = Number(pos.sold_cost ?? 0) - Number(pos.restocked_cost ?? 0) + Number(invoice.invoice_cost ?? 0);
  const expenseTotal = expenses.reduce((sum, row) => sum + Number(row.amount), 0);
  return {
    location_id: loc, from: q.from ?? null, to: q.to ?? null,
    revenue: money(revenue), cogs: money(cogs), expenses: money(expenseTotal), net: money(revenue - cogs - expenseTotal),
    detail: {
      pos_gross_sales: money(pos.gross_sales), pos_refunds: money(pos.refunds), pos_sales_tax_excluded: money(netSalesTax),
      pos_refund_tax_excluded: money(pos.refund_tax),
      invoice_payments_received: money(invoice.payments_received), invoice_revenue_ex_tax: money(invoice.invoice_revenue_ex_tax),
      pos_sold_cost: money(pos.sold_cost), pos_restocked_cost: money(pos.restocked_cost), invoice_cost: money(invoice.invoice_cost),
    },
    expenses_by_category: expenses,
    notes: [
      'Revenue is POS sales minus POS refunds minus net POS tax (sales tax less refund tax), plus invoice payments and applied deposits, minus deposit unapplications, with the tax share removed. Unapplied deposits and refunds of unapplied deposits are excluded.',
      'COGS counts POS sale cost, minus cost of items restocked on refund, plus invoice line cost for invoices paid in the range.',
      'Voided expenses are excluded.',
    ],
  };
}

// Accrual P&L recognizes invoice subtotals and line costs on creation and reverses them on void.
// The source amounts and all arithmetic are kept in PostgreSQL numeric until rounded to cents.
export async function accrualPnlReport(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const from = q.from ?? DEFAULT_FROM;
  const to = q.to ?? DEFAULT_TO;
  const org = actor.orgId;
  const loc = q.location_id;
  const totals = (await sql<Row>`WITH invoice_costs AS (
      SELECT l.invoice_id, round(sum(l.quantity * COALESCE(l.unit_cost, 0)),2) AS cost
      FROM invoice_lines l WHERE l.organization_id=${org} AND l.location_id=${loc}
      GROUP BY l.invoice_id
    ), amounts AS (SELECT
      (SELECT COALESCE(sum(s.total),0) FROM pos_sales s
        WHERE s.organization_id=${org} AND s.location_id=${loc} AND s.created_at::date BETWEEN ${from}::date AND ${to}::date) AS pos_gross_sales,
      (SELECT COALESCE(sum(r.total),0) FROM pos_refunds r
        WHERE r.organization_id=${org} AND r.location_id=${loc} AND r.created_at::date BETWEEN ${from}::date AND ${to}::date) AS pos_refunds,
      (SELECT COALESCE(sum(s.tax_amount),0) FROM pos_sales s
        WHERE s.organization_id=${org} AND s.location_id=${loc} AND s.created_at::date BETWEEN ${from}::date AND ${to}::date) AS pos_sales_tax,
      (SELECT COALESCE(sum(rt.tax_amount),0) FROM pos_refund_tax_lines rt JOIN pos_refunds r ON r.id=rt.refund_id
        WHERE rt.organization_id=${org} AND rt.location_id=${loc} AND r.created_at::date BETWEEN ${from}::date AND ${to}::date) AS pos_refund_tax,
      (SELECT COALESCE(sum(l.quantity*l.unit_cost),0) FROM pos_sale_lines l JOIN pos_sales s ON s.id=l.sale_id
        WHERE l.organization_id=${org} AND l.location_id=${loc} AND s.created_at::date BETWEEN ${from}::date AND ${to}::date) AS pos_sold_cost,
      (SELECT COALESCE(sum(rl.quantity*sl.unit_cost),0) FROM pos_refund_lines rl
        JOIN pos_sale_lines sl ON sl.id=rl.sale_line_id JOIN pos_refunds r ON r.id=rl.refund_id
        WHERE rl.organization_id=${org} AND rl.location_id=${loc} AND rl.disposition='restock'
          AND r.created_at::date BETWEEN ${from}::date AND ${to}::date) AS pos_restocked_cost,
      (SELECT COALESCE(sum(i.subtotal),0) FROM invoices i
        WHERE i.organization_id=${org} AND i.location_id=${loc} AND i.created_at::date BETWEEN ${from}::date AND ${to}::date) AS invoice_issued_revenue,
      (SELECT COALESCE(sum(i.subtotal),0) FROM invoice_voids v JOIN invoices i ON i.id=v.invoice_id
        WHERE v.organization_id=${org} AND v.location_id=${loc} AND v.created_at::date BETWEEN ${from}::date AND ${to}::date) AS invoice_voided_revenue,
      (SELECT round(COALESCE(sum(c.cost),0),2) FROM invoices i LEFT JOIN invoice_costs c ON c.invoice_id=i.id
        WHERE i.organization_id=${org} AND i.location_id=${loc} AND i.created_at::date BETWEEN ${from}::date AND ${to}::date) AS invoice_issued_cost,
      (SELECT round(COALESCE(sum(c.cost),0),2) FROM invoice_voids v JOIN invoices i ON i.id=v.invoice_id LEFT JOIN invoice_costs c ON c.invoice_id=i.id
        WHERE v.organization_id=${org} AND v.location_id=${loc} AND v.created_at::date BETWEEN ${from}::date AND ${to}::date) AS invoice_voided_cost,
      (SELECT COALESCE(sum(e.amount),0) FROM expenses e LEFT JOIN expense_voids ev ON ev.expense_id=e.id
        WHERE e.organization_id=${org} AND e.location_id=${loc} AND ev.id IS NULL
          AND e.expense_date BETWEEN ${from}::date AND ${to}::date) AS expenses
    ), calculated AS (SELECT *,
      pos_gross_sales - pos_refunds - pos_sales_tax + pos_refund_tax + invoice_issued_revenue - invoice_voided_revenue AS revenue,
      round(pos_sold_cost - pos_restocked_cost + invoice_issued_cost - invoice_voided_cost,2) AS cogs
      FROM amounts)
    SELECT revenue::numeric(30,2)::text AS revenue, cogs::numeric(30,2)::text AS cogs,
      expenses::numeric(30,2)::text AS expenses, (revenue-cogs-expenses)::numeric(30,2)::text AS net,
      pos_gross_sales::numeric(30,2)::text AS pos_gross_sales, pos_refunds::numeric(30,2)::text AS pos_refunds,
      (pos_sales_tax-pos_refund_tax)::numeric(30,2)::text AS pos_sales_tax_excluded, pos_refund_tax::numeric(30,2)::text AS pos_refund_tax_excluded,
      pos_sold_cost::numeric(30,2)::text AS pos_sold_cost, pos_restocked_cost::numeric(30,2)::text AS pos_restocked_cost,
      invoice_issued_revenue::numeric(30,2)::text AS invoice_issued_revenue, invoice_voided_revenue::numeric(30,2)::text AS invoice_voided_revenue,
      invoice_issued_cost::numeric(30,2)::text AS invoice_issued_cost, invoice_voided_cost::numeric(30,2)::text AS invoice_voided_cost
    FROM calculated`.execute(db)).rows[0];
  if (!totals) throw new Error('Accrual P&L totals not returned');
  const categories = (await sql<Row>`SELECT e.category, sum(e.amount)::text AS amount, count(*)::int AS count
    FROM expenses e LEFT JOIN expense_voids ev ON ev.expense_id=e.id
    WHERE e.organization_id=${org} AND e.location_id=${loc} AND ev.id IS NULL
      AND e.expense_date BETWEEN ${from}::date AND ${to}::date
    GROUP BY e.category ORDER BY e.category`.execute(db)).rows;
  const detailKeys = ['pos_gross_sales', 'pos_refunds', 'pos_sales_tax_excluded', 'pos_refund_tax_excluded',
    'pos_sold_cost', 'pos_restocked_cost', 'invoice_issued_revenue', 'invoice_voided_revenue', 'invoice_issued_cost', 'invoice_voided_cost'];
  return {
    location_id: loc, from: q.from ?? null, to: q.to ?? null,
    revenue: totals.revenue, cogs: totals.cogs, expenses: totals.expenses, net: totals.net,
    detail: Object.fromEntries(detailKeys.map(key => [key, totals[key]])), expenses_by_category: categories,
    notes: [
      'Invoice subtotals and line costs are recorded on invoice creation and reversed on the void date, regardless of payment. Invoice tax is excluded. Missing invoice costs count as zero.',
      'POS sales and refunds use their transaction dates and exclude net sales tax. Restocked returns reverse cost; defective returns do not. Online orders are excluded. Cost detail is rounded for display; invoice costs are rounded per invoice.',
      'Expenses use the expense date and exclude voided expenses. Editing or voiding an expense can change past reports. Parts purchase expenses may overlap with item costs.',
      'Transaction dates use the database session time zone. Invoice creation may not be the date work was completed. This is not a complete accounting ledger; payables, adjustments and closed periods are not tracked.',
    ],
  };
}

// Tax liability uses frozen invoice_tax_lines and POS tax snapshots (pos_sale_tax_lines minus pos_refund_tax_lines).
// Voided invoices are excluded. POS amounts are net of refunds.
export async function taxLiabilityReport(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const from = q.from ?? DEFAULT_FROM;
  const to = q.to ?? DEFAULT_TO;
  const org = actor.orgId;
  const loc = q.location_id;
  const invoiceRows = (await sql<Row>`SELECT t.jurisdiction_level, t.jurisdiction_name, t.rate::text AS rate,
      sum(t.taxable_amount)::text AS taxable_base, sum(t.tax_amount)::text AS tax_collected, count(DISTINCT i.id)::int AS invoice_count
    FROM invoice_tax_lines t JOIN invoices i ON i.id=t.invoice_id
    WHERE i.organization_id=${org} AND i.location_id=${loc}
      AND i.created_at::date BETWEEN ${from}::date AND ${to}::date
      AND NOT EXISTS (SELECT 1 FROM invoice_voids v WHERE v.invoice_id=i.id)
    GROUP BY t.jurisdiction_level, t.jurisdiction_name, t.rate`.execute(db)).rows;
  const posSaleRows = (await sql<Row>`SELECT t.jurisdiction_level, t.jurisdiction_name, t.rate::text AS rate,
      sum(t.taxable_amount)::text AS taxable_base, sum(t.tax_amount)::text AS tax_collected, count(DISTINCT t.sale_id)::int AS sale_count
    FROM pos_sale_tax_lines t JOIN pos_sales s ON s.id=t.sale_id
    WHERE t.organization_id=${org} AND t.location_id=${loc} AND s.created_at::date BETWEEN ${from}::date AND ${to}::date
    GROUP BY t.jurisdiction_level, t.jurisdiction_name, t.rate`.execute(db)).rows;
  const posRefundRows = (await sql<Row>`SELECT t.jurisdiction_level, t.jurisdiction_name, t.rate::text AS rate,
      sum(t.taxable_amount)::text AS taxable_base, sum(t.tax_amount)::text AS tax_collected
    FROM pos_refund_tax_lines t JOIN pos_refunds r ON r.id=t.refund_id
    WHERE t.organization_id=${org} AND t.location_id=${loc} AND r.created_at::date BETWEEN ${from}::date AND ${to}::date
    GROUP BY t.jurisdiction_level, t.jurisdiction_name, t.rate`.execute(db)).rows;
  const centsOf = (value: unknown): number => Math.round(Number(value ?? 0) * 100);
  type Merged = {
    jurisdiction_level: unknown; jurisdiction_name: unknown; rate: string;
    invoiceBase: number; invoiceTax: number; invoiceCount: number;
    posBase: number; posTax: number; posSaleCount: number;
  };
  const merged = new Map<string, Merged>();
  const get = (row: Row): Merged => {
    const key = `${String(row.jurisdiction_level)}|${String(row.jurisdiction_name)}|${Number(row.rate).toFixed(6)}`;
    let item = merged.get(key);
    if (!item) {
      item = { jurisdiction_level: row.jurisdiction_level, jurisdiction_name: row.jurisdiction_name, rate: String(row.rate), invoiceBase: 0, invoiceTax: 0, invoiceCount: 0, posBase: 0, posTax: 0, posSaleCount: 0 };
      merged.set(key, item);
    }
    return item;
  };
  for (const row of invoiceRows) {
    const item = get(row);
    item.invoiceBase += centsOf(row.taxable_base); item.invoiceTax += centsOf(row.tax_collected); item.invoiceCount += Number(row.invoice_count ?? 0);
  }
  for (const row of posSaleRows) {
    const item = get(row);
    item.posBase += centsOf(row.taxable_base); item.posTax += centsOf(row.tax_collected); item.posSaleCount += Number(row.sale_count ?? 0);
  }
  for (const row of posRefundRows) {
    const item = get(row);
    item.posBase -= centsOf(row.taxable_base); item.posTax -= centsOf(row.tax_collected);
  }
  const levelOrder = ['state', 'county', 'city'];
  const rows = [...merged.values()]
    .sort((a, b) => levelOrder.indexOf(String(a.jurisdiction_level)) - levelOrder.indexOf(String(b.jurisdiction_level))
      || String(a.jurisdiction_name).localeCompare(String(b.jurisdiction_name)) || a.rate.localeCompare(b.rate))
    .map(item => {
      const invoiceBase = item.invoiceBase / 100; const invoiceTax = item.invoiceTax / 100;
      const posBase = item.posBase / 100; const posTax = item.posTax / 100;
      return {
        jurisdiction_level: item.jurisdiction_level, jurisdiction_name: item.jurisdiction_name, rate: item.rate,
        taxable_base: (invoiceBase + posBase).toFixed(2), tax_collected: (invoiceTax + posTax).toFixed(2), invoice_count: item.invoiceCount,
        invoice_taxable_base: invoiceBase.toFixed(2), invoice_tax_collected: invoiceTax.toFixed(2),
        pos_taxable_base: posBase.toFixed(2), pos_tax_collected: posTax.toFixed(2), pos_sale_count: item.posSaleCount,
      };
    });
  const total = rows.reduce((sum, row) => sum + Number(row.tax_collected), 0);
  return {
    location_id: q.location_id, from: q.from ?? null, to: q.to ?? null, rows, total_tax_collected: total.toFixed(2),
    note: 'Invoice and POS tax snapshots. Voided invoices are excluded. POS amounts are net of refunds.',
  };
}

const FILING_NOTE = 'Prepared from frozen invoice and POS tax snapshots. Voided invoices are excluded and POS amounts are net of refunds. This worksheet is not an official government form; confirm amounts and format with the tax authority before filing.';

export async function taxFilingForms(db: Kysely<unknown>, p: Principal | null, q: FilingQuery): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await taxLiabilityReport(db, p, { location_id: q.location_id, from: q.from, to: q.to });
  const location = (await sql<{ name: string }>`SELECT name FROM locations
    WHERE organization_id=${p.orgId} AND id=${q.location_id}`.execute(db)).rows[0];
  const layoutRows = (await sql<Row>`SELECT jurisdiction_level, jurisdiction_name, form_title, form_number,
      account_reference, fields, footer_text
    FROM tax_form_layouts WHERE organization_id=${p.orgId} AND location_id=${q.location_id}`.execute(db)).rows;
  const forms = Array.isArray(report.rows) ? (report.rows as Row[]).map(form => {
    const layout = layoutRows.find(item => item.jurisdiction_level === form.jurisdiction_level
      && item.jurisdiction_name === form.jurisdiction_name);
    return layout ? { ...form, layout } : form;
  }) : [];
  return {
    location_id: q.location_id, location_name: location?.name ?? '', from: q.from, to: q.to,
    generated_at: new Date().toISOString(), form_count: forms.length, forms,
    total_tax_collected: report.total_tax_collected ?? '0.00', note: FILING_NOTE,
  };
}

export async function taxFilingPacket(db: Kysely<unknown>, p: Principal | null, q: FilingQuery): Promise<{ html: string; filename: string; csp: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const packet = await taxFilingForms(db, p, q);
  const branding = await getBranding(db, q.location_id);
  const location = (await sql<Row>`SELECT name, address_line1, address_line2, city, region, county, postal_code, country, phone, email
    FROM locations WHERE organization_id=${p.orgId} AND id=${q.location_id}`.execute(db)).rows[0] ?? {};
  return { html: taxFilingHtml(packet, branding, location), filename: `tax-filing-${q.from}-${q.to}.html`, csp: taxFilingCsp };
}

// Cash flow definitions (per location, inside the date range, from stored rows only; dates use the database session time zone):
// Inflows  = POS cash and card sale tenders + invoice payments by method + customer deposits received by method.
// Outflows = POS cash and card refund tenders + unapplied deposit refunds by method + non-voided expenses (method other).
// Net      = Inflows - Outflows. Store credit issue and redemption are excluded because they do not move cash.
const cashFlowMethodOrder = ['cash', 'card', 'check', 'bank_transfer', 'other'];
const cashFlowInflowOrder = ['pos_sales', 'invoice_payments', 'deposits_received'];
const cashFlowOutflowOrder = ['pos_refunds', 'deposit_refunds', 'expenses'];

function cashFlowRows(rows: Row[], direction: 'in' | 'out'): { rows: Row[]; totalCents: number } {
  const order = direction === 'in' ? cashFlowInflowOrder : cashFlowOutflowOrder;
  const merged = new Map<string, { category: string; method: string; cents: number; count: number }>();
  for (const row of rows) {
    if (String(row.direction) !== direction) continue;
    const category = String(row.category);
    const method = String(row.method);
    const key = `${category}|${method}`;
    const item = merged.get(key) ?? { category, method, cents: 0, count: 0 };
    item.cents += Math.round(Number(row.amount ?? 0) * 100);
    item.count += Number(row.count ?? 0);
    merged.set(key, item);
  }
  const sorted = [...merged.values()].sort((a, b) =>
    order.indexOf(a.category) - order.indexOf(b.category)
    || cashFlowMethodOrder.indexOf(a.method) - cashFlowMethodOrder.indexOf(b.method)
    || a.method.localeCompare(b.method));
  const totalCents = sorted.reduce((sum, item) => sum + item.cents, 0);
  return {
    rows: sorted.map(item => ({ category: item.category, method: item.method, amount: (item.cents / 100).toFixed(2), count: item.count })),
    totalCents,
  };
}

export async function cashFlowReport(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const from = q.from ?? DEFAULT_FROM;
  const to = q.to ?? DEFAULT_TO;
  const org = actor.orgId;
  const loc = q.location_id;
  const movements = (await sql<Row>`WITH movements AS (
      SELECT CASE WHEN p.sale_id IS NOT NULL THEN 'in' ELSE 'out' END AS direction,
        CASE WHEN p.sale_id IS NOT NULL THEN 'pos_sales' ELSE 'pos_refunds' END AS category,
        p.tender_type AS method, p.amount AS amount, 1 AS count
      FROM pos_payments p
      WHERE p.organization_id=${org} AND p.location_id=${loc} AND p.tender_type IN ('cash','card')
        AND p.created_at::date BETWEEN ${from}::date AND ${to}::date
      UNION ALL
      SELECT 'in', 'invoice_payments', method, amount, 1 FROM invoice_payments
      WHERE organization_id=${org} AND location_id=${loc} AND created_at::date BETWEEN ${from}::date AND ${to}::date
      UNION ALL
      SELECT 'in', 'deposits_received', method, amount, 1 FROM invoice_deposits
      WHERE organization_id=${org} AND location_id=${loc} AND created_at::date BETWEEN ${from}::date AND ${to}::date
      UNION ALL
      SELECT 'out', 'deposit_refunds', method, amount, 1 FROM invoice_deposit_refunds
      WHERE organization_id=${org} AND location_id=${loc} AND created_at::date BETWEEN ${from}::date AND ${to}::date
      UNION ALL
      SELECT 'out', 'expenses', 'other', e.amount, 1 FROM expenses e LEFT JOIN expense_voids ev ON ev.expense_id=e.id
      WHERE e.organization_id=${org} AND e.location_id=${loc} AND ev.id IS NULL
        AND e.expense_date BETWEEN ${from}::date AND ${to}::date)
    SELECT direction, category, method, sum(amount)::text AS amount, count(*)::int AS count
    FROM movements GROUP BY direction, category, method`.execute(db)).rows;
  const inflows = cashFlowRows(movements, 'in');
  const outflows = cashFlowRows(movements, 'out');
  const money = (cents: number): string => (cents / 100).toFixed(2);
  return {
    location_id: loc, from: q.from ?? null, to: q.to ?? null,
    inflows: inflows.rows, outflows: outflows.rows,
    inflow_total: money(inflows.totalCents), outflow_total: money(outflows.totalCents),
    net_cash_flow: money(inflows.totalCents - outflows.totalCents),
    notes: [
      'Inflows are POS cash and card sale tenders, invoice payments by method, and customer deposits received by method. Outflows are POS cash and card refund tenders, unapplied deposit refunds by method, and non-voided expenses.',
      'Store credit issued and redeemed is excluded because it does not move cash. Voided expenses are excluded. Expenses have no stored payment method and show under other.',
      'POS and invoice rows use the database date of the transaction; expenses use the expense date. Taxes remitted and vendor bills paid are not tracked.',
    ],
  };
}

// Activity is dated by each original invoice, sale, void, or refund, not by current invoice status.
export async function taxActivityReport(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<Row> {
  if (q.from && q.to && q.from > q.to) throw new PlatformError('from must not be after to', 400);
  const actor = await access(db, p, q.location_id);
  const org = actor.orgId;
  const loc = q.location_id;
  const from = q.from ?? DEFAULT_FROM;
  const to = q.to ?? DEFAULT_TO;
  const result = (await sql<{ rows: Row[]; total_net_tax: string }>`WITH activity AS (
      SELECT t.jurisdiction_level, t.jurisdiction_name, t.rate, 'invoice' AS kind, t.tax_amount
      FROM invoice_tax_lines t JOIN invoices i ON i.id=t.invoice_id AND i.organization_id=t.organization_id AND i.location_id=t.location_id
      WHERE t.organization_id=${org} AND t.location_id=${loc} AND i.created_at::date BETWEEN ${from}::date AND ${to}::date
      UNION ALL
      SELECT t.jurisdiction_level, t.jurisdiction_name, t.rate, 'void', t.tax_amount
      FROM invoice_tax_lines t JOIN invoice_voids v ON v.invoice_id=t.invoice_id AND v.organization_id=t.organization_id AND v.location_id=t.location_id
      WHERE t.organization_id=${org} AND t.location_id=${loc} AND v.created_at::date BETWEEN ${from}::date AND ${to}::date
      UNION ALL
      SELECT t.jurisdiction_level, t.jurisdiction_name, t.rate, 'pos', t.tax_amount
      FROM pos_sale_tax_lines t JOIN pos_sales s ON s.id=t.sale_id AND s.organization_id=t.organization_id AND s.location_id=t.location_id
      WHERE t.organization_id=${org} AND t.location_id=${loc} AND s.created_at::date BETWEEN ${from}::date AND ${to}::date
      UNION ALL
      SELECT t.jurisdiction_level, t.jurisdiction_name, t.rate, 'refund', t.tax_amount
      FROM pos_refund_tax_lines t JOIN pos_refunds r ON r.id=t.refund_id AND r.organization_id=t.organization_id AND r.location_id=t.location_id
      WHERE t.organization_id=${org} AND t.location_id=${loc} AND r.created_at::date BETWEEN ${from}::date AND ${to}::date
    ), totals AS (
      SELECT jurisdiction_level, jurisdiction_name, rate,
        COALESCE(sum(tax_amount) FILTER (WHERE kind='invoice'),0) AS invoice_tax,
        COALESCE(sum(tax_amount) FILTER (WHERE kind='pos'),0) AS pos_tax,
        COALESCE(sum(tax_amount) FILTER (WHERE kind='void'),0) AS voided_invoice_tax,
        COALESCE(sum(tax_amount) FILTER (WHERE kind='refund'),0) AS pos_refund_tax
      FROM activity GROUP BY jurisdiction_level, jurisdiction_name, rate
    ), net AS (
      SELECT *, invoice_tax + pos_tax - voided_invoice_tax - pos_refund_tax AS net_tax FROM totals
    ) SELECT COALESCE((SELECT json_agg(json_build_object(
        'jurisdiction_level', jurisdiction_level, 'jurisdiction_name', jurisdiction_name, 'rate', rate::text,
        'invoice_tax', invoice_tax::numeric(30,2)::text, 'pos_tax', pos_tax::numeric(30,2)::text,
        'voided_invoice_tax', voided_invoice_tax::numeric(30,2)::text, 'pos_refund_tax', pos_refund_tax::numeric(30,2)::text,
        'net_tax', net_tax::numeric(30,2)::text
      ) ORDER BY CASE jurisdiction_level WHEN 'state' THEN 0 WHEN 'county' THEN 1 ELSE 2 END, jurisdiction_name, rate) FROM net), '[]'::json) AS rows,
      (SELECT COALESCE(sum(net_tax),0)::numeric(30,2)::text FROM net) AS total_net_tax`.execute(db)).rows[0];
  if (!result) throw new Error('Tax activity totals not returned');
  return {
    location_id: loc, from: q.from ?? null, to: q.to ?? null, rows: result.rows, total_net_tax: result.total_net_tax,
    notes: [
      'Invoice tax is recorded when an invoice is issued, not necessarily when it is paid. Voided invoice tax is reversed on the void date; POS tax and refund tax use the sale and refund dates.',
      'Dates use the database session time zone. Transaction timestamps use database transaction-start time, not commit time.',
      'Tax remittances are not recorded. This is not tax due and is not a filing worksheet.',
    ],
  };
}

// Store credit balances come from the immutable POS credit ledger, not the current credit balance.
export async function storeCreditReport(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<Row> {
  if (q.from && q.to && q.from > q.to) throw new PlatformError('from must not be after to', 400);
  const actor = await access(db, p, q.location_id);
  const from = q.from ?? DEFAULT_FROM;
  const to = q.to ?? DEFAULT_TO;
  const totals = (await sql<Row>`WITH totals AS (
      SELECT
        COALESCE(sum(CASE WHEN kind='issue' THEN amount ELSE -amount END)
          FILTER (WHERE ${q.from !== undefined} AND created_at::date < ${from}::date), 0) AS opening_balance,
        COALESCE(sum(amount) FILTER (WHERE kind='issue' AND created_at::date BETWEEN ${from}::date AND ${to}::date), 0) AS issued,
        COALESCE(sum(amount) FILTER (WHERE kind='redeem' AND created_at::date BETWEEN ${from}::date AND ${to}::date), 0) AS redeemed,
        count(*) FILTER (WHERE kind='issue' AND created_at::date BETWEEN ${from}::date AND ${to}::date)::int AS issued_count,
        count(*) FILTER (WHERE kind='redeem' AND created_at::date BETWEEN ${from}::date AND ${to}::date)::int AS redeemed_count
      FROM store_credit_transactions
      WHERE organization_id=${actor.orgId} AND location_id=${q.location_id} AND created_at::date <= ${to}::date
    ) SELECT opening_balance::numeric(30,2)::text AS opening_balance,
      issued::numeric(30,2)::text AS issued, redeemed::numeric(30,2)::text AS redeemed,
      (opening_balance + issued - redeemed)::numeric(30,2)::text AS closing_balance, issued_count, redeemed_count
    FROM totals`.execute(db)).rows[0];
  if (!totals) throw new Error('Store credit totals not returned');
  return {
    location_id: q.location_id, from: q.from ?? null, to: q.to ?? null,
    opening_balance: totals.opening_balance, issued: totals.issued, redeemed: totals.redeemed,
    closing_balance: totals.closing_balance, issued_count: totals.issued_count, redeemed_count: totals.redeemed_count,
    notes: [
      'Transaction dates use the database session time zone. The opening balance is issued credit less redeemed credit before the start date; without a start date it is zero.',
      'Amounts include refund tax. This report covers POS store credit only; issuing or redeeming credit is not cash flow or new revenue, and this is not a complete liability ledger.',
    ],
  };
}

// Deposit balances use recorded movements, including applications to voided invoices.
export async function customerDepositsReport(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<Row> {
  if (q.from && q.to && q.from > q.to) throw new PlatformError('from must not be after to', 400);
  const actor = await access(db, p, q.location_id);
  const from = q.from ?? DEFAULT_FROM;
  const to = q.to ?? DEFAULT_TO;
  const org = actor.orgId;
  const loc = q.location_id;
  const totals = (await sql<Row>`WITH movements AS (
      SELECT 'received' AS kind, amount, created_at FROM invoice_deposits
        WHERE organization_id=${org} AND location_id=${loc} AND created_at::date <= ${to}::date
      UNION ALL
      SELECT 'applied', amount, created_at FROM invoice_deposit_applications
        WHERE organization_id=${org} AND location_id=${loc} AND created_at::date <= ${to}::date
      UNION ALL
      SELECT 'unapplied', amount, created_at FROM invoice_deposit_unapplications
        WHERE organization_id=${org} AND location_id=${loc} AND created_at::date <= ${to}::date
      UNION ALL
      SELECT 'refunded', amount, created_at FROM invoice_deposit_refunds
        WHERE organization_id=${org} AND location_id=${loc} AND created_at::date <= ${to}::date
    ), totals AS (
      SELECT COALESCE(sum(CASE WHEN kind IN ('received', 'unapplied') THEN amount ELSE -amount END)
          FILTER (WHERE ${q.from !== undefined} AND created_at::date < ${from}::date), 0) AS opening_balance,
        COALESCE(sum(amount) FILTER (WHERE kind='received' AND created_at::date BETWEEN ${from}::date AND ${to}::date), 0) AS received,
        COALESCE(sum(amount) FILTER (WHERE kind='applied' AND created_at::date BETWEEN ${from}::date AND ${to}::date), 0) AS applied,
        COALESCE(sum(amount) FILTER (WHERE kind='unapplied' AND created_at::date BETWEEN ${from}::date AND ${to}::date), 0) AS unapplied,
        COALESCE(sum(amount) FILTER (WHERE kind='refunded' AND created_at::date BETWEEN ${from}::date AND ${to}::date), 0) AS refunded,
        count(*) FILTER (WHERE kind='received' AND created_at::date BETWEEN ${from}::date AND ${to}::date)::int AS received_count,
        count(*) FILTER (WHERE kind='applied' AND created_at::date BETWEEN ${from}::date AND ${to}::date)::int AS applied_count,
        count(*) FILTER (WHERE kind='unapplied' AND created_at::date BETWEEN ${from}::date AND ${to}::date)::int AS unapplied_count,
        count(*) FILTER (WHERE kind='refunded' AND created_at::date BETWEEN ${from}::date AND ${to}::date)::int AS refunded_count
      FROM movements
    ) SELECT opening_balance::numeric(30,2)::text AS opening_balance,
      received::numeric(30,2)::text AS received, applied::numeric(30,2)::text AS applied,
      unapplied::numeric(30,2)::text AS unapplied, refunded::numeric(30,2)::text AS refunded,
      (opening_balance + received - applied + unapplied - refunded)::numeric(30,2)::text AS closing_balance,
      received_count, applied_count, unapplied_count, refunded_count FROM totals`.execute(db)).rows[0];
  if (!totals) throw new Error('Customer deposit totals not returned');
  return {
    location_id: loc, from: q.from ?? null, to: q.to ?? null,
    opening_balance: totals.opening_balance, received: totals.received, applied: totals.applied,
    unapplied: totals.unapplied, refunded: totals.refunded, closing_balance: totals.closing_balance,
    received_count: totals.received_count, applied_count: totals.applied_count,
    unapplied_count: totals.unapplied_count, refunded_count: totals.refunded_count,
    notes: [
      'Transaction timestamps use the database transaction-start time; dates use the database session time zone. Without a start date the opening balance is zero.',
      'Amounts are gross. Invoice voids do not reverse deposit applications; a later unapplication restores the balance.',
      'This report excludes POS store credit and is not a complete liability ledger.',
    ],
  };
}

// Select the last recorded state before filtering by expense date; later changes can move an expense between periods.
export async function expenseHistoryReport(db: Kysely<unknown>, p: Principal | null, q: ExpenseHistoryQuery): Promise<Row> {
  if (q.from && q.to && q.from > q.to) throw new PlatformError('from must not be after to', 400);
  const actor = await access(db, p, q.location_id);
  const result = (await sql<Row>`WITH cutoff AS (
      SELECT COALESCE(${q.as_of ?? null}::date, CURRENT_DATE) AS as_of
    ), history AS (
      SELECT h.* FROM expense_history h
      WHERE h.organization_id=${actor.orgId} AND h.location_id=${q.location_id}
    ), selected AS (
      SELECT DISTINCT ON (h.expense_id) h.* FROM history h CROSS JOIN cutoff
      WHERE h.recorded_at::date <= cutoff.as_of
      ORDER BY h.expense_id, h.sequence DESC
    ), states AS (
      SELECT s.*, EXISTS (SELECT 1 FROM history h CROSS JOIN cutoff
        WHERE h.expense_id=s.expense_id AND h.sequence < s.sequence AND h.recorded_at::date > cutoff.as_of) AS order_uncertain
      FROM selected s
    ), visible AS (
      SELECT * FROM states
      WHERE event_type <> 'voided' AND void_reason IS NULL
        AND expense_date BETWEEN ${q.from ?? DEFAULT_FROM}::date AND ${q.to ?? DEFAULT_TO}::date
    )
    SELECT to_char(cutoff.as_of, 'YYYY-MM-DD') AS as_of,
      COALESCE((SELECT json_agg(json_build_object(
        'expense_id', expense_id, 'expense_date', to_char(expense_date, 'YYYY-MM-DD'),
        'category', category, 'description', description, 'amount', amount::numeric(30,2)::text,
        'tax_amount', tax_amount::numeric(30,2)::text, 'event_type', event_type,
        'recorded_at', recorded_at, 'order_uncertain', order_uncertain
      ) ORDER BY expense_date, expense_id) FROM visible), '[]'::json) AS rows,
      (SELECT COALESCE(sum(amount),0)::numeric(30,2)::text FROM visible) AS total_amount,
      (SELECT count(*)::int FROM visible) AS expense_count,
      (SELECT count(DISTINCT expense_id)::int FROM history h WHERE h.event_type='baseline' AND h.recorded_at::date > cutoff.as_of) AS missing_baseline_count,
      (SELECT count(*)::int FROM states WHERE order_uncertain) AS order_uncertain_count
    FROM cutoff`.execute(db)).rows[0];
  if (!result) throw new Error('Expense history report not returned');
  return {
    location_id: q.location_id, from: q.from ?? null, to: q.to ?? null, as_of: result.as_of,
    rows: result.rows, total_amount: result.total_amount, expense_count: result.expense_count,
    missing_baseline_count: result.missing_baseline_count, order_uncertain_count: result.order_uncertain_count,
    notes: [
      'Starting snapshots show only the state at upgrade. Earlier edits and void timing are unknown, even when the selected date is after the starting snapshot. Starting snapshots after the selected date are excluded and counted across the whole location.',
      'Recorded dates use the database session time zone; timestamps use transaction-start time, not commit time. Late commits may change this report. An excluded later-dated snapshot with an earlier sequence makes the selected state uncertain; the warning count covers the whole location, including voided and out-of-range expenses.',
      'The total sums recorded expense amounts. Tax amounts are shown separately and are not added; the records do not establish whether an amount includes tax. This is not a complete historical record or a full profit and loss report.',
    ],
  };
}

// Shared dated invoice balances keep the receivables and invoice age reports consistent.
function invoiceBalanceCtes(org: string, loc: string, asOf: string | undefined) {
  return sql`WITH cutoff AS (
      SELECT COALESCE(${asOf ?? null}::date, CURRENT_DATE) AS as_of
    ), movements AS (
      SELECT invoice_id, 'payments' AS kind, amount FROM invoice_payments, cutoff
        WHERE organization_id=${org} AND location_id=${loc} AND created_at::date <= cutoff.as_of
      UNION ALL
      SELECT invoice_id, 'applied', amount FROM invoice_deposit_applications, cutoff
        WHERE organization_id=${org} AND location_id=${loc} AND created_at::date <= cutoff.as_of
      UNION ALL
      SELECT invoice_id, 'unapplied', amount FROM invoice_deposit_unapplications, cutoff
        WHERE organization_id=${org} AND location_id=${loc} AND created_at::date <= cutoff.as_of
    ), totals AS (
      SELECT invoice_id,
        COALESCE(sum(amount) FILTER (WHERE kind='payments'), 0) AS payments,
        COALESCE(sum(amount) FILTER (WHERE kind='applied'), 0) AS applied,
        COALESCE(sum(amount) FILTER (WHERE kind='unapplied'), 0) AS unapplied
      FROM movements GROUP BY invoice_id
    ), balances AS (
      SELECT i.id AS invoice_id, i.number, i.customer_name, i.created_at::date AS issued_date, i.total,
        COALESCE(t.payments, 0) AS payments, COALESCE(t.applied, 0) AS applied, COALESCE(t.unapplied, 0) AS unapplied,
        i.total - COALESCE(t.payments, 0) - COALESCE(t.applied, 0) + COALESCE(t.unapplied, 0) AS balance_due
      FROM invoices i CROSS JOIN cutoff LEFT JOIN totals t ON t.invoice_id=i.id
      WHERE i.organization_id=${org} AND i.location_id=${loc} AND i.created_at::date <= cutoff.as_of
        AND NOT EXISTS (SELECT 1 FROM invoice_voids v WHERE v.invoice_id=i.id
          AND v.organization_id=${org} AND v.location_id=${loc} AND v.created_at::date <= cutoff.as_of)
    ), outstanding AS (SELECT * FROM balances WHERE balance_due <> 0)`;
}

// Invoice balances as of a database-session date, based on recorded transactions.
export async function invoiceReceivablesReport(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const loc = q.location_id;
  const result = (await sql<Row>`${invoiceBalanceCtes(actor.orgId, loc, q.as_of)}
    SELECT to_char(cutoff.as_of, 'YYYY-MM-DD') AS as_of,
      COALESCE((SELECT json_agg(json_build_object(
        'invoice_id', invoice_id, 'number', number::text, 'customer_name', customer_name,
        'issued_date', to_char(issued_date, 'YYYY-MM-DD'), 'total', total::numeric(30,2)::text,
        'payments', payments::numeric(30,2)::text, 'applied', applied::numeric(30,2)::text,
        'unapplied', unapplied::numeric(30,2)::text, 'balance_due', balance_due::numeric(30,2)::text
      ) ORDER BY issued_date, number, invoice_id) FROM outstanding), '[]'::json) AS rows,
      (SELECT COALESCE(sum(balance_due), 0)::numeric(30,2)::text FROM outstanding) AS outstanding_balance,
      (SELECT count(*)::int FROM outstanding) AS invoice_count
    FROM cutoff`.execute(db)).rows[0];
  if (!result) throw new Error('Invoice receivables not returned');
  return {
    location_id: loc, as_of: result.as_of, rows: result.rows,
    outstanding_balance: result.outstanding_balance, invoice_count: result.invoice_count,
    notes: [
      'Amounts are gross and include tax. Balance due is invoice total minus payments and deposit applications plus deposit unapplications recorded through the as-of date.',
      'Transaction timestamps use database transaction-start time; dates use the database session time zone. Invoices voided on or before the as-of date are excluded.',
      'Negative balances are included and reduce the signed total. This report covers invoice receivables only and is not a complete balance sheet.',
    ],
  };
}

export async function invoiceAgeReport(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const result = (await sql<Row>`${invoiceBalanceCtes(actor.orgId, q.location_id, q.as_of)}, aged AS (
      SELECT o.*, (cutoff.as_of - o.issued_date)::int AS age_days,
        CASE WHEN o.balance_due < 0 THEN 'negative'
          WHEN cutoff.as_of - o.issued_date <= 30 THEN '0-30'
          WHEN cutoff.as_of - o.issued_date <= 60 THEN '31-60'
          WHEN cutoff.as_of - o.issued_date <= 90 THEN '61-90'
          ELSE '91+' END AS bucket
      FROM outstanding o CROSS JOIN cutoff
    ), bucket_order AS (
      SELECT * FROM (VALUES (1,'0-30'), (2,'31-60'), (3,'61-90'), (4,'91+'), (5,'negative')) AS b(ordinal,bucket)
    ), bucket_totals AS (
      SELECT b.ordinal, b.bucket, COALESCE(sum(a.balance_due),0) AS amount, count(a.invoice_id)::int AS count
      FROM bucket_order b LEFT JOIN aged a ON a.bucket=b.bucket GROUP BY b.ordinal,b.bucket
    ) SELECT to_char(cutoff.as_of,'YYYY-MM-DD') AS as_of,
      COALESCE((SELECT json_agg(json_build_object('invoice_id',invoice_id,'number',number::text,
        'customer_name',customer_name,'issued_date',to_char(issued_date,'YYYY-MM-DD'),
        'age_days',age_days,'bucket',bucket,'balance_due',balance_due::numeric(30,2)::text)
        ORDER BY issued_date,number,invoice_id) FROM aged),'[]'::json) AS rows,
      (SELECT json_agg(json_build_object('bucket',bucket,'amount',amount::numeric(30,2)::text,'count',count)
        ORDER BY ordinal) FROM bucket_totals) AS buckets,
      (SELECT COALESCE(sum(balance_due) FILTER (WHERE balance_due > 0),0)::numeric(30,2)::text FROM aged) AS positive_total,
      (SELECT COALESCE(sum(balance_due) FILTER (WHERE balance_due < 0),0)::numeric(30,2)::text FROM aged) AS negative_total,
      (SELECT COALESCE(sum(balance_due),0)::numeric(30,2)::text FROM aged) AS net_total
    FROM cutoff`.execute(db)).rows[0];
  if (!result) throw new Error('Invoice age totals not returned');
  return {
    location_id: q.location_id, as_of: result.as_of, rows: result.rows, buckets: result.buckets,
    positive_total: result.positive_total, negative_total: result.negative_total, net_total: result.net_total,
    notes: [
      'Age is calendar days since issue, not days overdue. Invoices do not have due dates.',
      'Balances are gross and include tax: invoice total minus payments and deposit applications plus unapplications through the as-of date. Invoices voided by that date are excluded. Negative balances are separate and reduce the signed net total.',
      'Dates use the database session time zone; timestamps use database transaction-start time, not commit time. This is not a complete balance sheet.',
    ],
  };
}

// Liability balances as of a date: store credit and unapplied deposits from recorded transactions only.
export async function liabilityBalancesReport(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const org = actor.orgId;
  const loc = q.location_id;
  const totals = (await sql<Row>`WITH cutoff AS (
      SELECT COALESCE(${q.as_of ?? null}::date, CURRENT_DATE) AS as_of
    ), credit AS (
      SELECT COALESCE(sum(CASE WHEN s.kind='issue' THEN s.amount ELSE -s.amount END),0) AS balance
      FROM store_credit_transactions s CROSS JOIN cutoff
      WHERE s.organization_id=${org} AND s.location_id=${loc} AND s.created_at::date <= cutoff.as_of
    ), deposits AS (
      SELECT
        COALESCE((SELECT sum(d.amount) FROM invoice_deposits d CROSS JOIN cutoff
          WHERE d.organization_id=${org} AND d.location_id=${loc} AND d.created_at::date <= cutoff.as_of), 0)
        + COALESCE((SELECT sum(u.amount) FROM invoice_deposit_unapplications u CROSS JOIN cutoff
          WHERE u.organization_id=${org} AND u.location_id=${loc} AND u.created_at::date <= cutoff.as_of), 0)
        - COALESCE((SELECT sum(a.amount) FROM invoice_deposit_applications a CROSS JOIN cutoff
          WHERE a.organization_id=${org} AND a.location_id=${loc} AND a.created_at::date <= cutoff.as_of), 0)
        - COALESCE((SELECT sum(r.amount) FROM invoice_deposit_refunds r CROSS JOIN cutoff
          WHERE r.organization_id=${org} AND r.location_id=${loc} AND r.created_at::date <= cutoff.as_of), 0) AS balance
    ) SELECT to_char(cutoff.as_of,'YYYY-MM-DD') AS as_of,
      credit.balance::numeric(30,2)::text AS store_credit_balance,
      deposits.balance::numeric(30,2)::text AS deposit_balance,
      (credit.balance + deposits.balance)::numeric(30,2)::text AS total_balance
    FROM cutoff, credit, deposits`.execute(db)).rows[0];
  if (!totals) throw new Error('Liability balances not returned');
  return {
    location_id: loc, as_of: totals.as_of,
    store_credit_balance: totals.store_credit_balance,
    deposit_balance: totals.deposit_balance,
    total_balance: totals.total_balance,
    notes: [
      'Balances are the net of recorded transactions through the as-of date. Store credit is issued minus redeemed; customer deposits are received plus unapplications minus applications and refunds.',
      'Store credit amounts include refund tax. Deposit amounts are gross. Invoice voids do not reverse deposit applications.',
      'Dates use the database session time zone; timestamps use transaction-start time, not commit time. This report does not include invoice receivables, sales tax, or other liabilities, and it is not a complete balance sheet.',
    ],
  };
}

// CSV export helper: quotes commas, quotes, and newlines, and blocks spreadsheet formulas in text cells.
export function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+@\t\r]/.test(text) || (text.startsWith('-') && !/^-\d+(?:\.\d+)?$/.test(text))) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export async function storeCreditCsv(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<string> {
  const report = await storeCreditReport(db, p, q);
  const lines = ['section,key,value,count'];
  const add = (section: string, key: unknown, value: unknown, count: unknown = '') => {
    lines.push([section, key, value, count].map(csvCell).join(','));
  };
  add('report', 'location_id', report.location_id);
  add('report', 'from', report.from ?? '');
  add('report', 'to', report.to ?? '');
  add('summary', 'opening_balance', report.opening_balance);
  add('summary', 'issued', report.issued, report.issued_count);
  add('summary', 'redeemed', report.redeemed, report.redeemed_count);
  add('summary', 'closing_balance', report.closing_balance);
  const notes = Array.isArray(report.notes) ? report.notes : [];
  for (const note of notes) add('note', '', note);
  return `${lines.join('\n')}\n`;
}

export async function customerDepositsCsv(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<string> {
  const report = await customerDepositsReport(db, p, q);
  const lines = ['section,key,value,count'];
  const add = (section: string, key: unknown, value: unknown, count: unknown = '') => {
    lines.push([section, key, value, count].map(csvCell).join(','));
  };
  add('report', 'location_id', report.location_id);
  add('report', 'from', report.from ?? '');
  add('report', 'to', report.to ?? '');
  add('summary', 'opening_balance', report.opening_balance);
  for (const key of ['received', 'applied', 'unapplied', 'refunded']) add('summary', key, report[key], report[`${key}_count`]);
  add('summary', 'closing_balance', report.closing_balance);
  const notes = Array.isArray(report.notes) ? report.notes : [];
  for (const note of notes) add('note', '', note);
  return `${lines.join('\n')}\n`;
}

export async function invoiceReceivablesCsv(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<string> {
  const report = await invoiceReceivablesReport(db, p, q);
  const lines = ['section,key,value,invoice_id,number,customer_name,issued_date,total,payments,applied,unapplied,balance_due'];
  const add = (values: unknown[]) => lines.push(values.map(csvCell).join(','));
  add(['report', 'location_id', report.location_id]);
  add(['report', 'as_of', report.as_of]);
  add(['summary', 'outstanding_balance', report.outstanding_balance]);
  add(['summary', 'invoice_count', report.invoice_count]);
  const rows = Array.isArray(report.rows) ? report.rows as Row[] : [];
  for (const row of rows) add(['invoice', '', '', row.invoice_id, row.number, row.customer_name, row.issued_date,
    row.total, row.payments, row.applied, row.unapplied, row.balance_due]);
  const notes = Array.isArray(report.notes) ? report.notes : [];
  for (const note of notes) add(['note', '', note]);
  return `${lines.join('\n')}\n`;
}

export async function expenseHistoryCsv(db: Kysely<unknown>, p: Principal | null, q: ExpenseHistoryQuery): Promise<string> {
  const report = await expenseHistoryReport(db, p, q);
  const lines = ['section,key,value,expense_id,expense_date,category,description,amount,tax_amount,event_type,recorded_at,order_uncertain'];
  const add = (values: unknown[]) => lines.push(values.map(csvCell).join(','));
  for (const key of ['location_id', 'from', 'to', 'as_of']) add(['report', key, report[key] ?? '']);
  for (const key of ['total_amount', 'expense_count', 'missing_baseline_count', 'order_uncertain_count']) add(['summary', key, report[key]]);
  for (const row of Array.isArray(report.rows) ? report.rows as Row[] : []) {
    add(['expense', '', '', row.expense_id, row.expense_date, row.category, row.description,
      row.amount, row.tax_amount, row.event_type, row.recorded_at, row.order_uncertain]);
  }
  for (const note of Array.isArray(report.notes) ? report.notes : []) add(['note', '', note]);
  return `${lines.join('\n')}\n`;
}

export async function invoiceAgeCsv(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<string> {
  const report = await invoiceAgeReport(db, p, q);
  const lines = ['section,key,value,count,invoice_id,number,customer_name,issued_date,age_days,bucket,balance_due'];
  const add = (values: unknown[]) => lines.push(values.map(csvCell).join(','));
  add(['report', 'location_id', report.location_id]);
  add(['report', 'as_of', report.as_of]);
  for (const bucket of Array.isArray(report.buckets) ? report.buckets as Row[] : []) add(['bucket', bucket.bucket, bucket.amount, bucket.count]);
  for (const key of ['positive_total', 'negative_total', 'net_total']) add(['summary', key, report[key]]);
  for (const row of Array.isArray(report.rows) ? report.rows as Row[] : []) {
    add(['invoice', '', '', '', row.invoice_id, row.number, row.customer_name, row.issued_date, row.age_days, row.bucket, row.balance_due]);
  }
  for (const note of Array.isArray(report.notes) ? report.notes : []) add(['note', '', note]);
  return `${lines.join('\n')}\n`;
}

export async function liabilityBalancesCsv(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<string> {
  const report = await liabilityBalancesReport(db, p, q);
  const lines = ['section,key,value'];
  const add = (...values: unknown[]) => lines.push(values.map(csvCell).join(','));
  add('report', 'location_id', report.location_id);
  add('report', 'as_of', report.as_of);
  add('summary', 'store_credit_balance', report.store_credit_balance);
  add('summary', 'deposit_balance', report.deposit_balance);
  add('summary', 'total_balance', report.total_balance);
  for (const note of Array.isArray(report.notes) ? report.notes : []) add('note', '', note);
  return `${lines.join('\n')}\n`;
}

export async function pnlCsv(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<string> {
  const report = await pnlReport(db, p, q);
  const lines = ['section,key,value,count'];
  const add = (section: string, key: unknown, value: unknown, count: unknown = '') => {
    lines.push([section, key, value, count].map(csvCell).join(','));
  };
  add('report', 'location_id', report.location_id);
  add('report', 'from', report.from ?? '');
  add('report', 'to', report.to ?? '');
  for (const key of ['revenue', 'cogs', 'expenses', 'net']) add('summary', key, report[key]);
  const detail = report.detail;
  if (typeof detail === 'object' && detail !== null) {
    for (const [key, value] of Object.entries(detail as Row)) add('detail', key, value);
  }
  const categories = Array.isArray(report.expenses_by_category) ? report.expenses_by_category as Row[] : [];
  for (const row of categories) add('expense_category', row.category, row.amount, row.count);
  return `${lines.join('\n')}\n`;
}

export async function accrualPnlCsv(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<string> {
  const report = await accrualPnlReport(db, p, q);
  const lines = ['section,key,value,count'];
  const add = (section: string, key: unknown, value: unknown, count: unknown = '') => {
    lines.push([section, key, value, count].map(csvCell).join(','));
  };
  add('report', 'location_id', report.location_id);
  add('report', 'from', report.from ?? '');
  add('report', 'to', report.to ?? '');
  for (const key of ['revenue', 'cogs', 'expenses', 'net']) add('summary', key, report[key]);
  if (typeof report.detail === 'object' && report.detail !== null) {
    for (const [key, value] of Object.entries(report.detail as Row)) add('detail', key, value);
  }
  const categories = Array.isArray(report.expenses_by_category) ? report.expenses_by_category as Row[] : [];
  for (const row of categories) add('expense_category', row.category, row.amount, row.count);
  const notes = Array.isArray(report.notes) ? report.notes : [];
  for (const note of notes) add('note', '', note);
  return `${lines.join('\n')}\n`;
}

export async function taxActivityCsv(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<string> {
  const report = await taxActivityReport(db, p, q);
  const lines = ['section,key,value,jurisdiction_level,jurisdiction_name,rate,invoice_tax,pos_tax,voided_invoice_tax,pos_refund_tax,net_tax'];
  const add = (values: unknown[]) => lines.push(values.map(csvCell).join(','));
  add(['report', 'location_id', report.location_id]);
  add(['report', 'from', report.from ?? '']);
  add(['report', 'to', report.to ?? '']);
  for (const row of Array.isArray(report.rows) ? report.rows as Row[] : []) {
    add(['activity', '', '', row.jurisdiction_level, row.jurisdiction_name, row.rate, row.invoice_tax,
      row.pos_tax, row.voided_invoice_tax, row.pos_refund_tax, row.net_tax]);
  }
  add(['summary', 'total_net_tax', report.total_net_tax]);
  for (const note of Array.isArray(report.notes) ? report.notes : []) add(['note', '', note]);
  return `${lines.join('\n')}\n`;
}

export async function taxLiabilityCsv(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<string> {
  const report = await taxLiabilityReport(db, p, q);
  const lines = ['jurisdiction_level,jurisdiction_name,rate,taxable_base,tax_collected,invoice_count,invoice_taxable_base,invoice_tax_collected,pos_taxable_base,pos_tax_collected,pos_sale_count'];
  const rows = Array.isArray(report.rows) ? report.rows as Row[] : [];
  let taxableBaseCents = 0;
  for (const row of rows) {
    lines.push([
      row.jurisdiction_level, row.jurisdiction_name, row.rate, row.taxable_base, row.tax_collected, row.invoice_count,
      row.invoice_taxable_base, row.invoice_tax_collected, row.pos_taxable_base, row.pos_tax_collected, row.pos_sale_count,
    ].map(csvCell).join(','));
    taxableBaseCents += Math.round(Number(row.taxable_base ?? 0) * 100);
  }
  lines.push(['TOTAL', '', '', (taxableBaseCents / 100).toFixed(2), report.total_tax_collected ?? '0.00', '', '', '', '', '', ''].map(csvCell).join(','));
  return `${lines.join('\n')}\n`;
}

export async function cashFlowCsv(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<string> {
  const report = await cashFlowReport(db, p, q);
  const lines = ['section,category,method,amount,count'];
  const add = (section: string, category: unknown, method: unknown, amount: unknown, count: unknown = '') => {
    lines.push([section, category, method, amount, count].map(csvCell).join(','));
  };
  add('report', 'location_id', '', report.location_id);
  add('report', 'from', '', report.from ?? '');
  add('report', 'to', '', report.to ?? '');
  const inflows = Array.isArray(report.inflows) ? report.inflows as Row[] : [];
  const outflows = Array.isArray(report.outflows) ? report.outflows as Row[] : [];
  for (const row of inflows) add('inflow', row.category, row.method, row.amount, row.count);
  for (const row of outflows) add('outflow', row.category, row.method, row.amount, row.count);
  add('summary', 'inflow_total', '', report.inflow_total);
  add('summary', 'outflow_total', '', report.outflow_total);
  add('summary', 'net_cash_flow', '', report.net_cash_flow);
  return `${lines.join('\n')}\n`;
}

// E-commerce revenue (per location, orders shipped inside the date range, from stored rows only):
// Revenue is each shipped order's total at ship time, grouped by source and currency. A returned order subtracts its total.
// Open and cancelled orders are not revenue. Currencies are not converted, so totals are per currency.
export async function ecommerceRevenueReport(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const from = q.from ?? DEFAULT_FROM;
  const to = q.to ?? DEFAULT_TO;
  const org = actor.orgId;
  const loc = q.location_id;
  const raw = (await sql<Row>`SELECT o.source, o.currency_code,
      count(*)::int AS order_count, sum(o.total)::text AS gross_revenue,
      count(r.id)::int AS returned_count,
      COALESCE(sum(o.total) FILTER (WHERE r.id IS NOT NULL),0)::text AS returned_revenue
    FROM online_orders o LEFT JOIN online_order_returns r ON r.organization_id=o.organization_id AND r.order_id=o.id
    WHERE o.organization_id=${org} AND o.location_id=${loc} AND o.status='shipped'
      AND o.shipped_at::date BETWEEN ${from}::date AND ${to}::date
    GROUP BY o.source, o.currency_code ORDER BY o.source, o.currency_code`.execute(db)).rows;
  const money = (cents: number): string => (cents / 100).toFixed(2);
  const currencies = new Map<string, { currency_code: string; orderCount: number; gross: number; returnedCount: number; returned: number }>();
  const rows = raw.map(row => {
    const currency = String(row.currency_code);
    const gross = Math.round(Number(row.gross_revenue ?? 0) * 100);
    const returned = Math.round(Number(row.returned_revenue ?? 0) * 100);
    const orderCount = Number(row.order_count ?? 0);
    const returnedCount = Number(row.returned_count ?? 0);
    const item = currencies.get(currency) ?? { currency_code: currency, orderCount: 0, gross: 0, returnedCount: 0, returned: 0 };
    item.orderCount += orderCount; item.gross += gross; item.returnedCount += returnedCount; item.returned += returned;
    currencies.set(currency, item);
    return {
      source: row.source, currency_code: currency, order_count: orderCount,
      gross_revenue: money(gross), returned_count: returnedCount, returned_revenue: money(returned), net_revenue: money(gross - returned),
    };
  });
  const byCurrency = [...currencies.values()].sort((a, b) => a.currency_code.localeCompare(b.currency_code)).map(item => ({
    currency_code: item.currency_code, order_count: item.orderCount,
    gross_revenue: money(item.gross), returned_count: item.returnedCount, returned_revenue: money(item.returned), net_revenue: money(item.gross - item.returned),
  }));
  const setting = (await sql<{ base_currency: string }>`SELECT base_currency FROM location_currency_settings
    WHERE organization_id=${org} AND location_id=${loc}`.execute(db)).rows[0];
  const baseCurrency = setting?.base_currency ?? 'USD';
  const rates = (await sql<{ currency_code: string; rate_to_base: string; effective_date: string }>`SELECT currency_code,
      rate_to_base::text AS rate_to_base, effective_date::text AS effective_date
    FROM currency_exchange_rates WHERE organization_id=${org} AND location_id=${loc}
    ORDER BY currency_code, effective_date, sequence`.execute(db)).rows;
  const orders = (await sql<{ id: string; currency_code: string; total: string; rate_date: string; returned: boolean }>`SELECT o.id,
      o.currency_code, o.total::text AS total, COALESCE(o.shipped_at::date, o.received_at::date)::text AS rate_date,
      r.id IS NOT NULL AS returned
    FROM online_orders o LEFT JOIN online_order_returns r ON r.organization_id=o.organization_id AND r.order_id=o.id
    WHERE o.organization_id=${org} AND o.location_id=${loc} AND o.status='shipped'
      AND o.shipped_at::date BETWEEN ${from}::date AND ${to}::date`.execute(db)).rows;
  const converted = new Map<string, { currency_code: string; orderCount: number; gross: number; returnedCount: number;
    returned: number; missingCount: number }>();
  const missingByDay = new Map<string, { currency_code: string; rate_date: string; count: number }>();
  let missingRateCount = 0;
  for (const order of orders) {
    const currency = order.currency_code;
    const item = converted.get(currency) ?? { currency_code: currency, orderCount: 0, gross: 0, returnedCount: 0, returned: 0, missingCount: 0 };
    const rate = currency === baseCurrency ? 1 : (() => {
      let found: string | null = null;
      for (const row of rates) {
        if (row.currency_code === currency && row.effective_date <= order.rate_date) found = row.rate_to_base;
      }
      return found === null ? null : Number(found);
    })();
    if (rate === null) {
      missingRateCount += 1;
      item.missingCount += 1;
      const key = `${currency}|${order.rate_date}`;
      const alert = missingByDay.get(key) ?? { currency_code: currency, rate_date: order.rate_date, count: 0 };
      alert.count += 1;
      missingByDay.set(key, alert);
      converted.set(currency, item);
      continue;
    }
    const orderCents = Math.round(Number(order.total ?? 0) * 100);
    const baseCents = Math.round(orderCents * rate);
    item.orderCount += 1;
    item.gross += baseCents;
    if (order.returned) { item.returnedCount += 1; item.returned += baseCents; }
    converted.set(currency, item);
  }
  const convertedByCurrency = [...converted.values()].sort((a, b) => a.currency_code.localeCompare(b.currency_code)).map(item => ({
    currency_code: item.currency_code, converted_order_count: item.orderCount,
    gross_revenue_base: money(item.gross), converted_returned_count: item.returnedCount,
    returned_revenue_base: money(item.returned), net_revenue_base: money(item.gross - item.returned),
    missing_rate_count: item.missingCount,
  }));
  const convertedNetCents = convertedByCurrency.reduce((sum, item) => sum + Math.round(Number(item.net_revenue_base) * 100), 0);
  const warnings = [...missingByDay.values()]
    .sort((a, b) => a.currency_code.localeCompare(b.currency_code) || a.rate_date.localeCompare(b.rate_date))
    .slice(0, 20)
    .map(item => `No ${item.currency_code} to ${baseCurrency} rate on or before ${item.rate_date} for ${item.count} order(s); those orders are not converted.`);
  if (missingByDay.size > 20) warnings.push(`${missingByDay.size - 20} more missing-rate day(s) are not listed.`);
  return {
    location_id: loc, from: q.from ?? null, to: q.to ?? null,
    rows, by_currency: byCurrency,
    base_currency: baseCurrency, converted_by_currency: convertedByCurrency,
    converted_net_revenue_base: money(convertedNetCents), missing_rate_count: missingRateCount, warnings,
    notes: [
      'Revenue is the total of orders shipped in the date range, grouped by source and currency. A returned order subtracts its full order total.',
      'Open and cancelled orders are not revenue. Returns of orders shipped before the range are not included. The per-currency rows are not converted.',
      `Converted totals use the location base currency (${baseCurrency}) and the latest saved exchange rate (manual or imported) on or before each order ship date (received date when the ship date is missing). Orders with no rate are left out of converted totals and counted in warnings.`,
    ],
  };
}

export async function ecommerceRevenueCsv(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<string> {
  const report = await ecommerceRevenueReport(db, p, q);
  const lines = ['source,currency_code,order_count,gross_revenue,returned_count,returned_revenue,net_revenue'];
  const rows = Array.isArray(report.rows) ? report.rows as Row[] : [];
  const byCurrency = Array.isArray(report.by_currency) ? report.by_currency as Row[] : [];
  for (const row of rows) {
    lines.push([row.source, row.currency_code, row.order_count, row.gross_revenue, row.returned_count, row.returned_revenue, row.net_revenue].map(csvCell).join(','));
  }
  for (const row of byCurrency) {
    lines.push(['TOTAL', row.currency_code, row.order_count, row.gross_revenue, row.returned_count, row.returned_revenue, row.net_revenue].map(csvCell).join(','));
  }
  const converted = Array.isArray(report.converted_by_currency) ? report.converted_by_currency as Row[] : [];
  lines.push(['CONVERTED', report.base_currency, '', '', '', '', ''].map(csvCell).join(','));
  for (const row of converted) {
    lines.push(['CONVERTED', row.currency_code, row.converted_order_count, row.gross_revenue_base, row.converted_returned_count, row.returned_revenue_base, row.net_revenue_base].map(csvCell).join(','));
  }
  lines.push(['CONVERTED_TOTAL', report.base_currency, '', '', '', '', report.converted_net_revenue_base].map(csvCell).join(','));
  for (const warning of Array.isArray(report.warnings) ? report.warnings : []) {
    lines.push(['WARNING', warning, '', '', '', '', ''].map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

async function pdfIdentity(db: Kysely<unknown>, orgId: string, location: string): Promise<{ branding: Row; location: Row }> {
  const branding = await getBranding(db, location);
  const loc = (await sql<Row>`SELECT name, address_line1, address_line2, city, region, county, postal_code, country, phone, email
    FROM locations WHERE organization_id=${orgId} AND id=${location}`.execute(db)).rows[0] ?? {};
  return { branding, location: loc };
}

function percentLabel(rate: unknown): string {
  const number = Number(oneLineValue(rate));
  if (!Number.isFinite(number)) return oneLineValue(rate);
  return `${Number((number * 100).toFixed(4))}%`;
}

function oneLineValue(value: unknown): string {
  return value === null || value === undefined ? '' : String(value).replace(/\s+/g, ' ').trim();
}

function rangeLabel(from: unknown, to: unknown, fallback: string): string {
  const start = oneLineValue(from);
  const end = oneLineValue(to);
  return start || end ? `${start || 'start'} to ${end || 'end'}` : fallback;
}

const pnlDetailLabels: Record<string, string> = {
  pos_gross_sales: 'POS gross sales', pos_refunds: 'POS refunds',
  pos_sales_tax_excluded: 'POS sales tax excluded from revenue', pos_refund_tax_excluded: 'POS refund tax excluded from revenue',
  invoice_payments_received: 'Invoice payments and applied deposits received', invoice_revenue_ex_tax: 'Invoice revenue excluding tax',
  pos_sold_cost: 'POS cost of goods sold', pos_restocked_cost: 'POS cost of restocked returns', invoice_cost: 'Invoice cost of goods sold',
};

export async function pnlPdf(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await pnlReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const detail = typeof report.detail === 'object' && report.detail !== null ? report.detail as Row : {};
  const categories = Array.isArray(report.expenses_by_category) ? report.expenses_by_category as Row[] : [];
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Summary' },
    { kind: 'summary', rows: [
      { label: 'Revenue', value: oneLineValue(report.revenue) },
      { label: 'Cost of goods sold', value: oneLineValue(report.cogs) },
      { label: 'Expenses', value: oneLineValue(report.expenses) },
      { label: 'Net', value: oneLineValue(report.net), strong: true },
    ] },
    { kind: 'heading', text: 'Breakdown' },
    { kind: 'table', table: {
      columns: [{ label: 'Item', width: 392 }, { label: 'Amount', width: 140, align: 'right' }],
      rows: Object.entries(detail).map(([key, value]) => [pnlDetailLabels[key] ?? key, oneLineValue(value)]),
    } },
    { kind: 'heading', text: 'Expenses by category' },
    { kind: 'table', table: {
      columns: [{ label: 'Category', width: 352 }, { label: 'Amount', width: 110, align: 'right' }, { label: 'Count', width: 70, align: 'right' }],
      rows: categories.map(row => [oneLineValue(row.category), oneLineValue(row.amount), oneLineValue(row.count)]),
    } },
    ...notes,
  ];
  const fromTag = q.from ?? 'all';
  const toTag = q.to ?? 'all';
  return {
    pdf: reportPdf({ title: 'Profit and Loss', subtitle: `Period ${rangeLabel(q.from, q.to, 'All dates')}`, sections }, branding, location),
    filename: `pnl-${fromTag}-${toTag}.pdf`,
  };
}

export async function accrualPnlPdf(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await accrualPnlReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const detail = typeof report.detail === 'object' && report.detail !== null ? report.detail as Row : {};
  const categories = Array.isArray(report.expenses_by_category) ? report.expenses_by_category as Row[] : [];
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const labels: Record<string, string> = { ...pnlDetailLabels,
    invoice_issued_revenue: 'Invoice revenue on creation', invoice_voided_revenue: 'Invoice revenue reversed on void',
    invoice_issued_cost: 'Invoice cost on creation', invoice_voided_cost: 'Invoice cost reversed on void' };
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Summary' },
    { kind: 'summary', rows: [
      { label: 'Revenue', value: oneLineValue(report.revenue) },
      { label: 'Cost of goods sold', value: oneLineValue(report.cogs) },
      { label: 'Expenses', value: oneLineValue(report.expenses) },
      { label: 'Net', value: oneLineValue(report.net), strong: true },
    ] },
    { kind: 'heading', text: 'Breakdown' },
    { kind: 'table', table: {
      columns: [{ label: 'Item', width: 392 }, { label: 'Amount', width: 140, align: 'right' }],
      rows: Object.entries(detail).map(([key, value]) => [labels[key] ?? key, oneLineValue(value)]),
    } },
    { kind: 'heading', text: 'Expenses by category' },
    { kind: 'table', table: {
      columns: [{ label: 'Category', width: 352 }, { label: 'Amount', width: 110, align: 'right' }, { label: 'Count', width: 70, align: 'right' }],
      rows: categories.map(row => [oneLineValue(row.category), oneLineValue(row.amount), oneLineValue(row.count)]),
    } },
    ...notes,
  ];
  return {
    pdf: reportPdf({ title: 'Accrual Profit and Loss', subtitle: `Period ${rangeLabel(q.from, q.to, 'All dates')}`, sections }, branding, location),
    filename: `accrual-pnl-${q.from ?? 'all'}-${q.to ?? 'all'}.pdf`,
  };
}

export async function taxActivityPdf(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await taxActivityReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const rows = Array.isArray(report.rows) ? report.rows as Row[] : [];
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Tax activity by jurisdiction' },
    ...(rows.length === 0 ? [{ kind: 'note' as const, text: 'No tax activity in this period.' }] : [{ kind: 'table' as const, table: {
      columns: [
        { label: 'Jurisdiction', width: 105 }, { label: 'Level', width: 48 }, { label: 'Rate', width: 44, align: 'right' as const },
        { label: 'Invoice', width: 65, align: 'right' as const }, { label: 'POS', width: 65, align: 'right' as const },
        { label: 'Voids', width: 65, align: 'right' as const }, { label: 'Refunds', width: 65, align: 'right' as const },
        { label: 'Net', width: 75, align: 'right' as const },
      ],
      rows: rows.map(row => [oneLineValue(row.jurisdiction_name), oneLineValue(row.jurisdiction_level), percentLabel(row.rate),
        oneLineValue(row.invoice_tax), oneLineValue(row.pos_tax), oneLineValue(row.voided_invoice_tax),
        oneLineValue(row.pos_refund_tax), oneLineValue(row.net_tax)]),
    } }]),
    { kind: 'summary', rows: [{ label: 'Total net tax activity', value: oneLineValue(report.total_net_tax), strong: true }] },
    ...notes,
  ];
  return {
    pdf: reportPdf({ title: 'Tax Activity', subtitle: `Period ${rangeLabel(q.from, q.to, 'All dates')}`, sections }, branding, location),
    filename: `tax-activity-${q.from ?? 'all'}-${q.to ?? 'all'}.pdf`,
  };
}

export async function taxLiabilityPdf(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await taxLiabilityReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const rows = Array.isArray(report.rows) ? report.rows as Row[] : [];
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Tax collected by jurisdiction' },
    { kind: 'table', table: {
      columns: [
        { label: 'Jurisdiction', width: 180 }, { label: 'Level', width: 66 }, { label: 'Rate', width: 64, align: 'right' },
        { label: 'Taxable base', width: 111, align: 'right' }, { label: 'Tax collected', width: 111, align: 'right' },
      ],
      rows: rows.map(row => [oneLineValue(row.jurisdiction_name), oneLineValue(row.jurisdiction_level), percentLabel(row.rate),
        oneLineValue(row.taxable_base), oneLineValue(row.tax_collected)]),
    } },
    { kind: 'summary', rows: [{ label: 'Total tax collected', value: oneLineValue(report.total_tax_collected), strong: true }] },
    { kind: 'note', text: oneLineValue(report.note) },
  ];
  const fromTag = q.from ?? 'all';
  const toTag = q.to ?? 'all';
  return {
    pdf: reportPdf({ title: 'Tax Liability', subtitle: `Period ${rangeLabel(q.from, q.to, 'All dates')}`, sections }, branding, location),
    filename: `tax-liability-${fromTag}-${toTag}.pdf`,
  };
}

export async function inventoryValuationPdf(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await inventoryValuation(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const rows = Array.isArray(report.rows) ? report.rows as Row[] : [];
  const uncertainRows = rows.filter(row => row.cost_uncertain === true);
  const asOf = oneLineValue(report.as_of);
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Inventory by product' },
    { kind: 'table', table: {
      columns: [
        { label: 'SKU', width: 72 }, { label: 'Product', width: 208 }, { label: 'Bulk qty', width: 55, align: 'right' },
        { label: 'Avg cost', width: 65, align: 'right' }, { label: 'Serialized', width: 60, align: 'right' }, { label: 'Value', width: 72, align: 'right' },
      ],
      rows: rows.map(row => [oneLineValue(row.sku), oneLineValue(row.name), oneLineValue(row.bulk_quantity),
        oneLineValue(row.average_cost), oneLineValue(row.serialized_units), oneLineValue(row.value)]),
    } },
    { kind: 'summary', rows: [{ label: 'Total value', value: oneLineValue(report.total_value), strong: true }] },
    ...(uncertainRows.length > 0 ? [
      { kind: 'heading' as const, text: 'Products with uncertain bulk costs' },
      ...uncertainRows.map(row => ({ kind: 'note' as const, text: `SKU ${oneLineValue(row.sku)}: bulk cost may include a movement outside the selected date.` })),
    ] : []),
    { kind: 'note', text: oneLineValue(report.method) },
  ];
  return {
    pdf: reportPdf({ title: 'Inventory Valuation', subtitle: `As of ${asOf}`, sections }, branding, location),
    filename: `inventory-valuation-${asOf}.pdf`,
  };
}

export async function taxFilingsPdf(db: Kysely<unknown>, p: Principal | null, q: FilingQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const packet = await taxFilingForms(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const forms = Array.isArray(packet.forms) ? packet.forms as Row[] : [];
  const sections: PdfSection[] = [{ kind: 'heading', text: 'Filing summary' },
    { kind: 'summary', rows: [
      { label: 'Jurisdiction forms', value: oneLineValue(packet.form_count) },
      { label: 'Total tax due', value: oneLineValue(packet.total_tax_collected), strong: true },
    ] },
  ];
  if (forms.length === 0) {
    sections.push({ kind: 'note', text: `No tax collected for this period (${q.from} to ${q.to}).` });
  }
  for (const form of forms) {
    const level = oneLineValue(form.jurisdiction_level);
    const levelTitle = level ? `${level.charAt(0).toUpperCase()}${level.slice(1)}` : '';
    sections.push(
      { kind: 'heading', text: `${oneLineValue(form.jurisdiction_name)} (${levelTitle}) - rate ${percentLabel(form.rate)}` },
      { kind: 'summary', rows: [
        { label: 'Invoice taxable sales', value: oneLineValue(form.invoice_taxable_base) },
        { label: `Invoice tax collected (${oneLineValue(form.invoice_count ?? 0)} invoice(s))`, value: oneLineValue(form.invoice_tax_collected) },
        { label: `POS taxable sales, net of refunds (${oneLineValue(form.pos_sale_count ?? 0)} sale(s))`, value: oneLineValue(form.pos_taxable_base) },
        { label: 'POS tax collected, net of refunds', value: oneLineValue(form.pos_tax_collected) },
        { label: 'Total taxable sales', value: oneLineValue(form.taxable_base) },
        { label: 'Total tax due', value: oneLineValue(form.tax_collected), strong: true },
      ] },
    );
  }
  sections.push({ kind: 'note', text: oneLineValue(packet.note) });
  return {
    pdf: reportPdf({ title: 'Sales Tax Filing Forms', subtitle: `Filing period ${q.from} to ${q.to}`, sections }, branding, location),
    filename: `tax-filing-${q.from}-${q.to}.pdf`,
  };
}

const cashFlowLabels: Record<string, string> = {
  pos_sales: 'POS sales', invoice_payments: 'Invoice payments', deposits_received: 'Customer deposits received',
  pos_refunds: 'POS refunds', deposit_refunds: 'Deposit refunds', expenses: 'Expenses',
};

export async function storeCreditPdf(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await storeCreditReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Store credit activity' },
    { kind: 'summary', rows: [
      { label: 'Opening balance', value: oneLineValue(report.opening_balance) },
      { label: `Issued (${oneLineValue(report.issued_count)} transactions)`, value: oneLineValue(report.issued) },
      { label: `Redeemed (${oneLineValue(report.redeemed_count)} transactions)`, value: oneLineValue(report.redeemed) },
      { label: 'Closing balance', value: oneLineValue(report.closing_balance), strong: true },
    ] },
    ...notes,
  ];
  return {
    pdf: reportPdf({ title: 'Store Credit Activity', subtitle: `Period ${rangeLabel(q.from, q.to, 'All dates')}`, sections }, branding, location),
    filename: `store-credit-${q.from ?? 'all'}-${q.to ?? 'all'}.pdf`,
  };
}

export async function customerDepositsPdf(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await customerDepositsReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Customer deposit activity' },
    { kind: 'summary', rows: [
      { label: 'Opening balance', value: oneLineValue(report.opening_balance) },
      { label: `Received (${oneLineValue(report.received_count)} transactions)`, value: oneLineValue(report.received) },
      { label: `Applied (${oneLineValue(report.applied_count)} transactions)`, value: oneLineValue(report.applied) },
      { label: `Unapplied (${oneLineValue(report.unapplied_count)} transactions)`, value: oneLineValue(report.unapplied) },
      { label: `Refunded (${oneLineValue(report.refunded_count)} transactions)`, value: oneLineValue(report.refunded) },
      { label: 'Closing balance', value: oneLineValue(report.closing_balance), strong: true },
    ] },
    ...notes,
  ];
  return {
    pdf: reportPdf({ title: 'Customer Deposit Activity', subtitle: `Period ${rangeLabel(q.from, q.to, 'All dates')}`, sections }, branding, location),
    filename: `customer-deposits-${q.from ?? 'all'}-${q.to ?? 'all'}.pdf`,
  };
}

export async function invoiceReceivablesPdf(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await invoiceReceivablesReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const rows = Array.isArray(report.rows) ? report.rows as Row[] : [];
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const asOf = oneLineValue(report.as_of);
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Summary' },
    { kind: 'summary', rows: [
      { label: 'Invoices with a balance', value: oneLineValue(report.invoice_count) },
      { label: 'Outstanding balance', value: oneLineValue(report.outstanding_balance), strong: true },
    ] },
    { kind: 'heading', text: 'Invoice balances' },
    ...(rows.length === 0 ? [{ kind: 'note' as const, text: 'No invoices with a balance as of this date.' }]
      : [{ kind: 'table' as const, table: {
        columns: [
          { label: 'Invoice', width: 55 }, { label: 'Customer', width: 85 }, { label: 'Issued', width: 60 },
          { label: 'Total', width: 66, align: 'right' as const }, { label: 'Payments', width: 66, align: 'right' as const },
          { label: 'Applied', width: 66, align: 'right' as const }, { label: 'Unapplied', width: 66, align: 'right' as const },
          { label: 'Balance', width: 68, align: 'right' as const },
        ],
        rows: rows.map(row => [oneLineValue(row.number), oneLineValue(row.customer_name), oneLineValue(row.issued_date),
          oneLineValue(row.total), oneLineValue(row.payments), oneLineValue(row.applied), oneLineValue(row.unapplied), oneLineValue(row.balance_due)]),
      } }]),
    ...notes,
  ];
  return {
    pdf: reportPdf({ title: 'Invoice Receivables', subtitle: `As of ${asOf}`, sections }, branding, location),
    filename: `invoice-receivables-${asOf}.pdf`,
  };
}

export async function expenseHistoryPdf(db: Kysely<unknown>, p: Principal | null, q: ExpenseHistoryQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await expenseHistoryReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const rows = Array.isArray(report.rows) ? report.rows as Row[] : [];
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const asOf = oneLineValue(report.as_of);
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Recorded expense states' },
    { kind: 'summary', rows: [
      { label: 'Expense total', value: oneLineValue(report.total_amount), strong: true },
      { label: 'Expenses in range', value: oneLineValue(report.expense_count) },
      { label: 'Location-wide starting snapshots after selected date', value: oneLineValue(report.missing_baseline_count) },
      { label: 'Location-wide uncertain record order', value: oneLineValue(report.order_uncertain_count) },
    ] },
    ...(rows.length === 0 ? [{ kind: 'note' as const, text: 'No recorded active expenses in this date range.' }] : [{ kind: 'table' as const, table: {
      columns: [{ label: 'Expense date', width: 72 }, { label: 'Category', width: 72 }, { label: 'Description', width: 156 },
        { label: 'Amount', width: 75, align: 'right' as const }, { label: 'Tax', width: 67, align: 'right' as const },
        { label: 'Uncertain', width: 90, align: 'right' as const }],
      rows: rows.map(row => [oneLineValue(row.expense_date), oneLineValue(row.category), oneLineValue(row.description),
        oneLineValue(row.amount), oneLineValue(row.tax_amount), row.order_uncertain ? 'Yes' : 'No']),
    } }]),
    ...notes,
  ];
  return { pdf: reportPdf({ title: 'Expense History', subtitle: `As of ${asOf}; ${rangeLabel(q.from, q.to, 'All expense dates')}`, sections }, branding, location),
    filename: `expense-history-${asOf}.pdf` };
}

export async function liabilityBalancesPdf(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await liabilityBalancesReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const asOf = oneLineValue(report.as_of);
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Liability balances' },
    { kind: 'summary', rows: [
      { label: 'Store credit', value: oneLineValue(report.store_credit_balance) },
      { label: 'Customer deposits', value: oneLineValue(report.deposit_balance) },
      { label: 'Total balance', value: oneLineValue(report.total_balance), strong: true },
    ] },
    ...notes,
  ];
  return {
    pdf: reportPdf({ title: 'Liability Balances', subtitle: `As of ${asOf}`, sections }, branding, location),
    filename: `liability-balances-${asOf}.pdf`,
  };
}

export async function invoiceAgePdf(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await invoiceAgeReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const rows = Array.isArray(report.rows) ? report.rows as Row[] : [];
  const buckets = Array.isArray(report.buckets) ? report.buckets as Row[] : [];
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const asOf = oneLineValue(report.as_of);
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Balances by age since issue' },
    { kind: 'table', table: {
      columns: [{ label: 'Days', width: 240 }, { label: 'Invoices', width: 140, align: 'right' }, { label: 'Balance', width: 152, align: 'right' }],
      rows: buckets.map(row => [oneLineValue(row.bucket), oneLineValue(row.count), oneLineValue(row.amount)]),
    } },
    { kind: 'summary', rows: [
      { label: 'Positive balances', value: oneLineValue(report.positive_total) },
      { label: 'Negative balances', value: oneLineValue(report.negative_total) },
      { label: 'Net balance', value: oneLineValue(report.net_total), strong: true },
    ] },
    { kind: 'heading', text: 'Invoice balances' },
    ...(rows.length === 0 ? [{ kind: 'note' as const, text: 'No invoices with a balance as of this date.' }] : [{ kind: 'table' as const, table: {
      columns: [{ label: 'Invoice', width: 64 }, { label: 'Customer', width: 150 }, { label: 'Issued', width: 76 },
        { label: 'Age days', width: 65, align: 'right' as const }, { label: 'Group', width: 75 }, { label: 'Balance', width: 102, align: 'right' as const }],
      rows: rows.map(row => [oneLineValue(row.number), oneLineValue(row.customer_name), oneLineValue(row.issued_date),
        oneLineValue(row.age_days), oneLineValue(row.bucket), oneLineValue(row.balance_due)]),
    } }]),
    ...notes,
  ];
  return { pdf: reportPdf({ title: 'Invoice Age', subtitle: `As of ${asOf}`, sections }, branding, location), filename: `invoice-age-${asOf}.pdf` };
}

export async function cashFlowPdf(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await cashFlowReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const inflows = Array.isArray(report.inflows) ? report.inflows as Row[] : [];
  const outflows = Array.isArray(report.outflows) ? report.outflows as Row[] : [];
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const cashColumns = [{ label: 'Category', width: 250 }, { label: 'Method', width: 100 },
    { label: 'Amount', width: 110, align: 'right' as const }, { label: 'Count', width: 72, align: 'right' as const }];
  const cashRows = (rows: Row[]): string[][] => rows.map(row => [oneLineValue(cashFlowLabels[String(row.category)] ?? row.category),
    oneLineValue(row.method), oneLineValue(row.amount), oneLineValue(row.count)]);
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Summary' },
    { kind: 'summary', rows: [
      { label: 'Cash inflows', value: oneLineValue(report.inflow_total) },
      { label: 'Cash outflows', value: oneLineValue(report.outflow_total) },
      { label: 'Net cash flow', value: oneLineValue(report.net_cash_flow), strong: true },
    ] },
    { kind: 'heading', text: 'Inflows' },
    ...(inflows.length === 0 ? [{ kind: 'note' as const, text: 'No cash inflows in this period.' }]
      : [{ kind: 'table' as const, table: { columns: cashColumns, rows: cashRows(inflows) } }]),
    { kind: 'heading', text: 'Outflows' },
    ...(outflows.length === 0 ? [{ kind: 'note' as const, text: 'No cash outflows in this period.' }]
      : [{ kind: 'table' as const, table: { columns: cashColumns, rows: cashRows(outflows) } }]),
    ...notes,
  ];
  const fromTag = q.from ?? 'all';
  const toTag = q.to ?? 'all';
  return {
    pdf: reportPdf({ title: 'Cash Flow', subtitle: `Period ${rangeLabel(q.from, q.to, 'All dates')}`, sections }, branding, location),
    filename: `cash-flow-${fromTag}-${toTag}.pdf`,
  };
}

export async function ecommerceRevenuePdf(db: Kysely<unknown>, p: Principal | null, q: PeriodQuery): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const report = await ecommerceRevenueReport(db, p, q);
  const { branding, location } = await pdfIdentity(db, p.orgId, q.location_id);
  const rows = Array.isArray(report.rows) ? report.rows as Row[] : [];
  const byCurrency = Array.isArray(report.by_currency) ? report.by_currency as Row[] : [];
  const notes = Array.isArray(report.notes) ? report.notes.map(note => ({ kind: 'note' as const, text: String(note) })) : [];
  const sections: PdfSection[] = [
    { kind: 'heading', text: 'Revenue by source' },
    ...(rows.length === 0 ? [{ kind: 'note' as const, text: 'No shipped online orders in this period.' }]
      : [{ kind: 'table' as const, table: {
        columns: [
          { label: 'Source', width: 142 }, { label: 'Currency', width: 56 }, { label: 'Orders', width: 50, align: 'right' as const },
          { label: 'Gross', width: 74, align: 'right' as const }, { label: 'Returns', width: 54, align: 'right' as const },
          { label: 'Returned', width: 70, align: 'right' as const }, { label: 'Net', width: 86, align: 'right' as const },
        ],
        rows: rows.map(row => [oneLineValue(row.source), oneLineValue(row.currency_code), oneLineValue(row.order_count),
          oneLineValue(row.gross_revenue), oneLineValue(row.returned_count), oneLineValue(row.returned_revenue), oneLineValue(row.net_revenue)]),
      } }]),
  ];
  if (byCurrency.length > 0) {
    sections.push({ kind: 'heading', text: 'Totals by currency' },
      { kind: 'summary', rows: byCurrency.flatMap(row => [
        { label: `Gross revenue (${oneLineValue(row.currency_code)})`, value: oneLineValue(row.gross_revenue) },
        { label: `Returned revenue (${oneLineValue(row.currency_code)})`, value: oneLineValue(row.returned_revenue) },
        { label: `Net revenue (${oneLineValue(row.currency_code)})`, value: oneLineValue(row.net_revenue), strong: true },
      ]) });
  }
  const converted = Array.isArray(report.converted_by_currency) ? report.converted_by_currency as Row[] : [];
  sections.push({ kind: 'heading', text: `Converted totals (${oneLineValue(report.base_currency)})` },
    { kind: 'summary', rows: [
      ...converted.flatMap(row => [
        { label: `Gross revenue (${oneLineValue(row.currency_code)} converted)`, value: oneLineValue(row.gross_revenue_base) },
        { label: `Returned revenue (${oneLineValue(row.currency_code)} converted)`, value: oneLineValue(row.returned_revenue_base) },
        { label: `Net revenue (${oneLineValue(row.currency_code)} converted)`, value: oneLineValue(row.net_revenue_base), strong: true },
      ]),
      { label: `Net converted revenue (${oneLineValue(report.base_currency)})`, value: oneLineValue(report.converted_net_revenue_base), strong: true },
      { label: 'Orders with no exchange rate (not converted)', value: oneLineValue(report.missing_rate_count) },
    ] });
  for (const warning of Array.isArray(report.warnings) ? report.warnings : []) {
    sections.push({ kind: 'note', text: oneLineValue(warning) });
  }
  sections.push(...notes);
  const fromTag = q.from ?? 'all';
  const toTag = q.to ?? 'all';
  return {
    pdf: reportPdf({ title: 'E-Commerce Revenue', subtitle: `Period ${rangeLabel(q.from, q.to, 'All dates')}`, sections }, branding, location),
    filename: `ecommerce-revenue-${fromTag}-${toTag}.pdf`,
  };
}

// Value recorded stock through the as-of date using movement balances and recorded costs.
// Movement timestamps and sequence can disagree, so this is not a commit-time snapshot.
export async function inventoryValuation(db: Kysely<unknown>, p: Principal | null, q: ValuationQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const result = (await sql<{ as_of: string; rows: Row[]; total_value: string }>`WITH cutoff AS (
      SELECT COALESCE(${q.as_of ?? null}::date, CURRENT_DATE) AS as_of
    ), movements AS (
      SELECT m.product_id, m.inventory_unit_id, m.quantity_delta, m.unit_cost, m.sequence
      FROM inventory_movements m CROSS JOIN cutoff
      WHERE m.organization_id=${actor.orgId} AND m.location_id=${q.location_id}
        AND m.created_at::date <= cutoff.as_of
    ), bulk AS (
      SELECT product_id, sum(quantity_delta) AS qty
      FROM movements WHERE inventory_unit_id IS NULL GROUP BY product_id
    ), bulk_cost AS (
      SELECT DISTINCT ON (product_id) product_id, unit_cost AS average_cost, sequence
      FROM movements WHERE inventory_unit_id IS NULL ORDER BY product_id, sequence DESC
    ), excluded_bulk AS (
      SELECT m.product_id, min(m.sequence) AS first_sequence
      FROM inventory_movements m CROSS JOIN cutoff
      WHERE m.organization_id=${actor.orgId} AND m.location_id=${q.location_id}
        AND m.inventory_unit_id IS NULL AND m.created_at::date > cutoff.as_of
      GROUP BY m.product_id
    ), serial_balances AS (
      SELECT inventory_unit_id, sum(quantity_delta) AS qty
      FROM movements WHERE inventory_unit_id IS NOT NULL GROUP BY inventory_unit_id
    ), serial AS (
      SELECT u.product_id, count(*) AS qty, sum(u.unit_cost) AS value
      FROM serial_balances b JOIN inventory_units u ON u.id=b.inventory_unit_id
      WHERE b.qty > 0 AND u.organization_id=${actor.orgId} AND u.location_id=${q.location_id}
      GROUP BY u.product_id
    ), valuation AS (
      SELECT pr.id AS product_id, pr.sku, pr.name,
        COALESCE(b.qty,0) AS bulk_quantity, COALESCE(c.average_cost,0) AS average_cost,
        COALESCE(e.first_sequence < c.sequence, false) AS cost_uncertain,
        COALESCE(s.qty,0)::int AS serialized_units,
        round(COALESCE(b.qty,0) * COALESCE(c.average_cost,0) + COALESCE(s.value,0),2) AS value
      FROM products pr
      LEFT JOIN bulk b ON b.product_id=pr.id
      LEFT JOIN bulk_cost c ON c.product_id=pr.id
      LEFT JOIN excluded_bulk e ON e.product_id=pr.id
      LEFT JOIN serial s ON s.product_id=pr.id
      WHERE pr.organization_id=${actor.orgId} AND (COALESCE(b.qty,0) <> 0 OR COALESCE(s.qty,0) <> 0)
    )
    SELECT to_char(cutoff.as_of, 'YYYY-MM-DD') AS as_of,
      COALESCE((SELECT json_agg(json_build_object(
        'product_id', product_id, 'sku', sku, 'name', name, 'bulk_quantity', bulk_quantity::text,
        'average_cost', average_cost::text, 'cost_uncertain', cost_uncertain,
        'serialized_units', serialized_units, 'value', value::text
      ) ORDER BY sku) FROM valuation), '[]'::json) AS rows,
      (SELECT round(COALESCE(sum(value),0),2)::text FROM valuation) AS total_value
    FROM cutoff`.execute(db)).rows[0];
  if (!result) throw new Error('Inventory valuation not returned');
  return {
    location_id: q.location_id, as_of: result.as_of, rows: result.rows, total_value: result.total_value,
    method: 'Bulk quantity uses stock movements through the as-of date and the cost on the last included bulk movement by sequence. Serialized units use their movement balance and current stored unit cost; reserved stock is included. Dates use the database session time zone and timestamps use transaction-start time, not commit time. Products are flagged when an excluded bulk movement precedes the last included movement in sequence; their recorded bulk cost may include movements outside the selected date. Sequence order can differ from timestamp order. Product names, SKUs, and serialized unit costs are current. This is not a complete balance sheet.',
  };
}
