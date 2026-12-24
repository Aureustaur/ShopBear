import { randomBytes, randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { posDefectiveUnit, posRestockStock, posSaleStock } from './inventory.js';
import { getBranding, PlatformError, uuid } from './platform.js';
import { discoverPrinterDevices, drawerPulseBuffer, printerCodePages, printerConnectionTypes, receiptEscpos, sendDevice, sendEscpos, type PrinterCodePage } from './printer.js';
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
const tenderInput = z.object({ type: z.enum(['cash', 'card', 'store_credit']), amount: money, card_reference: optionalText, store_credit_code: short.optional() }).strict();
export const drawerKickInput = z.object({ reason: optionalText }).strict();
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
// Splits the sale into cash kept, card, and store credit. Cash may be overpaid; the difference is change.
// Card and store credit do not give change and cannot exceed the sale total.
export function tenderSplit(totalCents: number, tenders: TenderInput[]): { cashKept: number; cardTotal: number; change: number } {
  const cashTendered = tenders.filter(t => t.type === 'cash').reduce((sum, t) => sum + cents(t.amount), 0);
  const cardTotal = tenders.filter(t => t.type === 'card').reduce((sum, t) => sum + cents(t.amount), 0);
  const storeCreditTotal = tenders.filter(t => t.type === 'store_credit').reduce((sum, t) => sum + cents(t.amount), 0);
  if (cardTotal > totalCents) throw new PlatformError('Card tenders cannot exceed the sale total');
  if (cardTotal + storeCreditTotal > totalCents) throw new PlatformError('Card and store credit tenders cannot exceed the sale total');
  const cashKept = totalCents - cardTotal - storeCreditTotal;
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
  const created = await db.transaction().execute(async trx => {
    const session = await loadSession(trx, p, input.session_id, true);
    await access(trx, p, 'pos.write', session.location_id);
    if (session.status !== 'open') throw new PlatformError('Session is closed', 409);
    const priced = await priceSale(trx, p, session.location_id, input.lines);
    const totalCents = Number(priced.totalCents);
    if (totalCents <= 0) throw new PlatformError('Sale total must be positive');
    const split = tenderSplit(totalCents, input.tenders);
    for (const t of input.tenders) if (t.type === 'card' && !t.card_reference) throw new PlatformError('Card tenders need a card reference');
    const storeCreditTenders = input.tenders.filter(t => t.type === 'store_credit');
    if (storeCreditTenders.length > 1) throw new PlatformError('Only one store credit tender is allowed', 400);
    const storeCreditTender = storeCreditTenders[0];
    let storeCredit: { id: string; code: string } | null = null;
    if (storeCreditTender) {
      const creditCode = storeCreditTender.store_credit_code;
      if (!creditCode) throw new PlatformError('Store credit tenders need a store credit code', 400);
      const amountCents = cents(storeCreditTender.amount);
      if (amountCents <= 0) throw new PlatformError('Store credit amount must be positive', 400);
      const credit = (await sql<{ id: string; code: string; balance: string; is_active: boolean }>`SELECT id, code, balance::text AS balance, is_active FROM store_credits
        WHERE organization_id=${p.orgId} AND location_id=${session.location_id} AND code=${creditCode} FOR UPDATE`.execute(trx)).rows[0];
      if (!credit) throw new PlatformError('Store credit not found', 404);
      if (!credit.is_active) throw new PlatformError('Store credit is not active', 409);
      if (cents(credit.balance) < amountCents) throw new PlatformError('Store credit balance is too low', 409);
      storeCredit = { id: credit.id, code: credit.code };
    }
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
    if (storeCreditTender && storeCredit) {
      await sql`UPDATE store_credits SET balance=balance-${storeCreditTender.amount}::numeric, updated_at=now()
        WHERE organization_id=${p.orgId} AND location_id=${session.location_id} AND id=${storeCredit.id}`.execute(trx);
      await sql`INSERT INTO pos_payments(organization_id,location_id,session_id,sale_id,tender_type,amount,store_credit_id)
        VALUES (${p.orgId},${session.location_id},${session.id},${sale.id},'store_credit',${storeCreditTender.amount}::numeric,${storeCredit.id})`.execute(trx);
      await sql`INSERT INTO store_credit_transactions(organization_id,location_id,credit_id,kind,amount,sale_id,created_by)
        VALUES (${p.orgId},${session.location_id},${storeCredit.id},'redeem',${storeCreditTender.amount}::numeric,${sale.id},${p.kind === 'session' ? p.userId : null})`.execute(trx);
      await audit(trx, p, 'pos.store_credit.redeem', 'store_credit', storeCredit.id, session.location_id, { code: storeCredit.code, amount: storeCreditTender.amount, sale_id: sale.id });
    }
    await audit(trx, p, 'pos.sale.create', 'pos_sale', sale.id, session.location_id, { sale, lines: priced.lines.length });
    return { sale: (await loadSale(trx, p, sale.id)) ?? sale, location_id: session.location_id };
  });
  const printed = await autoPrintSaleReceipt(db, p, String(created.sale.id), created.location_id);
  return { ...created.sale, ...printed };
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

async function newStoreCreditCode(db: DB, p: Principal, location: string): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = `SC-${randomBytes(4).toString('hex').toUpperCase()}`;
    const taken = (await sql`SELECT 1 FROM store_credits WHERE organization_id=${p.orgId} AND location_id=${location} AND code=${code}`.execute(db)).rows[0];
    if (!taken) return code;
  }
  throw new Error('Store credit code generation failed');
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
    let storeCredit: { id: string; code: string } | null = null;
    if (input.tender.type === 'store_credit') {
      const code = await newStoreCreditCode(trx, p, sale.location_id);
      const created = (await sql<{ id: string; code: string }>`INSERT INTO store_credits(organization_id,location_id,code,original_amount,balance,created_by)
        VALUES (${p.orgId},${sale.location_id},${code},${fromCents(totalCents)}::numeric,${fromCents(totalCents)}::numeric,${p.kind === 'session' ? p.userId : null}) RETURNING id, code`.execute(trx)).rows[0];
      if (!created) throw new Error('Store credit creation failed');
      storeCredit = created;
    }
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
    await sql`INSERT INTO pos_payments(organization_id,location_id,session_id,refund_id,tender_type,amount,card_reference,store_credit_id)
      VALUES (${p.orgId},${sale.location_id},${session.id},${refundId},${input.tender.type},${fromCents(totalCents)}::numeric,${input.tender.card_reference ?? null},${storeCredit?.id ?? null})`.execute(trx);
    if (storeCredit) {
      await sql`INSERT INTO store_credit_transactions(organization_id,location_id,credit_id,kind,amount,refund_id,created_by)
        VALUES (${p.orgId},${sale.location_id},${storeCredit.id},'issue',${fromCents(totalCents)}::numeric,${refundId},${p.kind === 'session' ? p.userId : null})`.execute(trx);
      await audit(trx, p, 'pos.store_credit.issue', 'store_credit', storeCredit.id, sale.location_id, { code: storeCredit.code, amount: fromCents(totalCents), refund_id: refundId });
    }
    await audit(trx, p, 'pos.refund.create', 'pos_refund', refundId, sale.location_id, { refund, lines: prepared.lines.length });
    return { ...refund, store_credit_code: storeCredit?.code ?? null };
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
      (SELECT COALESCE(sum(amount),0)::text FROM pos_payments WHERE session_id=${sessionId} AND refund_id IS NOT NULL AND tender_type='card') AS card_refunds,
      (SELECT COALESCE(sum(amount),0)::text FROM pos_payments WHERE session_id=${sessionId} AND sale_id IS NOT NULL AND tender_type='store_credit') AS store_credit_sales,
      (SELECT COALESCE(sum(amount),0)::text FROM pos_payments WHERE session_id=${sessionId} AND refund_id IS NOT NULL AND tender_type='store_credit') AS store_credit_refunds,
      (SELECT count(*) FROM pos_drawer_kicks WHERE session_id=${sessionId})::int AS drawer_kicks`.execute(db)).rows[0];
  const detail = (await sql<Row>`SELECT id,status,opening_cash::text,expected_cash::text,counted_cash::text,variance::text,opened_at,closed_at FROM pos_sessions WHERE id=${sessionId}`.execute(db)).rows[0] ?? {};
  const net = cents(String(totals?.gross_sales)) - cents(String(totals?.refunds));
  return {
    session: detail, sales_count: totals?.sales_count ?? 0, gross_sales: totals?.gross_sales ?? '0.00', tax_amount: totals?.tax_amount ?? '0.00',
    refunds: totals?.refunds ?? '0.00', net_sales: fromCents(net),
    tenders: {
      cash_sales: totals?.cash_sales, card_sales: totals?.card_sales, cash_refunds: totals?.cash_refunds, card_refunds: totals?.card_refunds,
      store_credit_sales: totals?.store_credit_sales, store_credit_refunds: totals?.store_credit_refunds,
    },
    drawer_kicks: totals?.drawer_kicks ?? 0,
    expected_cash: detail.expected_cash ?? null, counted_cash: detail.counted_cash ?? null, variance: detail.variance ?? null,
  };
}

// Store credits
export async function listStoreCredits(db: DB, p: Principal, location: string): Promise<Row[]> {
  await access(db, p, 'pos.read', location);
  return (await sql<Row>`SELECT id, organization_id, location_id, code, original_amount::text AS original_amount, balance::text AS balance,
      is_active, created_by, created_at, updated_at
    FROM store_credits WHERE organization_id=${p.orgId} AND location_id=${location} ORDER BY created_at DESC, id DESC LIMIT 100`.execute(db)).rows;
}

// Printer settings for one location. An enabled printer with a host or device path is configured.
const devicePathPattern = /^\/dev\/(usb\/lp\d+|ttyUSB\d+|ttyACM\d+|serial\/by-id\/[A-Za-z0-9._:-]+)$/;
export const printerSettingsInput = z.object({
  location_id: uuid,
  host: z.preprocess(value => typeof value === 'string' && value.trim() === '' ? null : value,
    z.string().trim().max(255).regex(/^[A-Za-z0-9._:-]+$/, 'Use a host name or IP address').nullable()),
  port: z.union([z.number().int(), z.string().regex(/^\d+$/).transform(Number)]).refine(value => value >= 1 && value <= 65535, 'Use a port from 1 to 65535'),
  is_enabled: z.boolean(),
  connection_type: z.enum(printerConnectionTypes).optional(),
  device_path: z.preprocess(value => typeof value === 'string' && value.trim() === '' ? null : value,
    z.string().trim().max(255).regex(devicePathPattern, 'Use a local printer device path under /dev').nullable()).optional(),
  code_page: z.enum(printerCodePages).optional(),
}).strict();

type PrinterRow = {
  location_id: string; host: string | null; port: number; is_enabled: boolean;
  connection_type: 'network' | 'usb' | 'serial'; device_path: string | null; code_page: PrinterCodePage; updated_at: unknown;
};
async function loadPrinterRow(db: DB, orgId: string, location: string): Promise<PrinterRow | null> {
  return (await sql<PrinterRow>`SELECT location_id, host, port, is_enabled, connection_type, device_path, code_page, updated_at FROM pos_printer_settings
    WHERE organization_id=${orgId} AND location_id=${location}`.execute(db)).rows[0] ?? null;
}
function printerView(location: string, row: PrinterRow | null): Row {
  const host = row?.host ?? null;
  const port = row?.port ?? 9100;
  const is_enabled = row?.is_enabled ?? true;
  const connection_type = row?.connection_type ?? 'network';
  const device_path = row?.device_path ?? null;
  const code_page = row?.code_page ?? 'PC437';
  const configured = is_enabled && (connection_type === 'network' ? host !== null : device_path !== null);
  return { location_id: location, host, port, is_enabled, connection_type, device_path, code_page, configured, updated_at: row?.updated_at ?? null };
}
type PrinterTarget = { kind: 'network'; host: string; port: number } | { kind: 'device'; devicePath: string };
function printerTarget(row: PrinterRow | null): PrinterTarget | null {
  if (!row || !row.is_enabled) return null;
  if (row.connection_type === 'network') return row.host !== null ? { kind: 'network', host: row.host, port: row.port } : null;
  return row.device_path !== null ? { kind: 'device', devicePath: row.device_path } : null;
}
async function deliverToPrinter(target: PrinterTarget, data: Buffer): Promise<void> {
  if (target.kind === 'network') await sendEscpos(target.host, target.port, data);
  else await sendDevice(target.devicePath, data);
}
async function sendToPrinter(db: DB, p: Principal, action: string, entity: string, id: string, location: string, row: PrinterRow | null, data: Buffer): Promise<void> {
  const target = printerTarget(row);
  if (!target) throw new PlatformError('Receipt printer is not configured', 409);
  try {
    await deliverToPrinter(target, data);
    await auditAuth(db, p, action, entity, id, location, { sent: true });
  } catch (error) {
    await auditAuth(db, p, action, entity, id, location, { sent: false });
    throw new PlatformError(error instanceof Error ? error.message : 'Receipt printer did not respond', 502);
  }
}

export async function getPrinterSettings(db: DB, p: Principal, location: string): Promise<Row> {
  await access(db, p, 'pos.read', location);
  return printerView(location, await loadPrinterRow(db, p.orgId, location));
}
export async function setPrinterSettings(db: Kysely<unknown>, p: Principal, input: z.infer<typeof printerSettingsInput>): Promise<Row> {
  const connection_type = input.connection_type ?? 'network';
  const device_path = input.device_path ?? null;
  const code_page = input.code_page ?? 'PC437';
  return db.transaction().execute(async trx => {
    await access(trx, p, 'pos.registers.manage', input.location_id);
    const row = (await sql<PrinterRow>`INSERT INTO pos_printer_settings(organization_id,location_id,host,port,is_enabled,connection_type,device_path,code_page,updated_by,updated_at)
      VALUES (${p.orgId},${input.location_id},${input.host},${input.port},${input.is_enabled},${connection_type},${device_path},${code_page},${p.kind === 'session' ? p.userId : null},now())
      ON CONFLICT (location_id) DO UPDATE SET organization_id=EXCLUDED.organization_id, host=EXCLUDED.host, port=EXCLUDED.port,
        is_enabled=EXCLUDED.is_enabled, connection_type=EXCLUDED.connection_type, device_path=EXCLUDED.device_path, code_page=EXCLUDED.code_page,
        updated_by=EXCLUDED.updated_by, updated_at=now()
      RETURNING location_id, host, port, is_enabled, connection_type, device_path, code_page, updated_at`.execute(trx)).rows[0] ?? null;
    await auditAuth(trx, p, 'pos.printer.update', 'pos_printer_settings', input.location_id, input.location_id,
      { host: input.host, port: input.port, is_enabled: input.is_enabled, connection_type, device_path, code_page });
    return printerView(input.location_id, row);
  });
}
export async function discoverPrinters(db: DB, p: Principal, location: string): Promise<Row> {
  await access(db, p, 'pos.registers.manage', location);
  return { devices: await discoverPrinterDevices() };
}
export async function testPrinter(db: Kysely<unknown>, p: Principal, location: string): Promise<{ sent: boolean }> {
  await access(db, p, 'pos.registers.manage', location);
  const row = await loadPrinterRow(db, p.orgId, location);
  const place = (await sql<{ name: string }>`SELECT name FROM locations WHERE organization_id=${p.orgId} AND id=${location}`.execute(db)).rows[0];
  const text = `ShopBear printer test\n${place?.name ?? location}\n${new Date().toISOString().slice(0, 19).replace('T', ' ')}`;
  await sendToPrinter(db, p, 'pos.printer.test', 'pos_printer_settings', location, location, row, receiptEscpos(text, row?.code_page ?? 'PC437'));
  return { sent: true };
}
export async function printReceipt(db: Kysely<unknown>, p: Principal, saleId: string): Promise<Row> {
  const located = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM pos_sales WHERE organization_id=${p.orgId} AND id=${saleId}`.execute(db)).rows[0];
  if (!located) throw new PlatformError('Sale not found', 404);
  await access(db, p, 'pos.write', located.location_id);
  const row = await loadPrinterRow(db, p.orgId, located.location_id);
  if (!printerTarget(row)) throw new PlatformError('Receipt printer is not configured', 409);
  const receipt = await saleReceipt(db, p, saleId);
  await sendToPrinter(db, p, 'pos.receipt.print', 'pos_sale', saleId, located.location_id, row, receiptEscpos(String(receipt.text), row?.code_page ?? 'PC437'));
  return { printed: true, sale_id: saleId, number: receipt.number };
}

export async function drawerKick(db: Kysely<unknown>, p: Principal, sessionId: string, input: z.infer<typeof drawerKickInput>): Promise<Row> {
  const logged = await db.transaction().execute(async trx => {
    const session = await loadSession(trx, p, sessionId, true);
    await access(trx, p, 'pos.write', session.location_id);
    if (session.status !== 'open') throw new PlatformError('Session is closed', 409);
    const row = (await sql<Row>`INSERT INTO pos_drawer_kicks(organization_id,location_id,session_id,reason,created_by)
      VALUES (${p.orgId},${session.location_id},${sessionId},${input.reason ?? null},${p.kind === 'session' ? p.userId : null}) RETURNING *`.execute(trx)).rows[0];
    if (!row) throw new Error('Drawer kick failed');
    return { row, location: session.location_id };
  });
  const printer = await loadPrinterRow(db, p.orgId, logged.location);
  let print_status: 'not_configured' | 'sent' | 'failed' = 'not_configured';
  let print_error: string | null = null;
  const target = printerTarget(printer);
  if (target) {
    try {
      await deliverToPrinter(target, drawerPulseBuffer());
      print_status = 'sent';
    } catch (error) {
      print_status = 'failed';
      print_error = (error instanceof Error ? error.message : 'Printer error').slice(0, 200);
    }
  }
  await auditAuth(db, p, 'pos.drawer.kick', 'pos_drawer_kick', String(logged.row.id), logged.location, { ...logged.row, print_status, print_error });
  return { ...logged.row, escpos_command: drawerPulseBuffer().toString('base64'), print_status, print_error };
}

// Printable receipt built from stored sale rows and effective branding only.
const RECEIPT_WIDTH = 40;
const receiptCentre = (value: string): string => {
  const line = value.slice(0, RECEIPT_WIDTH);
  return ' '.repeat(Math.max(0, Math.floor((RECEIPT_WIDTH - line.length) / 2))) + line;
};
const receiptRow = (left: string, right: string): string => {
  const rightSize = right.length;
  const text = left.slice(0, Math.max(0, RECEIPT_WIDTH - rightSize - 1)).padEnd(Math.max(0, RECEIPT_WIDTH - rightSize));
  return text + right;
};
export async function saleReceipt(db: DB, p: Principal, saleId: string): Promise<Row> {
  const located = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM pos_sales WHERE organization_id=${p.orgId} AND id=${saleId}`.execute(db)).rows[0];
  if (!located) throw new PlatformError('Sale not found', 404);
  await access(db, p, 'pos.read', located.location_id);
  return buildSaleReceipt(db, p, located.location_id, saleId);
}

async function buildSaleReceipt(db: DB, p: Principal, locationId: string, saleId: string): Promise<Row> {
  const sale = (await sql<Row>`SELECT s.id, s.number::text AS number, s.subtotal::text AS subtotal, s.tax_amount::text AS tax_amount, s.total::text AS total,
      s.change_due::text AS change_due, s.created_at, to_char(s.created_at, 'YYYY-MM-DD HH24:MI') AS created_label,
      l.name AS location_name, l.address_line1, l.address_line2, l.city, l.region, l.postal_code, l.phone,
      r.code AS register_code, r.name AS register_name, u.display_name AS cashier_name
    FROM pos_sales s JOIN locations l ON l.id=s.location_id JOIN pos_sessions ps ON ps.id=s.session_id JOIN pos_registers r ON r.id=ps.register_id
    LEFT JOIN users u ON u.id=s.created_by
    WHERE s.organization_id=${p.orgId} AND s.id=${saleId}`.execute(db)).rows[0];
  if (!sale) throw new PlatformError('Sale not found', 404);
  const lines = (await sql<Row>`SELECT description, sku, quantity::text AS quantity, unit_price::text AS unit_price, line_total::text AS line_total, tax_amount::text AS tax_amount
    FROM pos_sale_lines WHERE organization_id=${p.orgId} AND sale_id=${saleId} ORDER BY created_at, id`.execute(db)).rows;
  const taxLines = (await sql<Row>`SELECT jurisdiction_level, jurisdiction_name, rate::text AS rate, taxable_amount::text AS taxable_amount, tax_amount::text AS tax_amount
    FROM pos_sale_tax_lines WHERE organization_id=${p.orgId} AND sale_id=${saleId}
    ORDER BY CASE jurisdiction_level WHEN 'state' THEN 1 WHEN 'county' THEN 2 ELSE 3 END, jurisdiction_name, id`.execute(db)).rows;
  const payments = (await sql<Row>`SELECT pm.tender_type, pm.amount::text AS amount, pm.card_reference, sc.code AS store_credit_code
    FROM pos_payments pm LEFT JOIN store_credits sc ON sc.id=pm.store_credit_id
    WHERE pm.organization_id=${p.orgId} AND pm.sale_id=${saleId} ORDER BY pm.created_at, pm.id`.execute(db)).rows;
  const branding = await getBranding(db, locationId);
  const brandName = typeof branding.brand_name === 'string' ? branding.brand_name : 'ShopBear';
  const header = typeof branding.receipt_header === 'string' ? branding.receipt_header : null;
  const footer = typeof branding.receipt_footer === 'string' ? branding.receipt_footer : null;
  const rule = '-'.repeat(RECEIPT_WIDTH);
  const text: string[] = [receiptCentre(brandName)];
  if (header) text.push(receiptCentre(header));
  text.push(rule, receiptCentre(String(sale.location_name)));
  for (const key of ['address_line1', 'address_line2'] as const) if (typeof sale[key] === 'string' && sale[key]) text.push(receiptCentre(String(sale[key])));
  const cityLine = [sale.city, sale.region, sale.postal_code].filter(value => typeof value === 'string' && value).join(', ');
  if (cityLine) text.push(receiptCentre(cityLine));
  if (typeof sale.phone === 'string' && sale.phone) text.push(receiptCentre(sale.phone));
  text.push(rule, receiptRow(`Sale #${String(sale.number)}`, String(sale.created_label)), `Register: ${String(sale.register_code)} ${String(sale.register_name)}`);
  if (typeof sale.cashier_name === 'string' && sale.cashier_name) text.push(`Cashier: ${sale.cashier_name}`);
  text.push(rule);
  for (const line of lines) {
    text.push(String(line.description).slice(0, RECEIPT_WIDTH));
    text.push(receiptRow(`  ${String(line.quantity)} x ${String(line.unit_price)}`, String(line.line_total)));
  }
  text.push(rule, receiptRow('Subtotal', String(sale.subtotal)), receiptRow('Tax', String(sale.tax_amount)), receiptRow('Total', String(sale.total)));
  for (const payment of payments) {
    const label = payment.tender_type === 'store_credit' ? 'Store credit' : payment.tender_type === 'card' ? 'Card' : 'Cash';
    const detail = payment.card_reference ? ` (${String(payment.card_reference)})` : payment.store_credit_code ? ` ${String(payment.store_credit_code)}` : '';
    text.push(receiptRow(label + detail, String(payment.amount)));
  }
  if (Number(sale.change_due) > 0) text.push(receiptRow('Change', String(sale.change_due)));
  if (taxLines.length > 0) {
    text.push(rule);
    for (const item of taxLines) text.push(receiptRow(`  ${String(item.jurisdiction_name)} (${String(item.rate)})`, String(item.tax_amount)));
  }
  text.push(rule);
  if (footer) text.push(receiptCentre(footer));
  return {
    sale_id: saleId, number: sale.number, created_at: sale.created_at,
    location: {
      name: sale.location_name, address_line1: sale.address_line1 ?? null, address_line2: sale.address_line2 ?? null,
      city: sale.city ?? null, region: sale.region ?? null, postal_code: sale.postal_code ?? null, phone: sale.phone ?? null,
    },
    register: { code: sale.register_code, name: sale.register_name },
    cashier_name: sale.cashier_name ?? null, lines, tax_lines: taxLines,
    subtotal: sale.subtotal, tax_amount: sale.tax_amount, total: sale.total, change_due: sale.change_due, payments,
    branding: { brand_name: brandName, receipt_header: header, receipt_footer: footer },
    text: text.join('\n'),
  };
}

// Automatic receipt print after a sale. A printer failure never fails the sale; the result is returned and audited.
async function autoPrintSaleReceipt(db: Kysely<unknown>, p: Principal, saleId: string, location: string): Promise<{ print_status: 'not_configured' | 'sent' | 'failed'; print_error: string | null }> {
  const printer = await loadPrinterRow(db, p.orgId, location);
  const target = printerTarget(printer);
  if (!target) return { print_status: 'not_configured', print_error: null };
  try {
    const receipt = await buildSaleReceipt(db, p, location, saleId);
    await deliverToPrinter(target, receiptEscpos(String(receipt.text), printer?.code_page ?? 'PC437'));
    await auditAuth(db, p, 'pos.receipt.auto_print', 'pos_sale', saleId, location, { sent: true, automatic: true });
    return { print_status: 'sent', print_error: null };
  } catch (error) {
    const printError = (error instanceof Error ? error.message : 'Printer error').slice(0, 200);
    await auditAuth(db, p, 'pos.receipt.auto_print', 'pos_sale', saleId, location, { sent: false, automatic: true, error: printError });
    return { print_status: 'failed', print_error: printError };
  }
}

const quantityLabel = (value: unknown): string => {
  const raw = String(value);
  return raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw;
};

// Recent refunds at a location, with stored line details.
export async function listRefunds(db: DB, p: Principal, location: string): Promise<Row[]> {
  await access(db, p, 'pos.read', location);
  const rows = (await sql<Row>`SELECT rf.id, rf.organization_id, rf.location_id, rf.session_id, rf.sale_id, s.number::text AS sale_number,
      rf.total::text AS total, rf.tax_amount::text AS tax_amount, rf.created_by, rf.created_at,
      (SELECT pm.tender_type FROM pos_payments pm WHERE pm.organization_id=rf.organization_id AND pm.refund_id=rf.id
        ORDER BY pm.created_at, pm.id LIMIT 1) AS tender_type,
      (SELECT sc.code FROM pos_payments pm JOIN store_credits sc ON sc.id=pm.store_credit_id
        WHERE pm.organization_id=rf.organization_id AND pm.refund_id=rf.id AND pm.store_credit_id IS NOT NULL
        ORDER BY pm.created_at, pm.id LIMIT 1) AS store_credit_code,
      (SELECT COALESCE(json_agg(json_build_object('id', rl.id, 'sale_line_id', rl.sale_line_id, 'description', sl.description, 'sku', sl.sku,
          'quantity', rl.quantity::text, 'amount', rl.amount::text, 'tax_amount', rl.tax_amount::text, 'disposition', rl.disposition) ORDER BY rl.created_at, rl.id), '[]'::json)
        FROM pos_refund_lines rl JOIN pos_sale_lines sl ON sl.id=rl.sale_line_id
        WHERE rl.organization_id=rf.organization_id AND rl.refund_id=rf.id) AS lines
    FROM pos_refunds rf JOIN pos_sales s ON s.id=rf.sale_id
    WHERE rf.organization_id=${p.orgId} AND rf.location_id=${location}
    ORDER BY rf.created_at DESC, rf.id DESC LIMIT 100`.execute(db)).rows;
  return rows.map((row): Row => ({
    ...row,
    lines: Array.isArray(row.lines) ? (row.lines as Row[]).map((line): Row => ({ ...line, quantity: quantityLabel(line.quantity) })) : [],
  }));
}

// Printable refund receipt built from stored refund rows and effective branding only.
export async function refundReceipt(db: DB, p: Principal, refundId: string): Promise<Row> {
  const located = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM pos_refunds
    WHERE organization_id=${p.orgId} AND id=${refundId}`.execute(db)).rows[0];
  if (!located) throw new PlatformError('Refund not found', 404);
  await access(db, p, 'pos.read', located.location_id);
  const refund = (await sql<Row>`SELECT rf.id, rf.sale_id, rf.total::text AS total, rf.tax_amount::text AS tax_amount, rf.created_at,
      to_char(rf.created_at, 'YYYY-MM-DD HH24:MI') AS created_label, s.number::text AS sale_number,
      l.name AS location_name, l.address_line1, l.address_line2, l.city, l.region, l.postal_code, l.phone,
      r.code AS register_code, r.name AS register_name, u.display_name AS cashier_name
    FROM pos_refunds rf JOIN pos_sales s ON s.id=rf.sale_id JOIN locations l ON l.id=rf.location_id
    JOIN pos_sessions ps ON ps.id=rf.session_id JOIN pos_registers r ON r.id=ps.register_id
    LEFT JOIN users u ON u.id=rf.created_by
    WHERE rf.organization_id=${p.orgId} AND rf.id=${refundId}`.execute(db)).rows[0];
  if (!refund) throw new PlatformError('Refund not found', 404);
  const lines = (await sql<Row>`SELECT rl.id, rl.sale_line_id, sl.description, sl.sku, rl.quantity::text AS quantity,
      rl.amount::text AS amount, rl.tax_amount::text AS tax_amount, rl.disposition
    FROM pos_refund_lines rl JOIN pos_sale_lines sl ON sl.id=rl.sale_line_id
    WHERE rl.organization_id=${p.orgId} AND rl.refund_id=${refundId} ORDER BY rl.created_at, rl.id`.execute(db)).rows
    .map((row): Row => ({ ...row, quantity: quantityLabel(row.quantity) }));
  const taxLines = (await sql<Row>`SELECT jurisdiction_level, jurisdiction_name, rate::text AS rate, taxable_amount::text AS taxable_amount, tax_amount::text AS tax_amount
    FROM pos_refund_tax_lines WHERE organization_id=${p.orgId} AND refund_id=${refundId}
    ORDER BY CASE jurisdiction_level WHEN 'state' THEN 1 WHEN 'county' THEN 2 ELSE 3 END, jurisdiction_name, id`.execute(db)).rows;
  const payments = (await sql<Row>`SELECT pm.tender_type, pm.amount::text AS amount, pm.card_reference, sc.code AS store_credit_code
    FROM pos_payments pm LEFT JOIN store_credits sc ON sc.id=pm.store_credit_id
    WHERE pm.organization_id=${p.orgId} AND pm.refund_id=${refundId} ORDER BY pm.created_at, pm.id`.execute(db)).rows;
  const branding = await getBranding(db, located.location_id);
  const brandName = typeof branding.brand_name === 'string' ? branding.brand_name : 'ShopBear';
  const header = typeof branding.receipt_header === 'string' ? branding.receipt_header : null;
  const footer = typeof branding.receipt_footer === 'string' ? branding.receipt_footer : null;
  const subtotal = fromCents(cents(String(refund.total)) - cents(String(refund.tax_amount)));
  const rule = '-'.repeat(RECEIPT_WIDTH);
  const text: string[] = [receiptCentre(brandName)];
  if (header) text.push(receiptCentre(header));
  text.push(rule, receiptCentre(String(refund.location_name)));
  for (const key of ['address_line1', 'address_line2'] as const) if (typeof refund[key] === 'string' && refund[key]) text.push(receiptCentre(String(refund[key])));
  const cityLine = [refund.city, refund.region, refund.postal_code].filter(value => typeof value === 'string' && value).join(', ');
  if (cityLine) text.push(receiptCentre(cityLine));
  if (typeof refund.phone === 'string' && refund.phone) text.push(receiptCentre(refund.phone));
  text.push(rule, receiptRow(`Refund for Sale #${String(refund.sale_number)}`, String(refund.created_label)),
    `Register: ${String(refund.register_code)} ${String(refund.register_name)}`);
  if (typeof refund.cashier_name === 'string' && refund.cashier_name) text.push(`Cashier: ${refund.cashier_name}`);
  text.push(rule);
  for (const line of lines) {
    text.push(String(line.description).slice(0, RECEIPT_WIDTH));
    text.push(receiptRow(`  Qty ${String(line.quantity)}`, String(line.amount)));
  }
  text.push(rule, receiptRow('Subtotal', subtotal), receiptRow('Tax', String(refund.tax_amount)), receiptRow('Refund total', String(refund.total)));
  for (const payment of payments) {
    const label = payment.tender_type === 'store_credit' ? 'Store credit' : payment.tender_type === 'card' ? 'Card' : 'Cash';
    const detail = payment.card_reference ? ` (${String(payment.card_reference)})` : payment.store_credit_code ? ` ${String(payment.store_credit_code)}` : '';
    text.push(receiptRow(`Refund ${label.toLowerCase()}${detail}`, String(payment.amount)));
  }
  if (taxLines.length > 0) {
    text.push(rule);
    for (const item of taxLines) text.push(receiptRow(`  ${String(item.jurisdiction_name)} (${String(item.rate)})`, String(item.tax_amount)));
  }
  text.push(rule);
  if (footer) text.push(receiptCentre(footer));
  return {
    refund_id: located.id, sale_id: refund.sale_id, sale_number: refund.sale_number, created_at: refund.created_at,
    location: {
      name: refund.location_name, address_line1: refund.address_line1 ?? null, address_line2: refund.address_line2 ?? null,
      city: refund.city ?? null, region: refund.region ?? null, postal_code: refund.postal_code ?? null, phone: refund.phone ?? null,
    },
    register: { code: refund.register_code, name: refund.register_name },
    cashier_name: refund.cashier_name ?? null, lines, tax_lines: taxLines,
    subtotal, tax_amount: refund.tax_amount, total: refund.total, payments,
    branding: { brand_name: brandName, receipt_header: header, receipt_footer: footer },
    text: text.join('\n'),
  };
}

export async function printRefundReceipt(db: Kysely<unknown>, p: Principal, refundId: string): Promise<Row> {
  const located = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM pos_refunds
    WHERE organization_id=${p.orgId} AND id=${refundId}`.execute(db)).rows[0];
  if (!located) throw new PlatformError('Refund not found', 404);
  await access(db, p, 'pos.write', located.location_id);
  const row = await loadPrinterRow(db, p.orgId, located.location_id);
  if (!printerTarget(row)) throw new PlatformError('Receipt printer is not configured', 409);
  const receipt = await refundReceipt(db, p, refundId);
  await sendToPrinter(db, p, 'pos.refund_receipt.print', 'pos_refund', refundId, located.location_id, row, receiptEscpos(String(receipt.text), row?.code_page ?? 'PC437'));
  return { printed: true, refund_id: refundId, sale_id: receipt.sale_id, number: receipt.sale_number };
}
