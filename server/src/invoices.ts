import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { PlatformError, uuid } from './platform.js';
import {
  computeTax, defaultTaxability, formatCents, lineAmountCents, parseCents, productTypes,
  type LocationJurisdiction, type LocationRecord, type ProductType, type TaxRuleRecord,
} from './tax.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;

const short = z.string().trim().min(1).max(200);
const text = z.string().trim().max(4000);
const optionalText = text.nullable().optional();
const money = z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,2})?$/.test(value), 'Use a money amount with at most 2 places');
const price = z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,4})?$/.test(value), 'Use a price with at most 4 places');
const quantity = z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,3})?$/.test(value) && Number(value) > 0, 'Quantity must be positive, up to 3 places');

export const invoiceLineInput = z.object({
  product_id: uuid.optional(), description: short.optional(), product_type: z.enum(productTypes).optional(),
  quantity, unit_price: price, unit_cost: price.optional(),
}).strict().refine(line => line.product_id !== undefined || line.description !== undefined, 'A line without a product needs a description');
export const createInvoiceInput = z.object({
  location_id: uuid, customer_id: uuid.optional(), apply_deposits: z.boolean().optional(), lines: z.array(invoiceLineInput).min(1).max(200),
}).strict();
export type CreateInvoiceInput = z.infer<typeof createInvoiceInput>;
export const createPaymentInput = z.object({
  amount: money, method: z.enum(['cash', 'card', 'check', 'bank_transfer', 'other']), reference: optionalText,
}).strict();
export type CreatePaymentInput = z.infer<typeof createPaymentInput>;
const paymentMethods = ['cash', 'card', 'check', 'bank_transfer', 'other'] as const;
const positiveMoney = money.refine(value => parseCents(value) > 0n, 'Amount must be greater than zero');
export const createDepositInput = z.object({
  location_id: uuid, customer_id: uuid.optional(), amount: positiveMoney,
  method: z.enum(paymentMethods), reference: optionalText,
}).strict();
export type CreateDepositInput = z.infer<typeof createDepositInput>;
export const applyDepositInput = z.object({ deposit_id: uuid, amount: positiveMoney }).strict();
export type ApplyDepositInput = z.infer<typeof applyDepositInput>;
export const refundDepositInput = z.object({
  amount: positiveMoney, method: z.enum(paymentMethods), reference: optionalText,
}).strict();
export type RefundDepositInput = z.infer<typeof refundDepositInput>;
export const unapplyDepositInput = z.object({
  application_id: uuid, amount: positiveMoney, reason: optionalText,
}).strict();
export type UnapplyDepositInput = z.infer<typeof unapplyDepositInput>;
export const voidInvoiceInput = z.object({ reason: optionalText }).strict();
export type VoidInvoiceInput = z.infer<typeof voidInvoiceInput>;

export type InvoiceView = Row & {
  lines: Row[]; tax_lines: Row[]; payments: Row[]; deposits: Row[]; voided: Row | null; balance_due: string;
};

async function access(db: DB, p: Principal | null, permission: string, location: string | null): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  if (!location) throw new PlatformError('Choose an active location', 403);
  await requirePermission(db, p, permission, location);
  return p;
}

async function invoiceLocation(db: DB, p: Principal, id: string, lock = false): Promise<{ id: string; location_id: string }> {
  const row = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM invoices
    WHERE organization_id=${p.orgId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Invoice not found', 404);
  return row;
}

export async function invoiceView(db: DB, orgId: string, id: string): Promise<InvoiceView> {
  const invoice = (await sql<Row>`SELECT id, organization_id, location_id, customer_id, number::text AS number, customer_name, customer_tax_exempt,
    location_name, location_jurisdiction, subtotal::text AS subtotal, tax_total::text AS tax_total, total::text AS total, created_by, created_at
    FROM invoices WHERE organization_id=${orgId} AND id=${id}`.execute(db)).rows[0];
  if (!invoice) throw new PlatformError('Invoice not found', 404);
  const lines = (await sql<Row>`SELECT id, organization_id, location_id, invoice_id, line_no, product_id, product_type, description,
    quantity::text AS quantity, unit_price::text AS unit_price, unit_cost::text AS unit_cost, line_subtotal::text AS line_subtotal,
    taxable, tax_amount::text AS tax_amount, created_at
    FROM invoice_lines WHERE organization_id=${orgId} AND invoice_id=${id} ORDER BY line_no`.execute(db)).rows;
  const taxLines = (await sql<Row>`SELECT id, organization_id, location_id, invoice_id, jurisdiction_level, jurisdiction_name,
    rate::text AS rate, taxable_amount::text AS taxable_amount, tax_amount::text AS tax_amount, created_at
    FROM invoice_tax_lines WHERE organization_id=${orgId} AND invoice_id=${id}
    ORDER BY CASE jurisdiction_level WHEN 'state' THEN 1 WHEN 'county' THEN 2 ELSE 3 END, jurisdiction_name`.execute(db)).rows;
  const payments = (await sql<Row>`SELECT id, organization_id, location_id, invoice_id, amount::text AS amount, method, reference,
    created_by, created_at FROM invoice_payments WHERE organization_id=${orgId} AND invoice_id=${id} ORDER BY created_at, id`.execute(db)).rows;
  const deposits = (await sql<Row>`SELECT a.id, a.organization_id, a.location_id, a.deposit_id, a.invoice_id, a.amount::text AS amount,
    COALESCE((SELECT sum(u.amount) FROM invoice_deposit_unapplications u
      WHERE u.organization_id=${orgId} AND u.application_id=a.id), 0)::text AS unapplied,
    d.method, d.reference, d.created_at AS deposit_created_at, a.applied_by, a.created_at
    FROM invoice_deposit_applications a JOIN invoice_deposits d ON d.id=a.deposit_id
    WHERE a.organization_id=${orgId} AND a.invoice_id=${id} ORDER BY a.created_at, a.id`.execute(db)).rows
    .map((row): Row => ({ ...row, unapplied: formatCents(parseCents(String(row.unapplied))) }));
  const voided = (await sql<Row>`SELECT id, organization_id, location_id, invoice_id, reason, voided_by, created_at
    FROM invoice_voids WHERE organization_id=${orgId} AND invoice_id=${id}`.execute(db)).rows[0] ?? null;
  const paidCents = payments.reduce((sum, payment) => sum + parseCents(String(payment.amount)), 0n)
    + deposits.reduce((sum, deposit) => sum + parseCents(String(deposit.amount)) - parseCents(String(deposit.unapplied)), 0n);
  const balance_due = formatCents(parseCents(String(invoice.total)) - paidCents);
  return { ...invoice, lines, tax_lines: taxLines, payments, deposits, voided, balance_due };
}

export async function createInvoice(db: Kysely<unknown>, p: Principal, input: CreateInvoiceInput): Promise<InvoiceView> {
  return db.transaction().execute(async trx => {
    await access(trx, p, 'invoices.write', input.location_id);
    // Lock the location row to serialize invoice numbers per location.
    const location = (await sql<LocationRecord>`SELECT id, name, city, region, county FROM locations
      WHERE organization_id=${p.orgId} AND id=${input.location_id} AND is_active AND archived_at IS NULL FOR UPDATE`.execute(trx)).rows[0];
    if (!location) throw new PlatformError('Location not found', 404);

    let customer: { id: string; display_name: string; tax_exempt: boolean } | null = null;
    if (input.customer_id) {
      customer = (await sql<{ id: string; display_name: string; tax_exempt: boolean }>`SELECT id, display_name, tax_exempt FROM customers
        WHERE organization_id=${p.orgId} AND id=${input.customer_id} AND archived_at IS NULL`.execute(trx)).rows[0] ?? null;
      if (!customer) throw new PlatformError('Customer not found', 404);
    }

    const productIds = [...new Set(input.lines.flatMap(line => line.product_id ? [line.product_id] : []))];
    const products = new Map<string, { id: string; name: string; product_type: ProductType; default_cost: string }>();
    if (productIds.length > 0) {
      const rows = (await sql<{ id: string; name: string; product_type: ProductType; default_cost: string }>`SELECT id, name, product_type, default_cost::text AS default_cost FROM products
        WHERE organization_id=${p.orgId} AND id IN (${sql.join(productIds.map(id => sql`${id}`))})`.execute(trx)).rows;
      for (const row of rows) products.set(row.id, row);
    }

    const taxability: Record<string, boolean> = { ...defaultTaxability };
    const taxabilityRows = (await sql<{ product_type: ProductType; taxable: boolean }>`SELECT product_type, taxable FROM tax_item_taxability
      WHERE organization_id=${p.orgId} AND location_id=${location.id}`.execute(trx)).rows;
    for (const row of taxabilityRows) taxability[row.product_type] = row.taxable;

    const rules = (await sql<TaxRuleRecord>`SELECT jurisdiction_level AS level, jurisdiction_name AS name, rate::text AS rate,
      to_char(effective_from, 'YYYY-MM-DD') AS effective_from, to_char(effective_to, 'YYYY-MM-DD') AS effective_to, is_active
      FROM tax_rules WHERE organization_id=${p.orgId} AND location_id=${location.id}`.execute(trx)).rows;

    const taxExempt = customer?.tax_exempt ?? false;
    const date = new Date().toISOString().slice(0, 10);
    const jurisdiction: LocationJurisdiction = { state: location.region, county: location.county, city: location.city };

    const drafts = input.lines.map((line, index) => {
      let productType: ProductType;
      let description: string;
      let unitCost: string | null;
      if (line.product_id) {
        const product = products.get(line.product_id);
        if (!product) throw new PlatformError('Product not found', 404);
        productType = product.product_type;
        description = line.description ?? product.name;
        unitCost = line.unit_cost ?? product.default_cost;
      } else {
        if (!line.description) throw new PlatformError('A line without a product needs a description');
        productType = line.product_type ?? 'non_inventory';
        description = line.description;
        unitCost = line.unit_cost ?? null;
      }
      const amountCents = lineAmountCents(line.quantity, line.unit_price);
      return {
        key: String(index), product_id: line.product_id ?? null, product_type: productType, description,
        quantity: line.quantity, unit_price: line.unit_price, unit_cost: unitCost, amountCents,
        taxable: taxability[productType] === true,
      };
    });

    const tax = computeTax({
      jurisdiction, rules, date, taxExempt,
      lines: drafts.map(draft => ({ key: draft.key, amount: formatCents(draft.amountCents), taxable: draft.taxable })),
    });
    const lineTax = new Map(tax.lines.map(line => [line.key, line.tax]));
    const subtotalCents = drafts.reduce((sum, draft) => sum + draft.amountCents, 0n);
    const totalCents = subtotalCents + parseCents(tax.total);
    const next = (await sql<{ n: string }>`SELECT (COALESCE(MAX(number), 0) + 1)::text AS n FROM invoices
      WHERE organization_id=${p.orgId} AND location_id=${location.id}`.execute(trx)).rows[0];
    if (!next) throw new Error('Invoice number failed');

    const invoice = (await sql<{ id: string }>`INSERT INTO invoices(organization_id, location_id, customer_id, number, customer_name, customer_tax_exempt,
      location_name, location_jurisdiction, subtotal, tax_total, total, created_by)
      VALUES (${p.orgId}, ${location.id}, ${customer?.id ?? null}, ${next.n}::bigint, ${customer?.display_name ?? 'Walk-in customer'}, ${taxExempt},
        ${location.name}, ${JSON.stringify(jurisdiction)}::jsonb, ${formatCents(subtotalCents)}::numeric, ${tax.total}::numeric,
        ${formatCents(totalCents)}::numeric, ${p.kind === 'session' ? p.userId : null}) RETURNING id`.execute(trx)).rows[0];
    if (!invoice) throw new Error('Invoice creation failed');

    for (const [index, draft] of drafts.entries()) {
      await sql`INSERT INTO invoice_lines(organization_id, location_id, invoice_id, line_no, product_id, product_type, description,
        quantity, unit_price, unit_cost, line_subtotal, taxable, tax_amount)
        VALUES (${p.orgId}, ${location.id}, ${invoice.id}, ${index + 1}, ${draft.product_id}, ${draft.product_type}, ${draft.description},
          ${draft.quantity}::numeric, ${draft.unit_price}::numeric, ${draft.unit_cost}::numeric, ${formatCents(draft.amountCents)}::numeric,
          ${draft.taxable}, ${lineTax.get(draft.key) ?? '0.00'}::numeric)`.execute(trx);
    }
    for (const item of tax.jurisdictions) {
      await sql`INSERT INTO invoice_tax_lines(organization_id, location_id, invoice_id, jurisdiction_level, jurisdiction_name, rate, taxable_amount, tax_amount)
        VALUES (${p.orgId}, ${location.id}, ${invoice.id}, ${item.level}, ${item.name}, ${item.rate}::numeric,
          ${item.taxable_amount}::numeric, ${item.tax}::numeric)`.execute(trx);
    }
    await auditAuth(trx, p, 'invoice.create', 'invoice', invoice.id, location.id, { number: next.n, total: formatCents(totalCents) });
    if (customer && input.apply_deposits !== false) {
      let balanceCents = totalCents;
      const customerDeposits = (await sql<{ id: string; amount: string }>`SELECT id, amount::text AS amount
        FROM invoice_deposits WHERE organization_id=${p.orgId} AND location_id=${location.id} AND customer_id=${customer.id}
        ORDER BY created_at, id FOR UPDATE`.execute(trx)).rows;
      if (customerDeposits.length > 0 && balanceCents > 0n) {
        const balances = (await sql<{ deposit_id: string; applied: string; unapplied: string; refunded: string }>`SELECT d.id AS deposit_id,
          COALESCE((SELECT sum(a.amount) FROM invoice_deposit_applications a
            WHERE a.organization_id=${p.orgId} AND a.deposit_id=d.id), 0)::text AS applied,
          COALESCE((SELECT sum(u.amount) FROM invoice_deposit_unapplications u
            WHERE u.organization_id=${p.orgId} AND u.deposit_id=d.id), 0)::text AS unapplied,
          COALESCE((SELECT sum(r.amount) FROM invoice_deposit_refunds r
            WHERE r.organization_id=${p.orgId} AND r.deposit_id=d.id), 0)::text AS refunded
          FROM invoice_deposits d
          WHERE d.organization_id=${p.orgId} AND d.id IN (${sql.join(customerDeposits.map(deposit => sql`${deposit.id}`))})`.execute(trx)).rows;
        const used = new Map(balances.map(row =>
          [row.deposit_id, parseCents(row.applied) - parseCents(row.unapplied) + parseCents(row.refunded)]));
        for (const deposit of customerDeposits) {
          if (balanceCents <= 0n) break;
          const remaining = parseCents(deposit.amount) - (used.get(deposit.id) ?? 0n);
          if (remaining <= 0n) continue;
          const applyCents = remaining < balanceCents ? remaining : balanceCents;
          const amount = formatCents(applyCents);
          const application = (await sql<{ id: string }>`INSERT INTO invoice_deposit_applications(organization_id, location_id, deposit_id, invoice_id, amount, applied_by)
            VALUES (${p.orgId}, ${location.id}, ${deposit.id}, ${invoice.id}, ${amount}::numeric,
              ${p.kind === 'session' ? p.userId : null}) RETURNING id`.execute(trx)).rows[0];
          if (!application) throw new Error('Deposit application failed');
          await auditAuth(trx, p, 'invoice.deposit.apply', 'invoice_deposit_application', application.id, location.id,
            { invoice_id: invoice.id, deposit_id: deposit.id, amount, automatic: true });
          balanceCents -= applyCents;
        }
      }
    }
    return invoiceView(trx, p.orgId, invoice.id);
  });
}

export async function listInvoices(db: DB, p: Principal | null, location: string): Promise<Row[]> {
  const actor = await access(db, p, 'invoices.read', location);
  const rows = (await sql<Row>`SELECT i.id, i.organization_id, i.location_id, i.customer_id, i.number::text AS number, i.customer_name,
    i.customer_tax_exempt, i.location_name, i.subtotal::text AS subtotal, i.tax_total::text AS tax_total, i.total::text AS total,
    i.created_by, i.created_at,
    (COALESCE((SELECT sum(pm.amount) FROM invoice_payments pm WHERE pm.invoice_id=i.id), 0)
      + COALESCE((SELECT sum(da.amount) FROM invoice_deposit_applications da WHERE da.invoice_id=i.id), 0)
      - COALESCE((SELECT sum(du.amount) FROM invoice_deposit_unapplications du WHERE du.invoice_id=i.id), 0))::text AS paid,
    EXISTS(SELECT 1 FROM invoice_voids v WHERE v.invoice_id=i.id) AS voided
    FROM invoices i WHERE i.organization_id=${actor.orgId} AND i.location_id=${location}
    ORDER BY i.created_at DESC, i.number DESC LIMIT 100`.execute(db)).rows;
  return rows.map(row => {
    const paidCents = parseCents(String(row.paid));
    return { ...row, balance_due: formatCents(parseCents(String(row.total)) - paidCents) };
  });
}

export async function getInvoice(db: DB, p: Principal | null, id: string): Promise<InvoiceView> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const row = await invoiceLocation(db, p, id);
  await access(db, p, 'invoices.read', row.location_id);
  return invoiceView(db, p.orgId, id);
}

export async function addInvoicePayment(db: Kysely<unknown>, p: Principal, id: string, input: CreatePaymentInput): Promise<InvoiceView> {
  return db.transaction().execute(async trx => {
    const invoice = await invoiceLocation(trx, p, id, true);
    await access(trx, p, 'invoices.write', invoice.location_id);
    const voidRow = (await sql`SELECT id FROM invoice_voids WHERE organization_id=${p.orgId} AND invoice_id=${id}`.execute(trx)).rows[0];
    if (voidRow) throw new PlatformError('Invoice is void', 409);
    const amounts = (await sql<{ total: string; paid: string }>`SELECT i.total::text AS total,
      (COALESCE((SELECT sum(amount) FROM invoice_payments WHERE invoice_id=i.id), 0)
        + COALESCE((SELECT sum(amount) FROM invoice_deposit_applications WHERE invoice_id=i.id), 0)
        - COALESCE((SELECT sum(amount) FROM invoice_deposit_unapplications WHERE invoice_id=i.id), 0))::text AS paid
      FROM invoices i WHERE i.organization_id=${p.orgId} AND i.id=${id}`.execute(trx)).rows[0];
    if (!amounts) throw new PlatformError('Invoice not found', 404);
    const balance = parseCents(amounts.total) - parseCents(amounts.paid);
    const amount = parseCents(input.amount);
    if (amount > balance) throw new PlatformError('Payment exceeds the balance due', 409);
    const payment = (await sql<{ id: string }>`INSERT INTO invoice_payments(organization_id, location_id, invoice_id, amount, method, reference, created_by)
      VALUES (${p.orgId}, ${invoice.location_id}, ${id}, ${input.amount}::numeric, ${input.method}, ${input.reference ?? null},
        ${p.kind === 'session' ? p.userId : null}) RETURNING id`.execute(trx)).rows[0];
    if (!payment) throw new Error('Payment creation failed');
    await auditAuth(trx, p, 'invoice.payment.create', 'invoice_payment', payment.id, invoice.location_id, { invoice_id: id, amount: input.amount, method: input.method });
    return invoiceView(trx, p.orgId, id);
  });
}

const depositColumns = sql`d.id, d.organization_id, d.location_id, d.customer_id, d.amount::text AS amount, d.method, d.reference,
  COALESCE((SELECT sum(a.amount) FROM invoice_deposit_applications a
    WHERE a.organization_id=d.organization_id AND a.deposit_id=d.id), 0)::text AS applied,
  COALESCE((SELECT sum(u.amount) FROM invoice_deposit_unapplications u
    WHERE u.organization_id=d.organization_id AND u.deposit_id=d.id), 0)::text AS unapplied,
  COALESCE((SELECT sum(r.amount) FROM invoice_deposit_refunds r
    WHERE r.organization_id=d.organization_id AND r.deposit_id=d.id), 0)::text AS refunded,
  COALESCE((SELECT json_agg(json_build_object('id', r.id, 'organization_id', r.organization_id,
      'location_id', r.location_id, 'deposit_id', r.deposit_id, 'amount', r.amount::text, 'method', r.method,
      'reference', r.reference, 'refunded_by', r.refunded_by, 'created_at', r.created_at) ORDER BY r.created_at, r.id)
    FROM invoice_deposit_refunds r
    WHERE r.organization_id=d.organization_id AND r.deposit_id=d.id), '[]'::json) AS refunds,
  d.created_by, d.created_at`;

function withDepositBalances(row: Row): Row {
  const unapplied = formatCents(parseCents(String(row.unapplied)));
  const applied = formatCents(parseCents(String(row.applied)) - parseCents(unapplied));
  const refunded = formatCents(parseCents(String(row.refunded)));
  const remaining = formatCents(parseCents(String(row.amount)) - parseCents(applied) - parseCents(refunded));
  return { ...row, applied, unapplied, refunded, remaining, refunds: Array.isArray(row.refunds) ? row.refunds : [] };
}

async function depositView(db: DB, orgId: string, id: string): Promise<Row> {
  const row = (await sql<Row>`SELECT ${depositColumns} FROM invoice_deposits d
    WHERE d.organization_id=${orgId} AND d.id=${id}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Deposit not found', 404);
  return withDepositBalances(row);
}

export async function listInvoiceDeposits(db: DB, p: Principal | null, location: string): Promise<Row[]> {
  const actor = await access(db, p, 'invoices.read', location);
  const rows = (await sql<Row>`SELECT ${depositColumns} FROM invoice_deposits d
    WHERE d.organization_id=${actor.orgId} AND d.location_id=${location}
    ORDER BY d.created_at DESC, d.id DESC LIMIT 100`.execute(db)).rows;
  return rows.map(withDepositBalances);
}

export async function createInvoiceDeposit(db: Kysely<unknown>, p: Principal, input: CreateDepositInput): Promise<Row> {
  return db.transaction().execute(async trx => {
    await access(trx, p, 'invoices.write', input.location_id);
    const location = (await sql`SELECT id FROM locations WHERE organization_id=${p.orgId} AND id=${input.location_id}
      AND is_active AND archived_at IS NULL`.execute(trx)).rows[0];
    if (!location) throw new PlatformError('Location not found', 404);
    if (input.customer_id) {
      const customer = (await sql`SELECT id FROM customers WHERE organization_id=${p.orgId} AND id=${input.customer_id}
        AND archived_at IS NULL`.execute(trx)).rows[0];
      if (!customer) throw new PlatformError('Customer not found', 404);
    }
    const deposit = (await sql<{ id: string }>`INSERT INTO invoice_deposits(organization_id, location_id, customer_id, amount, method, reference, created_by)
      VALUES (${p.orgId}, ${input.location_id}, ${input.customer_id ?? null}, ${input.amount}::numeric, ${input.method}, ${input.reference ?? null},
        ${p.kind === 'session' ? p.userId : null}) RETURNING id`.execute(trx)).rows[0];
    if (!deposit) throw new Error('Deposit creation failed');
    await auditAuth(trx, p, 'invoice.deposit.create', 'invoice_deposit', deposit.id, input.location_id,
      { amount: input.amount, method: input.method, customer_id: input.customer_id ?? null });
    return depositView(trx, p.orgId, deposit.id);
  });
}

export async function applyInvoiceDeposit(db: Kysely<unknown>, p: Principal, id: string, input: ApplyDepositInput): Promise<InvoiceView> {
  return db.transaction().execute(async trx => {
    const invoice = await invoiceLocation(trx, p, id, true);
    await access(trx, p, 'invoices.write', invoice.location_id);
    const voidRow = (await sql`SELECT id FROM invoice_voids WHERE organization_id=${p.orgId} AND invoice_id=${id}`.execute(trx)).rows[0];
    if (voidRow) throw new PlatformError('Invoice is void', 409);
    const invoiceRow = (await sql<{ customer_id: string | null; total: string }>`SELECT customer_id, total::text AS total
      FROM invoices WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx)).rows[0];
    if (!invoiceRow) throw new PlatformError('Invoice not found', 404);
    const deposit = (await sql<{ id: string; customer_id: string | null; amount: string }>`SELECT id, customer_id, amount::text AS amount
      FROM invoice_deposits WHERE organization_id=${p.orgId} AND location_id=${invoice.location_id} AND id=${input.deposit_id} FOR UPDATE`.execute(trx)).rows[0];
    if (!deposit) throw new PlatformError('Deposit not found', 404);
    if (deposit.customer_id !== null && deposit.customer_id !== invoiceRow.customer_id) {
      throw new PlatformError('Deposit belongs to another customer', 409);
    }
    const amounts = (await sql<{ deposit_applied: string; deposit_unapplied: string; deposit_refunded: string; paid: string }>`SELECT
      COALESCE((SELECT sum(amount) FROM invoice_deposit_applications
        WHERE organization_id=${p.orgId} AND deposit_id=${deposit.id}), 0)::text AS deposit_applied,
      COALESCE((SELECT sum(amount) FROM invoice_deposit_unapplications
        WHERE organization_id=${p.orgId} AND deposit_id=${deposit.id}), 0)::text AS deposit_unapplied,
      COALESCE((SELECT sum(amount) FROM invoice_deposit_refunds
        WHERE organization_id=${p.orgId} AND deposit_id=${deposit.id}), 0)::text AS deposit_refunded,
      (COALESCE((SELECT sum(amount) FROM invoice_payments WHERE organization_id=${p.orgId} AND invoice_id=${id}), 0)
        + COALESCE((SELECT sum(amount) FROM invoice_deposit_applications WHERE organization_id=${p.orgId} AND invoice_id=${id}), 0)
        - COALESCE((SELECT sum(amount) FROM invoice_deposit_unapplications WHERE organization_id=${p.orgId} AND invoice_id=${id}), 0))::text AS paid`.execute(trx)).rows[0];
    if (!amounts) throw new PlatformError('Deposit application failed', 500);
    const amountCents = parseCents(input.amount);
    const depositRemaining = parseCents(deposit.amount) - parseCents(amounts.deposit_applied) + parseCents(amounts.deposit_unapplied) - parseCents(amounts.deposit_refunded);
    if (amountCents > depositRemaining) throw new PlatformError('Deposit does not have enough remaining balance', 409);
    const balance = parseCents(invoiceRow.total) - parseCents(amounts.paid);
    if (amountCents > balance) throw new PlatformError('Deposit exceeds the invoice balance due', 409);
    const application = (await sql<{ id: string }>`INSERT INTO invoice_deposit_applications(organization_id, location_id, deposit_id, invoice_id, amount, applied_by)
      VALUES (${p.orgId}, ${invoice.location_id}, ${deposit.id}, ${id}, ${input.amount}::numeric,
        ${p.kind === 'session' ? p.userId : null}) RETURNING id`.execute(trx)).rows[0];
    if (!application) throw new Error('Deposit application failed');
    await auditAuth(trx, p, 'invoice.deposit.apply', 'invoice_deposit_application', application.id, invoice.location_id,
      { invoice_id: id, deposit_id: deposit.id, amount: input.amount });
    return invoiceView(trx, p.orgId, id);
  });
}

export async function refundInvoiceDeposit(db: Kysely<unknown>, p: Principal, id: string, input: RefundDepositInput): Promise<Row> {
  return db.transaction().execute(async trx => {
    const deposit = (await sql<{ id: string; location_id: string; amount: string }>`SELECT id, location_id, amount::text AS amount
      FROM invoice_deposits WHERE organization_id=${p.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!deposit) throw new PlatformError('Deposit not found', 404);
    await access(trx, p, 'invoices.write', deposit.location_id);
    const amounts = (await sql<{ applied: string; unapplied: string; refunded: string }>`SELECT
      COALESCE((SELECT sum(amount) FROM invoice_deposit_applications
        WHERE organization_id=${p.orgId} AND deposit_id=${deposit.id}), 0)::text AS applied,
      COALESCE((SELECT sum(amount) FROM invoice_deposit_unapplications
        WHERE organization_id=${p.orgId} AND deposit_id=${deposit.id}), 0)::text AS unapplied,
      COALESCE((SELECT sum(amount) FROM invoice_deposit_refunds
        WHERE organization_id=${p.orgId} AND deposit_id=${deposit.id}), 0)::text AS refunded`.execute(trx)).rows[0];
    if (!amounts) throw new PlatformError('Deposit refund failed', 500);
    const remaining = parseCents(deposit.amount) - parseCents(amounts.applied) + parseCents(amounts.unapplied) - parseCents(amounts.refunded);
    if (parseCents(input.amount) > remaining) throw new PlatformError('Refund exceeds the unapplied deposit balance', 409);
    const refund = (await sql<{ id: string }>`INSERT INTO invoice_deposit_refunds(organization_id, location_id, deposit_id, amount, method, reference, refunded_by)
      VALUES (${p.orgId}, ${deposit.location_id}, ${deposit.id}, ${input.amount}::numeric, ${input.method}, ${input.reference ?? null},
        ${p.kind === 'session' ? p.userId : null}) RETURNING id`.execute(trx)).rows[0];
    if (!refund) throw new Error('Deposit refund failed');
    await auditAuth(trx, p, 'invoice.deposit.refund', 'invoice_deposit_refund', refund.id, deposit.location_id,
      { deposit_id: deposit.id, amount: input.amount, method: input.method });
    const row = (await sql<Row>`SELECT id, organization_id, location_id, deposit_id, amount::text AS amount, method, reference, refunded_by, created_at
      FROM invoice_deposit_refunds WHERE organization_id=${p.orgId} AND id=${refund.id}`.execute(trx)).rows[0];
    if (!row) throw new Error('Deposit refund failed');
    return row;
  });
}

// Unapplying is append-only: it reverses part or all of an application and returns that money
// to the deposit's remaining balance. It is allowed on a voided invoice so the deposit can be recovered.
export async function unapplyInvoiceDeposit(db: Kysely<unknown>, p: Principal, id: string, input: UnapplyDepositInput): Promise<InvoiceView> {
  return db.transaction().execute(async trx => {
    const invoice = await invoiceLocation(trx, p, id, true);
    await access(trx, p, 'invoices.write', invoice.location_id);
    const application = (await sql<{ id: string; deposit_id: string; amount: string }>`SELECT id, deposit_id, amount::text AS amount
      FROM invoice_deposit_applications WHERE organization_id=${p.orgId} AND invoice_id=${id} AND id=${input.application_id}`.execute(trx)).rows[0];
    if (!application) throw new PlatformError('Deposit application not found', 404);
    const deposit = (await sql<{ id: string }>`SELECT id FROM invoice_deposits
      WHERE organization_id=${p.orgId} AND location_id=${invoice.location_id} AND id=${application.deposit_id} FOR UPDATE`.execute(trx)).rows[0];
    if (!deposit) throw new PlatformError('Deposit not found', 404);
    const unapplied = (await sql<{ total: string }>`SELECT COALESCE(sum(amount), 0)::text AS total
      FROM invoice_deposit_unapplications WHERE organization_id=${p.orgId} AND application_id=${application.id}`.execute(trx)).rows[0];
    const remainingApplied = parseCents(application.amount) - parseCents(unapplied?.total ?? '0');
    if (parseCents(input.amount) > remainingApplied) {
      throw new PlatformError('Unapply amount exceeds the applied amount on this invoice', 409);
    }
    const row = (await sql<{ id: string }>`INSERT INTO invoice_deposit_unapplications(organization_id, location_id, application_id, deposit_id, invoice_id, amount, reason, unapplied_by)
      VALUES (${p.orgId}, ${invoice.location_id}, ${application.id}, ${application.deposit_id}, ${id}, ${input.amount}::numeric, ${input.reason ?? null},
        ${p.kind === 'session' ? p.userId : null}) RETURNING id`.execute(trx)).rows[0];
    if (!row) throw new Error('Deposit unapplication failed');
    await auditAuth(trx, p, 'invoice.deposit.unapply', 'invoice_deposit_unapplication', row.id, invoice.location_id,
      { invoice_id: id, deposit_id: application.deposit_id, application_id: application.id, amount: input.amount, reason: input.reason ?? null });
    return invoiceView(trx, p.orgId, id);
  });
}

export async function voidInvoice(db: Kysely<unknown>, p: Principal, id: string, input: VoidInvoiceInput): Promise<InvoiceView> {
  return db.transaction().execute(async trx => {
    const invoice = await invoiceLocation(trx, p, id, true);
    await access(trx, p, 'invoices.write', invoice.location_id);
    const existing = (await sql`SELECT id FROM invoice_voids WHERE organization_id=${p.orgId} AND invoice_id=${id}`.execute(trx)).rows[0];
    if (existing) throw new PlatformError('Invoice is already void', 409);
    const voidRow = (await sql<{ id: string }>`INSERT INTO invoice_voids(organization_id, location_id, invoice_id, reason, voided_by)
      VALUES (${p.orgId}, ${invoice.location_id}, ${id}, ${input.reason ?? null}, ${p.kind === 'session' ? p.userId : null}) RETURNING id`.execute(trx)).rows[0];
    if (!voidRow) throw new Error('Invoice void failed');
    await auditAuth(trx, p, 'invoice.void', 'invoice_void', voidRow.id, invoice.location_id, { invoice_id: id });
    return invoiceView(trx, p.orgId, id);
  });
}
