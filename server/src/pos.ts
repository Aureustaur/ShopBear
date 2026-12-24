import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { posDefectiveUnit, posRestockStock, posSaleStock } from './inventory.js';
import { PlatformError, uuid } from './platform.js';
import {
  computeTax, defaultTaxability, formatCents, parseCents, taxShareCents,
  type LocationJurisdiction, type ProductType, type TaxRuleRecord,
} from './tax.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;

const short = z.string().trim().min(1).max(200);
const text = z.string().trim().max(4000);
const optionalText = text.nullable().optional();
const money = z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,2})?$/.test(value), 'Use a money amount with at most 2 places');
const quantity = z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,3})?$/.test(value) && Number(value) > 0, 'Quantity must be positive, up to 3 places');
const price = z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^\d{1,10}(?:\.\d{1,4})?$/.test(value), 'Use a price with at most 4 places');

export const createRegisterInput = z.object({ location_id: uuid, code: short, name: short }).strict();
export const openSessionInput = z.object({ location_id: uuid, register_id: uuid, opening_cash: money }).strict();
export const closeSessionInput = z.object({ counted_cash: money }).strict();
const saleLineInput = z.object({
  product_id: uuid, quantity, unit_price: price, bin_id: uuid.nullable().optional(), inventory_unit_id: uuid.nullable().optional(),
}).strict();
const tenderInput = z.object({ type: z.enum(['cash', 'card']), amount: money, card_reference: optionalText }).strict();
export const salePreviewInput = z.object({
  session_id: uuid, lines: z.array(saleLineInput).min(1).max(200),
}).strict();
export const createSaleInput = salePreviewInput.extend({ tenders: z.array(tenderInput).min(1).max(10) }).strict();
const refundLineInput = z.object({
  sale_line_id: uuid, quantity, disposition: z.enum(['restock', 'defective']), amount: money,
}).strict();
export const refundPreviewInput = z.object({
  session_id: uuid, lines: z.array(refundLineInput).min(1).max(200),
}).strict();
export const createRefundInput = refundPreviewInput.extend({ tender: tenderInput }).strict();

type SaleLineInput = z.infer<typeof saleLineInput>;
type TenderInput = z.infer<typeof tenderInput>;
type RefundLineInput = z.infer<typeof refundLineInput>;
type SaleLine = {
  id: string; product_id: string; bin_id: string | null; inventory_unit_id: string | null;
  quantity: string; unit_cost: string; line_total: string; taxable: boolean; tax_amount: string;
};

// Money is kept in cents to avoid decimal drift.
const cents = (value: string | null | undefined): number => Math.round(Number(value ?? 0) * 100);
const fromCents = (value: number): string => (value / 100).toFixed(2);

async function access(db: DB, p: Principal | null, permission: string, location: string | null): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  if (!location) throw new PlatformError('Choose an active location', 403);
  await requirePermission(db, p, permission, location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return p;
}
async function audit(db: DB, p: Principal, action: string, entity: string, id: string, location: string, after: unknown): Promise<void> {
  await auditAuth(db, p, action, entity, id, location, after);
}
type Session = { id: string; location_id: string; register_id: string; status: string };
async function loadSession(db: DB, p: Principal, id: string, lock = false): Promise<Session> {
  const row = (await sql<Session>`SELECT id,location_id,register_id,status FROM pos_sessions
    WHERE organization_id=${p.orgId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Session not found', 404);
  return row;
}
// Cash in the drawer: opening cash plus cash sales minus cash refunds.
async function expectedCashCents(db: DB, sessionId: string): Promise<number> {
  const row = (await sql<{ v: string }>`SELECT (
      (SELECT opening_cash FROM pos_sessions WHERE id=${sessionId})
      + COALESCE((SELECT sum(amount) FROM pos_payments WHERE session_id=${sessionId} AND sale_id IS NOT NULL AND tender_type='cash'),0)
      - COALESCE((SELECT sum(amount) FROM pos_payments WHERE session_id=${sessionId} AND refund_id IS NOT NULL AND tender_type='cash'),0)
    )::text AS v`.execute(db)).rows[0];
  return cents(row?.v);
}

// Registers
export async function listRegisters(db: DB, p: Principal, location: string): Promise<Row[]> {
  await access(db, p, 'pos.read', location);
  return (await sql<Row>`SELECT * FROM pos_registers WHERE organization_id=${p.orgId} AND location_id=${location} ORDER BY code`.execute(db)).rows;
}
export async function createRegister(db: Kysely<unknown>, p: Principal, input: z.infer<typeof createRegisterInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    await access(trx, p, 'pos.registers.manage', input.location_id);
    const row = (await sql<Row>`INSERT INTO pos_registers(organization_id,location_id,code,name) VALUES (${p.orgId},${input.location_id},${input.code},${input.name}) RETURNING *`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Register creation failed');
    await audit(trx, p, 'pos.register.create', 'pos_register', row.id, input.location_id, row);
    return row;
  });
}

// Sessions
export async function listSessions(db: DB, p: Principal, location: string): Promise<Row[]> {
  await access(db, p, 'pos.read', location);
  return (await sql<Row>`SELECT s.*, r.code AS register_code, r.name AS register_name FROM pos_sessions s JOIN pos_registers r ON r.id=s.register_id
    WHERE s.organization_id=${p.orgId} AND s.location_id=${location} ORDER BY s.opened_at DESC, s.id LIMIT 100`.execute(db)).rows;
}
export async function openRegisterSession(db: Kysely<unknown>, p: Principal, input: z.infer<typeof openSessionInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    await access(trx, p, 'pos.write', input.location_id);
    const register = (await sql<{ id: string }>`SELECT id FROM pos_registers WHERE organization_id=${p.orgId} AND location_id=${input.location_id} AND id=${input.register_id} AND is_active FOR UPDATE`.execute(trx)).rows[0];
    if (!register) throw new PlatformError('Register not found', 404);
    const open = (await sql`SELECT id FROM pos_sessions WHERE register_id=${input.register_id} AND status='open'`.execute(trx)).rows[0];
    if (open) throw new PlatformError('This register already has an open session', 409);
    const row = (await sql<Row>`INSERT INTO pos_sessions(organization_id,location_id,register_id,status,opening_cash,opened_by)
      VALUES (${p.orgId},${input.location_id},${input.register_id},'open',${input.opening_cash}::numeric,${p.kind === 'session' ? p.userId : null}) RETURNING *`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Session creation failed');
    await audit(trx, p, 'pos.session.open', 'pos_session', row.id, input.location_id, row);
    return row;
  });
}
export async function closeRegisterSession(db: Kysely<unknown>, p: Principal, id: string, input: z.infer<typeof closeSessionInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const session = await loadSession(trx, p, id, true);
    await access(trx, p, 'pos.write', session.location_id);
    if (session.status !== 'open') throw new PlatformError('Session is already closed', 409);
    const expected = await expectedCashCents(trx, id);
    const counted = cents(input.counted_cash);
    const row = (await sql<Row>`UPDATE pos_sessions SET status='closed', expected_cash=${fromCents(expected)}::numeric, counted_cash=${input.counted_cash}::numeric,
      variance=${fromCents(counted - expected)}::numeric, closed_by=${p.kind === 'session' ? p.userId : null}, closed_at=now()
      WHERE id=${id} RETURNING *`.execute(trx)).rows[0];
    if (!row) throw new Error('Session close failed');
    await audit(trx, p, 'pos.session.close', 'pos_session', id, session.location_id, row);
    return row;
  });
}

// Sales
type PricedLine = { productId: string; productType: ProductType; sku: string; description: string; quantity: string; unitPrice: string; binId: string | null; unitId: string | null; lineCents: number };
async function priceLines(trx: Transaction<unknown>, p: Principal, lines: SaleLineInput[]): Promise<PricedLine[]> {
  const out: PricedLine[] = [];
  for (const line of lines) {
    const product = (await sql<{ sku: string; name: string; product_type: string }>`SELECT sku,name,product_type FROM products
      WHERE organization_id=${p.orgId} AND id=${line.product_id} AND archived_at IS NULL FOR SHARE`.execute(trx)).rows[0];
    if (!product) throw new PlatformError('Product not found', 404);
    if (product.product_type !== 'part_bulk' && product.product_type !== 'part_serialized') throw new PlatformError('Walk-in sales need a stocked product');
    if (product.product_type === 'part_serialized' && (!line.inventory_unit_id || Number(line.quantity) !== 1)) throw new PlatformError('Select one serialized unit per line');
    if (product.product_type === 'part_bulk' && line.inventory_unit_id) throw new PlatformError('Bulk sale lines cannot specify a unit');
    out.push({
      productId: line.product_id, productType: product.product_type, sku: product.sku, description: product.name, quantity: line.quantity, unitPrice: line.unit_price,
      binId: line.bin_id ?? null, unitId: line.inventory_unit_id ?? null,
      lineCents: Math.round(Number(line.quantity) * Number(line.unit_price) * 100),
    });
  }
  return out;
}
// Prices the lines and applies the location's tax setup with the shared tax engine (walk-in sales are not tax exempt).
async function priceSale(trx: Transaction<unknown>, p: Principal, location: string, lines: SaleLineInput[]) {
  const priced = await priceLines(trx, p, lines);
  const locationRow = (await sql<{ city: string | null; region: string | null; county: string | null }>`SELECT city, region, county FROM locations
    WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL`.execute(trx)).rows[0];
  if (!locationRow) throw new PlatformError('Location not found', 404);
  const taxability: Record<string, boolean> = { ...defaultTaxability };
  const taxabilityRows = (await sql<{ product_type: ProductType; taxable: boolean }>`SELECT product_type, taxable FROM tax_item_taxability
    WHERE organization_id=${p.orgId} AND location_id=${location}`.execute(trx)).rows;
  for (const row of taxabilityRows) taxability[row.product_type] = row.taxable;
  const rules = (await sql<TaxRuleRecord>`SELECT jurisdiction_level AS level, jurisdiction_name AS name, rate::text AS rate,
    to_char(effective_from, 'YYYY-MM-DD') AS effective_from, to_char(effective_to, 'YYYY-MM-DD') AS effective_to, is_active
    FROM tax_rules WHERE organization_id=${p.orgId} AND location_id=${location}`.execute(trx)).rows;
  const jurisdiction: LocationJurisdiction = { state: locationRow.region, county: locationRow.county, city: locationRow.city };
  const date = new Date().toISOString().slice(0, 10);
  const taxableFlags = priced.map(line => taxability[line.productType] === true);
  const tax = computeTax({
    jurisdiction, rules, date, taxExempt: false,
    lines: priced.map((line, index) => ({ key: String(index), amount: formatCents(BigInt(line.lineCents)), taxable: taxableFlags[index] ?? false })),
  });
  const lineTax = new Map(tax.lines.map(item => [item.key, item.tax]));
  const subtotalCents = priced.reduce((sum, line) => sum + BigInt(line.lineCents), 0n);
  const taxCents = parseCents(tax.total);
  return {
    lines: priced.map((line, index) => ({ ...line, taxable: taxableFlags[index] ?? false, tax: lineTax.get(String(index)) ?? '0.00' })),
    subtotalCents, taxCents, totalCents: subtotalCents + taxCents, tax,
  };
}
// Splits the sale into cash kept and card. Cash may be overpaid; the difference is change.
export function tenderSplit(totalCents: number, tenders: TenderInput[]): { cashKept: number; cardTotal: number; change: number } {
  const cashTendered = tenders.filter(t => t.type === 'cash').reduce((sum, t) => sum + cents(t.amount), 0);
  const cardTotal = tenders.filter(t => t.type === 'card').reduce((sum, t) => sum + cents(t.amount), 0);
  if (cardTotal > totalCents) throw new PlatformError('Card tenders cannot exceed the sale total');
  const cashKept = totalCents - cardTotal;
  if (cashTendered < cashKept) throw new PlatformError('Tenders do not cover the sale total');
  return { cashKept, cardTotal, change: cashTendered - cashKept };
}

// Prices a sale draft and returns tax and totals without writing or changing stock.
export async function previewSale(db: Kysely<unknown>, p: Principal, input: z.infer<typeof salePreviewInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const session = await loadSession(trx, p, input.session_id);
    await access(trx, p, 'pos.write', session.location_id);
    if (session.status !== 'open') throw new PlatformError('Session is closed', 409);
    const priced = await priceSale(trx, p, session.location_id, input.lines);
    return {
      subtotal: formatCents(priced.subtotalCents), tax_amount: priced.tax.total, total: formatCents(priced.totalCents),
      lines: priced.lines.map((line, index) => ({
        index, product_id: line.productId, quantity: line.quantity, unit_price: line.unitPrice,
        line_total: fromCents(line.lineCents), taxable: line.taxable, tax_amount: line.tax,
      })),
      tax_lines: priced.tax.jurisdictions.map(item => ({
        jurisdiction_level: item.level, jurisdiction_name: item.name, rate: item.rate,
        taxable_amount: item.taxable_amount, tax_amount: item.tax,
      })),
    };
  });
}

export async function createSale(db: Kysely<unknown>, p: Principal, input: z.infer<typeof createSaleInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const session = await loadSession(trx, p, input.session_id, true);
    await access(trx, p, 'pos.write', session.location_id);
    if (session.status !== 'open') throw new PlatformError('Session is closed', 409);
    const priced = await priceSale(trx, p, session.location_id, input.lines);
    const totalCents = Number(priced.totalCents);
    if (totalCents <= 0) throw new PlatformError('Sale total must be positive');
    const split = tenderSplit(totalCents, input.tenders);
    for (const t of input.tenders) if (t.type === 'card' && !t.card_reference) throw new PlatformError('Card tenders need a card reference');
    const sale = (await sql<Row>`INSERT INTO pos_sales(organization_id,location_id,session_id,subtotal,tax_amount,total,change_due,created_by)
      VALUES (${p.orgId},${session.location_id},${session.id},${formatCents(priced.subtotalCents)}::numeric,${priced.tax.total}::numeric,${formatCents(priced.totalCents)}::numeric,${fromCents(split.change)}::numeric,${p.kind === 'session' ? p.userId : null}) RETURNING *`.execute(trx)).rows[0];
    if (!sale || typeof sale.id !== 'string') throw new Error('Sale creation failed');
    for (const line of priced.lines) {
      const stock = await posSaleStock(trx, p, { locationId: session.location_id, productId: line.productId, binId: line.binId, unitId: line.unitId, quantity: line.quantity, referenceType: 'pos_sale', referenceId: sale.id });
      await sql`INSERT INTO pos_sale_lines(organization_id,location_id,sale_id,product_id,bin_id,inventory_unit_id,description,sku,quantity,unit_price,unit_cost,line_total,taxable,tax_amount)
        VALUES (${p.orgId},${session.location_id},${sale.id},${line.productId},${line.binId},${line.unitId},${line.description},${line.sku},${line.quantity}::numeric,${line.unitPrice}::numeric,${stock.unitCost}::numeric,${fromCents(line.lineCents)}::numeric,${line.taxable},${line.tax}::numeric)`.execute(trx);
    }
    for (const item of priced.tax.jurisdictions) {
      await sql`INSERT INTO pos_sale_tax_lines(organization_id,location_id,sale_id,jurisdiction_level,jurisdiction_name,rate,taxable_amount,tax_amount)
        VALUES (${p.orgId},${session.location_id},${sale.id},${item.level},${item.name},${item.rate}::numeric,${item.taxable_amount}::numeric,${item.tax}::numeric)`.execute(trx);
    }
    // Payments record the amount kept, not the cash handed over. Change is not a payment.
    if (split.cashKept > 0) await sql`INSERT INTO pos_payments(organization_id,location_id,session_id,sale_id,tender_type,amount) VALUES (${p.orgId},${session.location_id},${session.id},${sale.id},'cash',${fromCents(split.cashKept)}::numeric)`.execute(trx);
    for (const t of input.tenders.filter(t => t.type === 'card')) {
      await sql`INSERT INTO pos_payments(organization_id,location_id,session_id,sale_id,tender_type,amount,card_reference) VALUES (${p.orgId},${session.location_id},${session.id},${sale.id},'card',${t.amount}::numeric,${t.card_reference ?? null})`.execute(trx);
    }
    await audit(trx, p, 'pos.sale.create', 'pos_sale', sale.id, session.location_id, { sale, lines: priced.lines.length });
    return (await loadSale(trx, p, sale.id)) ?? sale;
  });
}

const taxLinesJson = sql`(SELECT coalesce(json_agg(t ORDER BY CASE t.jurisdiction_level WHEN 'state' THEN 1 WHEN 'county' THEN 2 ELSE 3 END, t.jurisdiction_name, t.id),'[]'::json)
  FROM pos_sale_tax_lines t WHERE t.sale_id=s.id) AS tax_lines`;
async function loadSale(db: DB, p: Principal, id: string): Promise<Row | undefined> {
  return (await sql<Row>`SELECT s.*, (SELECT coalesce(json_agg(l ORDER BY l.created_at,l.id),'[]'::json) FROM pos_sale_lines l WHERE l.sale_id=s.id) AS lines, ${taxLinesJson}
    FROM pos_sales s WHERE s.organization_id=${p.orgId} AND s.id=${id}`.execute(db)).rows[0];
}
export async function listSales(db: DB, p: Principal, location: string, session: string | undefined): Promise<Row[]> {
  await access(db, p, 'pos.read', location);
  return (await sql<Row>`SELECT s.*, (SELECT coalesce(json_agg(l ORDER BY l.created_at,l.id),'[]'::json) FROM pos_sale_lines l WHERE l.sale_id=s.id) AS lines, ${taxLinesJson}
    FROM pos_sales s WHERE s.organization_id=${p.orgId} AND s.location_id=${location} AND (${session ?? null}::uuid IS NULL OR s.session_id=${session ?? null}::uuid)
    ORDER BY s.created_at DESC, s.id LIMIT 100`.execute(db)).rows;
}

// Tax rows for one refund: tax is the difference of the cumulative share before and after this refund,
// so partial refunds never over-refund tax and a full refund returns exactly the stored sale tax.
type RefundTaxRow = { jurisdiction_level: string; jurisdiction_name: string; rate: string; taxable_amount: string; tax_amount: string };
type PreparedRefund = {
  lines: (CheckedRefundLine & { tax_amount: string; taxRows: RefundTaxRow[] })[];
  taxCents: number; totalCents: number;
};
async function prepareRefund(trx: Transaction<unknown>, p: Principal, sale: { id: string; location_id: string }, lines: RefundLineInput[]): Promise<PreparedRefund> {
  const checked = await checkRefundLines(trx, p, sale.location_id, lines);
  const seen = new Set<string>();
  for (const line of checked) {
    if (seen.has(line.saleLine.id)) throw new PlatformError('Each sale line can appear once per refund', 400);
    seen.add(line.saleLine.id);
  }
  const jurisdictions = (await sql<{ level: string; name: string; rate: string }>`SELECT jurisdiction_level AS level, jurisdiction_name AS name, rate::text AS rate
    FROM pos_sale_tax_lines WHERE organization_id=${p.orgId} AND location_id=${sale.location_id} AND sale_id=${sale.id}
    ORDER BY CASE jurisdiction_level WHEN 'state' THEN 1 WHEN 'county' THEN 2 ELSE 3 END, jurisdiction_name, id`.execute(trx)).rows;
  const out: PreparedRefund['lines'] = [];
  let taxCents = 0;
  let baseCents = 0;
  for (const line of checked) {
    const amountCents = cents(line.amount);
    baseCents += amountCents;
    const taxRows: RefundTaxRow[] = [];
    let lineTaxCents = 0;
    if (amountCents > 0 && line.saleLine.taxable && cents(line.saleLine.tax_amount) > 0) {
      const priorBase = (await sql<{ a: string }>`SELECT COALESCE(sum(amount),0)::text AS a FROM pos_refund_lines
        WHERE organization_id=${p.orgId} AND location_id=${sale.location_id} AND sale_line_id=${line.saleLine.id}`.execute(trx)).rows[0];
      const cumulativeBaseCents = BigInt(cents(priorBase?.a ?? '0')) + BigInt(amountCents);
      for (const item of jurisdictions) {
        const priorTax = (await sql<{ t: string }>`SELECT COALESCE(sum(tax_amount),0)::text AS t FROM pos_refund_tax_lines
          WHERE organization_id=${p.orgId} AND location_id=${sale.location_id} AND sale_line_id=${line.saleLine.id}
            AND jurisdiction_level=${item.level} AND jurisdiction_name=${item.name} AND rate=${item.rate}::numeric`.execute(trx)).rows[0];
        const shareCents = taxShareCents(formatCents(cumulativeBaseCents), item.rate) - BigInt(cents(priorTax?.t ?? '0'));
        if (shareCents < 0n) throw new Error('Refund tax calculation failed');
        lineTaxCents += Number(shareCents);
        taxRows.push({
          jurisdiction_level: item.level, jurisdiction_name: item.name, rate: item.rate,
          taxable_amount: formatCents(BigInt(amountCents)), tax_amount: formatCents(shareCents),
        });
      }
    }
    taxCents += lineTaxCents;
    out.push({ ...line, tax_amount: fromCents(lineTaxCents), taxRows });
  }
  return { lines: out, taxCents, totalCents: baseCents + taxCents };
}

export async function previewRefund(db: Kysely<unknown>, p: Principal, saleId: string, input: z.infer<typeof refundPreviewInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const sale = (await sql<{ id: string; location_id: string }>`SELECT id,location_id FROM pos_sales WHERE organization_id=${p.orgId} AND id=${saleId}`.execute(trx)).rows[0];
    if (!sale) throw new PlatformError('Sale not found', 404);
    await access(trx, p, 'pos.write', sale.location_id);
    const session = await loadSession(trx, p, input.session_id);
    if (session.location_id !== sale.location_id) throw new PlatformError('Session is at another location', 409);
    if (session.status !== 'open') throw new PlatformError('Session is closed', 409);
    const prepared = await prepareRefund(trx, p, sale, input.lines);
    return {
      tax_amount: fromCents(prepared.taxCents), total: fromCents(prepared.totalCents),
      lines: prepared.lines.map(line => ({
        sale_line_id: line.saleLine.id, amount: line.amount, tax_amount: line.tax_amount,
        total: fromCents(cents(line.amount) + cents(line.tax_amount)),
      })),
    };
  });
}

// Returns and refunds. Checks run first, then one transaction writes the refund.
export async function createRefund(db: Kysely<unknown>, p: Principal, saleId: string, input: z.infer<typeof createRefundInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const sale = (await sql<{ id: string; location_id: string }>`SELECT id,location_id FROM pos_sales WHERE organization_id=${p.orgId} AND id=${saleId} FOR UPDATE`.execute(trx)).rows[0];
    if (!sale) throw new PlatformError('Sale not found', 404);
    await access(trx, p, 'pos.write', sale.location_id);
    const session = await loadSession(trx, p, input.session_id, true);
    if (session.location_id !== sale.location_id) throw new PlatformError('Session is at another location', 409);
    if (session.status !== 'open') throw new PlatformError('Session is closed', 409);
    const prepared = await prepareRefund(trx, p, sale, input.lines);
    const totalCents = prepared.totalCents;
    if (totalCents <= 0) throw new PlatformError('Refund total must be positive');
    if (cents(input.tender.amount) !== totalCents) throw new PlatformError('Refund tender must equal the refund total');
    if (input.tender.type === 'card' && !input.tender.card_reference) throw new PlatformError('Card refunds need a card reference');
    const refundId = randomUUID();
    const refund = (await sql<Row>`INSERT INTO pos_refunds(id,organization_id,location_id,session_id,sale_id,total,tax_amount,created_by)
      VALUES (${refundId},${p.orgId},${sale.location_id},${session.id},${sale.id},${fromCents(totalCents)}::numeric,${fromCents(prepared.taxCents)}::numeric,${p.kind === 'session' ? p.userId : null}) RETURNING *`.execute(trx)).rows[0];
    if (!refund) throw new Error('Refund creation failed');
    for (const line of prepared.lines) {
      const stockInput = { locationId: sale.location_id, productId: line.saleLine.product_id, binId: line.saleLine.bin_id, unitId: line.saleLine.inventory_unit_id, quantity: line.quantity, referenceType: 'pos_refund', referenceId: refundId };
      if (line.disposition === 'restock') await posRestockStock(trx, p, stockInput, line.saleLine.unit_cost);
      else await posDefectiveUnit(trx, p, stockInput);
      await sql`INSERT INTO pos_refund_lines(organization_id,location_id,refund_id,sale_line_id,product_id,quantity,amount,tax_amount,disposition,inventory_unit_id)
        VALUES (${p.orgId},${sale.location_id},${refundId},${line.saleLine.id},${line.saleLine.product_id},${line.quantity}::numeric,${line.amount}::numeric,${line.tax_amount}::numeric,${line.disposition},${line.saleLine.inventory_unit_id})`.execute(trx);
      for (const row of line.taxRows) {
        await sql`INSERT INTO pos_refund_tax_lines(organization_id,location_id,refund_id,sale_line_id,jurisdiction_level,jurisdiction_name,rate,taxable_amount,tax_amount)
          VALUES (${p.orgId},${sale.location_id},${refundId},${line.saleLine.id},${row.jurisdiction_level},${row.jurisdiction_name},${row.rate}::numeric,${row.taxable_amount}::numeric,${row.tax_amount}::numeric)`.execute(trx);
      }
    }
    await sql`INSERT INTO pos_payments(organization_id,location_id,session_id,refund_id,tender_type,amount,card_reference)
      VALUES (${p.orgId},${sale.location_id},${session.id},${refundId},${input.tender.type},${fromCents(totalCents)}::numeric,${input.tender.card_reference ?? null})`.execute(trx);
    await audit(trx, p, 'pos.refund.create', 'pos_refund', refundId, sale.location_id, { refund, lines: prepared.lines.length });
    return refund;
  });
}
type CheckedRefundLine = { saleLine: SaleLine; quantity: string; amount: string; disposition: 'restock' | 'defective' };
async function checkRefundLines(trx: Transaction<unknown>, p: Principal, location: string, lines: RefundLineInput[]): Promise<CheckedRefundLine[]> {
  const out: CheckedRefundLine[] = [];
  for (const line of lines) {
    const saleLine = (await sql<SaleLine>`SELECT id,product_id,bin_id,inventory_unit_id,quantity::text,unit_cost::text,line_total::text,taxable,tax_amount::text
      FROM pos_sale_lines WHERE organization_id=${p.orgId} AND location_id=${location} AND id=${line.sale_line_id} FOR UPDATE`.execute(trx)).rows[0];
    if (!saleLine) throw new PlatformError('Sale line not found', 404);
    const done = (await sql<{ q: string; a: string }>`SELECT COALESCE(sum(quantity),0)::text AS q, COALESCE(sum(amount),0)::text AS a FROM pos_refund_lines WHERE sale_line_id=${saleLine.id}`.execute(trx)).rows[0];
    // Quantities are in thousandths and money in cents, so integer math avoids float errors.
    const qtyMilli = Math.round(Number(line.quantity) * 1000);
    const remainingMilli = Math.round(Number(saleLine.quantity) * 1000) - Math.round(Number(done?.q ?? 0) * 1000);
    if (qtyMilli > remainingMilli) throw new PlatformError('Refund quantity exceeds the remaining quantity on this line', 409);
    const remainingCents = cents(saleLine.line_total) - cents(done?.a);
    const proRataCents = Math.round((qtyMilli / Math.round(Number(saleLine.quantity) * 1000)) * cents(saleLine.line_total));
    if (cents(line.amount) > Math.min(remainingCents, proRataCents)) throw new PlatformError('Refund amount exceeds the refundable amount on this line', 409);
    out.push({ saleLine, quantity: line.quantity, amount: line.amount, disposition: line.disposition });
  }
  return out;
}

// Z-report for one session. Totals come from stored rows only.
export async function zReport(db: DB, p: Principal, sessionId: string): Promise<Row> {
  const session = await loadSession(db, p, sessionId);
  await access(db, p, 'pos.read', session.location_id);
  const totals = (await sql<Row>`SELECT
      (SELECT count(*) FROM pos_sales WHERE session_id=${sessionId})::int AS sales_count,
      (SELECT COALESCE(sum(total),0)::text FROM pos_sales WHERE session_id=${sessionId}) AS gross_sales,
      (SELECT COALESCE(sum(tax_amount),0)::text FROM pos_sales WHERE session_id=${sessionId}) AS tax_amount,
      (SELECT COALESCE(sum(total),0)::text FROM pos_refunds WHERE session_id=${sessionId}) AS refunds,
      (SELECT COALESCE(sum(amount),0)::text FROM pos_payments WHERE session_id=${sessionId} AND sale_id IS NOT NULL AND tender_type='cash') AS cash_sales,
      (SELECT COALESCE(sum(amount),0)::text FROM pos_payments WHERE session_id=${sessionId} AND sale_id IS NOT NULL AND tender_type='card') AS card_sales,
      (SELECT COALESCE(sum(amount),0)::text FROM pos_payments WHERE session_id=${sessionId} AND refund_id IS NOT NULL AND tender_type='cash') AS cash_refunds,
      (SELECT COALESCE(sum(amount),0)::text FROM pos_payments WHERE session_id=${sessionId} AND refund_id IS NOT NULL AND tender_type='card') AS card_refunds`.execute(db)).rows[0];
  const detail = (await sql<Row>`SELECT id,status,opening_cash::text,expected_cash::text,counted_cash::text,variance::text,opened_at,closed_at FROM pos_sessions WHERE id=${sessionId}`.execute(db)).rows[0] ?? {};
  const net = cents(String(totals?.gross_sales)) - cents(String(totals?.refunds));
  return {
    session: detail, sales_count: totals?.sales_count ?? 0, gross_sales: totals?.gross_sales ?? '0.00', tax_amount: totals?.tax_amount ?? '0.00',
    refunds: totals?.refunds ?? '0.00', net_sales: fromCents(net),
    tenders: { cash_sales: totals?.cash_sales, card_sales: totals?.card_sales, cash_refunds: totals?.cash_refunds, card_refunds: totals?.card_refunds },
    expected_cash: detail.expected_cash ?? null, counted_cash: detail.counted_cash ?? null, variance: detail.variance ?? null,
  };
}
