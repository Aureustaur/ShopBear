import { createHash, randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';

export const uuid = z.uuid();
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const shortText = z.string().max(2000);
export const brandingFields = {
  brand_name: shortText.nullable(), legal_name: shortText.nullable(), logo_asset_id: uuid.nullable(),
  favicon_asset_id: uuid.nullable(), receipt_logo_asset_id: uuid.nullable(),
  primary: color.nullable(), primary_foreground: color.nullable(), accent: color.nullable(),
  background: color.nullable(), surface: color.nullable(), text: color.nullable(), muted: color.nullable(),
  success: color.nullable(), warning: color.nullable(), danger: color.nullable(),
  receipt_header: shortText.nullable(), receipt_footer: shortText.nullable(), invoice_header: shortText.nullable(),
  invoice_footer: shortText.nullable(), email_footer: shortText.nullable(), support_email: shortText.nullable(),
  support_phone: shortText.nullable(), website: shortText.nullable(), tax_id: shortText.nullable(),
};
export const brandingInput = z.object({ location_id: uuid.nullable(), ...brandingFields }).partial().extend({ location_id: uuid.nullable() }).strict();
export type BrandingInput = z.infer<typeof brandingInput>;
const timezone = z.string().min(1).max(100).refine((value) => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
}, 'Invalid time zone');
export const locationFields = {
  name: z.string().trim().min(1).max(200), code: z.string().trim().min(1).max(40), timezone,
  address_line1: shortText.nullable(), address_line2: shortText.nullable(), city: shortText.nullable(),
  region: shortText.nullable(), county: shortText.nullable(), postal_code: shortText.nullable(), country: shortText.nullable(),
  phone: shortText.nullable(), email: shortText.nullable(), is_active: z.boolean(),
};
export const createLocationInput = z.object(locationFields).partial().extend({ name: locationFields.name, code: locationFields.code }).strict();
export const updateLocationInput = z.object(locationFields).partial().strict();
export type LocationInput = z.infer<typeof updateLocationInput>;
type DB = Kysely<unknown> | Transaction<unknown>;
export type AuditContext = { requestId?: string; ip?: string; actorUserId?: string; actorType?: 'user' | 'api_key' | 'system' };
type Row = Record<string, unknown>;

export class PlatformError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

async function organization(db: DB): Promise<string> {
  const result = await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(db);
  const id = result.rows[0]?.id;
  if (!id) throw new PlatformError('Organization not set up. Run the seed command.', 503);
  return id;
}

async function requireLocation(db: DB, orgId: string, id: string): Promise<Row> {
  const result = await sql<Row>`SELECT * FROM locations WHERE organization_id = ${orgId} AND id = ${id} AND archived_at IS NULL`.execute(db);
  if (!result.rows[0]) throw new PlatformError('Location not found', 404);
  return result.rows[0];
}

async function audit(db: DB, org: string, location: string | null, action: string, type: string, id: string, before: unknown, after: unknown, context: AuditContext): Promise<void> {
  await sql`INSERT INTO audit_logs (organization_id, location_id, actor_user_id, actor_type, action, entity_type, entity_id, before, after, request_id, ip)
    VALUES (${org}, ${location}, ${context.actorUserId ?? null}, ${context.actorType ?? 'system'}, ${action}, ${type}, ${id}, ${JSON.stringify(before)}::jsonb, ${JSON.stringify(after)}::jsonb, ${context.requestId ?? null}, ${context.ip ?? null})`.execute(db);
}

const columns: Record<keyof typeof brandingFields, string> = {
  brand_name: 'brand_name', legal_name: 'legal_name', logo_asset_id: 'logo_asset_id', favicon_asset_id: 'favicon_asset_id',
  receipt_logo_asset_id: 'receipt_logo_asset_id', primary: 'primary_color', primary_foreground: 'primary_foreground',
  accent: 'accent', background: 'background', surface: 'surface', text: 'text_color', muted: 'muted',
  success: 'success', warning: 'warning', danger: 'danger', receipt_header: 'receipt_header', receipt_footer: 'receipt_footer',
  invoice_header: 'invoice_header', invoice_footer: 'invoice_footer', email_footer: 'email_footer', support_email: 'support_email',
  support_phone: 'support_phone', website: 'website', tax_id: 'tax_id',
};

function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return (channels[0] ?? 0) * 0.2126 + (channels[1] ?? 0) * 0.7152 + (channels[2] ?? 0) * 0.0722;
  };
  const x = luminance(a); const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

export async function getBranding(db: DB, locationId: string | null): Promise<Row> {
  const org = await organization(db);
  if (locationId) await requireLocation(db, org, locationId);
  const result = await sql<Row>`SELECT * FROM branding_config WHERE organization_id = ${org} AND (location_id IS NULL OR location_id = ${locationId})`.execute(db);
  const base = result.rows.find((row) => row.location_id === null);
  if (!base) throw new PlatformError('Default branding is not set up', 503);
  const local = result.rows.find((row) => row.location_id === locationId && locationId !== null);
  const effective: Row = {};
  for (const [key, column] of Object.entries(columns)) effective[key] = local?.[column] ?? base[column] ?? null;
  effective.logo_url = typeof effective.logo_asset_id === 'string' ? `/api/v1/media/${effective.logo_asset_id}` : null;
  const warnings: string[] = [];
  for (const [foreground, background] of [['text', 'background'], ['text', 'surface'], ['primary_foreground', 'primary']]) {
    const a = effective[foreground ?? '']; const b = effective[background ?? ''];
    if (typeof a === 'string' && typeof b === 'string' && contrast(a, b) < 4.5) warnings.push(`Low contrast: ${foreground} on ${background}`);
  }
  effective.warnings = warnings;
  return effective;
}

export async function setBranding(db: Kysely<unknown>, input: BrandingInput, context: AuditContext): Promise<Row> {
  return db.transaction().execute(async (trx) => {
    const org = await organization(trx);
    if (input.location_id) await requireLocation(trx, org, input.location_id);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`branding:${input.location_id ?? org}`}, 0))`.execute(trx);
    const before = (await sql<Row>`SELECT * FROM branding_config WHERE organization_id = ${org} AND location_id IS NOT DISTINCT FROM ${input.location_id}::uuid FOR UPDATE`.execute(trx)).rows[0] ?? null;
    if (!before && input.location_id === null) throw new PlatformError('Default branding is not set up', 503);
    for (const key of ['logo_asset_id', 'favicon_asset_id', 'receipt_logo_asset_id'] as const) {
      const id = input[key];
      if (id) {
        const asset = await sql`SELECT id FROM media_assets WHERE organization_id = ${org} AND id = ${id} AND kind IN ('image', 'logo') AND (location_id IS NULL OR location_id = ${input.location_id}::uuid)`.execute(trx);
        if (!asset.rows.length) throw new PlatformError('Media asset not found', 400);
      }
    }
    const provided = Object.entries(input).filter(([key]) => key !== 'location_id');
    if (!before) await sql`INSERT INTO branding_config (organization_id, location_id) VALUES (${org}, ${input.location_id}) ON CONFLICT DO NOTHING`.execute(trx);
    if (provided.length) {
      const assignments = provided.map(([key, value]) => sql`${sql.ref(columns[key as keyof typeof brandingFields])} = ${value}`);
      await sql`UPDATE branding_config SET ${sql.join(assignments)}, updated_at = now() WHERE organization_id = ${org} AND location_id IS NOT DISTINCT FROM ${input.location_id}::uuid`.execute(trx);
    }
    const after = (await sql<Row>`SELECT * FROM branding_config WHERE organization_id = ${org} AND location_id IS NOT DISTINCT FROM ${input.location_id}::uuid`.execute(trx)).rows[0];
    if (!after || typeof after.id !== 'string') throw new Error('Branding update failed');
    if (input.location_id === null && ['brand_name', 'primary_color', 'primary_foreground', 'accent', 'background', 'surface', 'text_color', 'muted', 'success', 'warning', 'danger'].some((key) => after[key] == null)) {
      throw new PlatformError('Default branding name and colors cannot be null');
    }
    await audit(trx, org, input.location_id, 'branding.update', 'branding_config', after.id, before, after, context);
    return getBranding(trx, input.location_id);
  });
}

export async function listLocations(db: DB): Promise<Row[]> {
  const org = await organization(db);
  return (await sql<Row>`SELECT * FROM locations WHERE organization_id = ${org} AND archived_at IS NULL ORDER BY name, id`.execute(db)).rows;
}

export async function createLocation(db: Kysely<unknown>, input: z.infer<typeof createLocationInput>, context: AuditContext): Promise<Row> {
  return db.transaction().execute(async (trx) => {
    const org = await organization(trx); const id = randomUUID();
    const pairs = Object.entries(input);
    const keys = pairs.map(([key]) => sql.ref(key));
    const values = pairs.map(([, value]) => sql`${value}`);
    const row = (await sql<Row>`INSERT INTO locations (id, organization_id, ${sql.join(keys)}) VALUES (${id}, ${org}, ${sql.join(values)}) RETURNING *`.execute(trx)).rows[0];
    if (!row) throw new Error('Location creation failed');
    await audit(trx, org, id, 'location.create', 'location', id, null, row, context);
    return row;
  });
}

export async function updateLocation(db: Kysely<unknown>, id: string, input: LocationInput, context: AuditContext, archive = false): Promise<Row> {
  return db.transaction().execute(async (trx) => {
    const org = await organization(trx);
    const before = (await sql<Row>`SELECT * FROM locations WHERE organization_id = ${org} AND id = ${id} AND archived_at IS NULL FOR UPDATE`.execute(trx)).rows[0];
    if (!before) throw new PlatformError('Location not found', 404);
    const assignments = Object.entries(input).map(([key, value]) => sql`${sql.ref(key)} = ${value}`);
    if (archive) assignments.push(sql`archived_at = now()`, sql`is_active = false`);
    const after = (await sql<Row>`UPDATE locations SET ${sql.join([...assignments, sql`updated_at = now()`])} WHERE id = ${id} RETURNING *`.execute(trx)).rows[0];
    await audit(trx, org, id, archive ? 'location.archive' : 'location.update', 'location', id, before, after, context);
    return after ?? {};
  });
}

export async function allocateSequence(db: Kysely<unknown>, locationId: string, key: string, prefix = ''): Promise<{ prefix: string; number: string }> {
  if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || prefix.length > 50) throw new PlatformError('Invalid sequence');
  return db.transaction().execute(async (trx) => {
    const org = await organization(trx); await requireLocation(trx, org, locationId);
    const row = (await sql<{ prefix: string; number: string }>`INSERT INTO document_sequences (location_id, key, prefix, next_number)
      VALUES (${locationId}, ${key}, ${prefix}, 2) ON CONFLICT (location_id, key) DO UPDATE
      SET next_number = document_sequences.next_number + 1 RETURNING prefix, (next_number - 1)::text AS number`.execute(trx)).rows[0];
    if (!row) throw new Error('Sequence allocation failed');
    await audit(trx, org, locationId, 'sequence.allocate', 'document_sequence', locationId, null, { key, ...row }, {});
    return row;
  });
}

export async function saveMedia(db: Kysely<unknown>, data: Buffer, mime: string, filename: string, locationId: string | null, context: AuditContext): Promise<Row> {
  const png = data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpg = data.length >= 4 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  const webp = data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
  if (data.length === 0 || data.length > 2097152 || !((mime === 'image/png' && png) || (mime === 'image/jpeg' && jpg) || (mime === 'image/webp' && webp))) throw new PlatformError('Upload a PNG, JPEG, or WebP image up to 2 MiB');
  return db.transaction().execute(async (trx) => {
    const org = await organization(trx); if (locationId) await requireLocation(trx, org, locationId);
    const id = randomUUID(); const hash = createHash('sha256').update(data).digest('hex');
    const row = (await sql<Row>`INSERT INTO media_assets (id, organization_id, location_id, kind, original_filename, storage_key, mime_type, byte_size, sha256, content)
      VALUES (${id}, ${org}, ${locationId}, 'image', ${filename}, ${id}, ${mime}, ${data.length}, ${hash}, ${data})
      RETURNING id, organization_id, location_id, kind, original_filename, mime_type, byte_size, sha256, created_at`.execute(trx)).rows[0];
    await audit(trx, org, locationId, 'media.create', 'media_asset', id, null, row, context);
    return { ...row, url: `/api/v1/media/${id}` };
  });
}

export async function getMedia(db: DB, id: string): Promise<{ content: Buffer; mime_type: string } | undefined> {
  const org = await organization(db);
  return (await sql<{ content: Buffer; mime_type: string }>`SELECT content, mime_type FROM media_assets WHERE organization_id = ${org} AND id = ${id} AND kind IN ('image', 'logo') AND EXISTS (SELECT 1 FROM branding_config b WHERE b.organization_id = ${org} AND (b.logo_asset_id = ${id} OR b.favicon_asset_id = ${id}))`.execute(db)).rows[0];
}
