import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { PlatformError, uuid } from './platform.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;

export const taxLevels = ['state', 'county', 'city'] as const;
export type TaxLevel = (typeof taxLevels)[number];
export const productTypes = ['part_bulk', 'part_serialized', 'service', 'non_inventory'] as const;
export type ProductType = (typeof productTypes)[number];
// Physical parts are taxable by default. Labor/services and non-inventory items are not.
export const defaultTaxability: Record<ProductType, boolean> = {
  part_bulk: true, part_serialized: true, service: false, non_inventory: false,
};

// ---- Decimal helpers (BigInt, so no floating-point drift) ----

const pow10 = (places: number): bigint => 10n ** BigInt(places);

// Parse a non-negative decimal string into an integer scaled by 10^places.
function parseScaled(value: string, places: number): bigint {
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) throw new Error(`Invalid decimal value: ${value}`);
  const [whole, fraction = ''] = trimmed.split('.');
  if (fraction.length > places) throw new Error(`Too many decimal places: ${value}`);
  return BigInt(whole + fraction.padEnd(places, '0'));
}

// Round a non-negative rational number to the nearest integer, half-up.
function roundHalfUp(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator / 2n) / denominator;
}

export function formatCents(cents: bigint): string {
  const sign = cents < 0n ? '-' : '';
  const abs = cents < 0n ? -cents : cents;
  return `${sign}${abs / 100n}.${String(abs % 100n).padStart(2, '0')}`;
}

export function parseCents(value: string): bigint {
  return parseScaled(value, 2);
}

// One jurisdiction share for one line amount, using the same rounding as computeTax (half-up to cents).
export function taxShareCents(amount: string, rate: string): bigint {
  return roundHalfUp(parseScaled(amount, 4) * parseScaled(rate, 6), pow10(8));
}

// Line subtotal: quantity (3 decimals) x unit price (4 decimals), rounded half-up to cents.
export function lineAmountCents(quantity: string, unitPrice: string): bigint {
  const product = parseScaled(quantity, 3) * parseScaled(unitPrice, 4);
  return roundHalfUp(product, pow10(3 + 4 - 2));
}

// ---- Tax engine ----

export type LocationJurisdiction = { state: string | null; county: string | null; city: string | null };
export type TaxRuleRecord = {
  level: TaxLevel; name: string; rate: string;
  effective_from: string; effective_to: string | null; is_active?: boolean;
};
export type TaxLineInput = { key: string; amount: string; taxable: boolean };
export type TaxEngineInput = {
  jurisdiction: LocationJurisdiction;
  rules: TaxRuleRecord[];
  date: string; // YYYY-MM-DD, inclusive on both effective dates
  taxExempt: boolean;
  lines: TaxLineInput[];
};
export type TaxEngineResult = {
  lines: { key: string; tax: string }[];
  jurisdictions: { level: TaxLevel; name: string; rate: string; taxable_amount: string; tax: string }[];
  total: string;
};

function addressPart(level: TaxLevel, jurisdiction: LocationJurisdiction): string | null {
  if (level === 'state') return jurisdiction.state;
  if (level === 'county') return jurisdiction.county;
  return jurisdiction.city;
}

// A rule applies when it is active, its effective dates cover the tax date,
// and its name matches the location's address part for its level (state = region, county, city).
export function applicableRates(jurisdiction: LocationJurisdiction, rules: TaxRuleRecord[], date: string): { level: TaxLevel; name: string; rate: string }[] {
  const matched: TaxRuleRecord[] = [];
  for (const rule of rules) {
    if (rule.is_active === false) continue;
    if (rule.effective_from > date) continue;
    if (rule.effective_to !== null && date > rule.effective_to) continue;
    const part = addressPart(rule.level, jurisdiction);
    if (part === null || part.trim().toLowerCase() !== rule.name.trim().toLowerCase()) continue;
    matched.push(rule);
  }
  return matched
    .sort((a, b) => taxLevels.indexOf(a.level) - taxLevels.indexOf(b.level) || a.name.localeCompare(b.name))
    .map(rule => ({ level: rule.level, name: rule.name.trim(), rate: rule.rate }));
}

// Rounding rule: for each taxable line and each applicable jurisdiction, tax is
// (line amount x rate), rounded half-up to 2 decimals. A line's tax is the sum of
// its jurisdiction amounts. The invoice tax total is the sum of line taxes.
// This keeps the per-jurisdiction breakdown equal to the invoice tax total.
export function computeTax(input: TaxEngineInput): TaxEngineResult {
  const rates = input.taxExempt ? [] : applicableRates(input.jurisdiction, input.rules, input.date);
  const jurisdictions = rates.map(rate => ({ ...rate, taxableCents: 0n, taxCents: 0n }));
  const lines: { key: string; tax: string }[] = [];
  let totalCents = 0n;

  for (const line of input.lines) {
    const amountScaled = parseScaled(line.amount, 4); // scale 10^4
    let lineTaxCents = 0n;
    if (line.taxable && !input.taxExempt) {
      for (const jurisdiction of jurisdictions) {
        // amount (10^4) x rate (10^6) = 10^10; cents are 10^2, so divide by 10^8 half-up.
        const share = roundHalfUp(amountScaled * parseScaled(jurisdiction.rate, 6), pow10(8));
        jurisdiction.taxableCents += roundHalfUp(amountScaled, pow10(2));
        jurisdiction.taxCents += share;
        lineTaxCents += share;
      }
    }
    lines.push({ key: line.key, tax: formatCents(lineTaxCents) });
    totalCents += lineTaxCents;
  }

  return {
    lines,
    jurisdictions: jurisdictions
      .filter(jurisdiction => jurisdiction.taxableCents > 0n)
      .map(jurisdiction => ({
        level: jurisdiction.level, name: jurisdiction.name, rate: jurisdiction.rate,
        taxable_amount: formatCents(jurisdiction.taxableCents), tax: formatCents(jurisdiction.taxCents),
      })),
    total: formatCents(totalCents),
  };
}

// ---- Settings: rules, taxability, and customer exemption ----

const short = z.string().trim().min(1).max(200);
const text = z.string().trim().max(2000);
const optionalText = text.nullable().optional();
const rate = z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => /^(0(\.\d{1,6})?|1(\.0{1,6})?)$/.test(value), 'Use a tax rate from 0 to 1 with at most 6 decimals');
const dateString = z.iso.date();

export const taxRuleInput = z.object({
  level: z.enum(taxLevels), name: short, rate, effective_from: dateString,
  effective_to: dateString.nullable().optional(), is_active: z.boolean().optional(),
}).strict().refine(rule => !rule.effective_to || rule.effective_to >= rule.effective_from, 'effective_to must not be before effective_from');
export const setTaxRulesInput = z.object({ location_id: uuid, rules: z.array(taxRuleInput).max(50) }).strict();
export type SetTaxRulesInput = z.infer<typeof setTaxRulesInput>;
const taxabilityItemInput = z.object({ product_type: z.enum(productTypes), taxable: z.boolean() }).strict();
export const setTaxabilityInput = z.object({ location_id: uuid, items: z.array(taxabilityItemInput).min(1).max(4) }).strict();
export type SetTaxabilityInput = z.infer<typeof setTaxabilityInput>;
export const customerTaxExemptInput = z.object({ tax_exempt: z.boolean(), resale_cert_no: optionalText }).strict();
export type CustomerTaxExemptInput = z.infer<typeof customerTaxExemptInput>;

export type LocationRecord = { id: string; name: string; city: string | null; region: string | null; county: string | null };

async function access(db: DB, p: Principal | null, permission: string, location: string | null): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  if (!location) throw new PlatformError('Choose an active location', 403);
  await requirePermission(db, p, permission, location);
  return p;
}
async function loadLocation(db: DB, p: Principal, location: string, lock = false): Promise<LocationRecord> {
  const row = (await sql<LocationRecord>`SELECT id, name, city, region, county FROM locations
    WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Location not found', 404);
  return row;
}

export async function getTaxRules(db: DB, p: Principal | null, location: string): Promise<Row[]> {
  const actor = await access(db, p, 'tax.manage', location);
  await loadLocation(db, actor, location);
  return (await sql<Row>`SELECT id, organization_id, location_id, jurisdiction_level AS level, jurisdiction_name AS name, rate::text AS rate,
    to_char(effective_from, 'YYYY-MM-DD') AS effective_from, to_char(effective_to, 'YYYY-MM-DD') AS effective_to, is_active, created_at, updated_at
    FROM tax_rules WHERE organization_id=${actor.orgId} AND location_id=${location}
    ORDER BY CASE jurisdiction_level WHEN 'state' THEN 1 WHEN 'county' THEN 2 ELSE 3 END, jurisdiction_name`.execute(db)).rows;
}
export async function setTaxRules(db: Kysely<unknown>, p: Principal, input: SetTaxRulesInput): Promise<Row[]> {
  return db.transaction().execute(async trx => {
    await access(trx, p, 'tax.manage', input.location_id);
    await loadLocation(trx, p, input.location_id, true);
    await sql`DELETE FROM tax_rules WHERE organization_id=${p.orgId} AND location_id=${input.location_id}`.execute(trx);
    for (const rule of input.rules) {
      await sql`INSERT INTO tax_rules(organization_id, location_id, jurisdiction_level, jurisdiction_name, rate, effective_from, effective_to, is_active)
        VALUES (${p.orgId}, ${input.location_id}, ${rule.level}, ${rule.name}, ${rule.rate}::numeric, ${rule.effective_from}::date,
        ${rule.effective_to ?? null}::date, ${rule.is_active ?? true})`.execute(trx);
    }
    await auditAuth(trx, p, 'tax.rules.set', 'tax_rule', input.location_id, input.location_id, { rules: input.rules });
    return getTaxRules(trx, p, input.location_id);
  });
}

export async function getTaxability(db: DB, p: Principal | null, location: string): Promise<{ product_type: ProductType; taxable: boolean }[]> {
  const actor = await access(db, p, 'tax.manage', location);
  await loadLocation(db, actor, location);
  const rows = (await sql<{ product_type: ProductType; taxable: boolean }>`SELECT product_type, taxable FROM tax_item_taxability
    WHERE organization_id=${actor.orgId} AND location_id=${location}`.execute(db)).rows;
  const stored = new Map(rows.map(row => [row.product_type, row.taxable]));
  return productTypes.map(product_type => ({ product_type, taxable: stored.get(product_type) ?? defaultTaxability[product_type] }));
}
export async function setTaxability(db: Kysely<unknown>, p: Principal, input: SetTaxabilityInput): Promise<{ product_type: ProductType; taxable: boolean }[]> {
  return db.transaction().execute(async trx => {
    await access(trx, p, 'tax.manage', input.location_id);
    await loadLocation(trx, p, input.location_id, true);
    for (const item of input.items) {
      await sql`INSERT INTO tax_item_taxability(organization_id, location_id, product_type, taxable)
        VALUES (${p.orgId}, ${input.location_id}, ${item.product_type}, ${item.taxable})
        ON CONFLICT (location_id, product_type) DO UPDATE SET taxable=EXCLUDED.taxable, updated_at=now()`.execute(trx);
    }
    await auditAuth(trx, p, 'tax.taxability.set', 'tax_item_taxability', input.location_id, input.location_id, { items: input.items });
    return getTaxability(trx, p, input.location_id);
  });
}

export async function setCustomerTaxExempt(db: Kysely<unknown>, p: Principal, customerId: string, input: CustomerTaxExemptInput): Promise<Row> {
  return db.transaction().execute(async trx => {
    const current = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM customers
      WHERE organization_id=${p.orgId} AND id=${customerId} AND archived_at IS NULL FOR UPDATE`.execute(trx)).rows[0];
    if (!current) throw new PlatformError('Customer not found', 404);
    await access(trx, p, 'tax.manage', current.location_id);
    const changes = [sql`tax_exempt=${input.tax_exempt}`];
    if (input.resale_cert_no !== undefined) changes.push(sql`resale_cert_no=${input.resale_cert_no}`);
    const after = (await sql<Row>`UPDATE customers SET ${sql.join([...changes, sql`updated_at=now()`])}
      WHERE organization_id=${p.orgId} AND id=${customerId} RETURNING *`.execute(trx)).rows[0];
    if (!after) throw new Error('Customer update failed');
    await auditAuth(trx, p, 'customer.tax_exempt.set', 'customer', customerId, current.location_id, after);
    return after;
  });
}
