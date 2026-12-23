import { createHash, randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { can, requirePermission, type Principal } from './auth.js';
import { PlatformError, uuid } from './platform.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;
type Entity = { id: string; location_id: string; customer_id?: string };
const text = z.string().trim().max(2000).nullable();
const date = z.iso.date().nullable();
export const customerFields = {
  location_id: uuid, type: z.enum(['individual', 'business']), display_name: z.string().trim().min(1).max(200),
  first_name: text, last_name: text, email: text, phone: text, alt_phone: text,
  address_line1: text, address_line2: text, city: text, region: text, postal_code: text, country: text,
  notes: text, tax_exempt: z.boolean(), resale_cert_no: text, resale_cert_expires_at: date,
  credit_limit: z.number().finite().min(0).max(999999999999.99).multipleOf(0.01).nullable(),
  payment_terms_days: z.number().int().min(0).max(2147483647).nullable(),
};
export const createCustomerInput = z.object(customerFields).partial().extend({ location_id: uuid, type: customerFields.type, display_name: customerFields.display_name }).strict();
export const updateCustomerInput = z.object(customerFields).partial().strict();
export const assetFields = { asset_type: z.string().trim().min(1).max(200), make: text, model: text,
  serial_number: z.string().trim().min(1).max(2000).nullable(), vin: text, purchase_date: date, notes: text };
export const createAssetInput = z.object(assetFields).partial().extend({ asset_type: assetFields.asset_type }).strict();
export const updateAssetInput = z.object(assetFields).partial().strict();
export const attachmentInput = z.object({ filename: z.string().trim().min(1).max(255), mime_type: z.enum(['image/png','image/jpeg','image/webp']),
  data_base64: z.string().min(1).max(2796204).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/), caption: text.optional() }).strict();
type CustomerInput = z.infer<typeof updateCustomerInput>;
type AssetInput = z.infer<typeof updateAssetInput>;
type AttachmentInput = z.infer<typeof attachmentInput>;

export async function readAccess(db: DB, p: Principal | null): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  if (!p.locationId) throw new PlatformError('Choose an active location', 403);
  return requirePermission(db, p, 'customers.read', p.locationId);
}
async function validLocation(db: DB, p: Principal, location: string): Promise<void> {
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE id=${location} AND organization_id=${p.orgId} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0];
  if (!found?.ok) throw new PlatformError('Location not found', 404);
}
async function audit(db: DB, p: Principal, location: string, action: string, entity: string, id: string, before: unknown, after: unknown): Promise<void> {
  await sql`INSERT INTO audit_logs(organization_id,location_id,actor_user_id,actor_type,action,entity_type,entity_id,before,after)
    VALUES (${p.orgId},${location},${p.kind === 'session' ? p.userId : null},${p.kind === 'session' ? 'user' : 'api_key'},${action},${entity},${id},${JSON.stringify(before ?? null)}::jsonb,${JSON.stringify(after ?? null)}::jsonb)`.execute(db);
}
async function customer(db: DB, p: Principal, id: string, lock = false): Promise<Entity> {
  const row = (await sql<Entity>`SELECT id,location_id FROM customers WHERE organization_id=${p.orgId} AND id=${id} AND archived_at IS NULL ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Customer not found', 404);
  return row;
}
async function asset(db: DB, p: Principal, id: string, lock = false): Promise<Entity> {
  const row = (await sql<Entity>`SELECT a.id,a.location_id,a.customer_id FROM customer_assets a JOIN customers c ON c.id=a.customer_id AND c.organization_id=a.organization_id
    WHERE a.organization_id=${p.orgId} AND a.id=${id} AND a.archived_at IS NULL AND c.archived_at IS NULL`.execute(db)).rows[0];
  if (!row || !row.customer_id) throw new PlatformError('Asset not found', 404);
  if (!lock) return row;
  // Lock the customer before its assets, as customer location changes do.
  await customer(db,p,row.customer_id,true);
  const locked = (await sql<Entity>`SELECT id,location_id,customer_id FROM customer_assets
    WHERE organization_id=${p.orgId} AND id=${id} AND customer_id=${row.customer_id} AND archived_at IS NULL FOR UPDATE`.execute(db)).rows[0];
  if (!locked) throw new PlatformError('Asset not found', 404);
  return locked;
}
async function entity(db: DB, p: Principal, kind: 'customer'|'asset', id: string, lock = false): Promise<Entity> {
  return kind === 'customer' ? customer(db,p,id,lock) : asset(db,p,id,lock);
}
async function customerCapabilities(db: DB, p: Principal, row: Row): Promise<Row> {
  if (typeof row.location_id !== 'string') throw new Error('Customer location missing');
  const [can_write, can_read_attachments, can_write_attachments] = await Promise.all([
    can(db,p,'customers.write',row.location_id), can(db,p,'attachments.read',row.location_id), can(db,p,'attachments.write',row.location_id),
  ]);
  return { ...row, can_write, can_read_attachments, can_write_attachments };
}

export async function listCustomerLocations(db: DB, p: Principal): Promise<{id:string;name:string}[]> {
  return (await sql<{id:string;name:string}>`SELECT l.id,l.name FROM locations l
    WHERE l.organization_id=${p.orgId} AND (${p.kind !== 'api_key'} OR l.id=${p.locationId}::uuid)
      AND EXISTS (SELECT 1 FROM customers c WHERE c.organization_id=l.organization_id AND c.location_id=l.id AND c.archived_at IS NULL)
    ORDER BY l.name,l.id`.execute(db)).rows;
}
export async function listCustomers(db: DB, p: Principal, search: string, location: string | undefined): Promise<Row[]> {
  const pattern = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
  return (await sql<Row>`SELECT *, to_char(resale_cert_expires_at, 'YYYY-MM-DD') AS resale_cert_expires_at FROM customers WHERE organization_id=${p.orgId} AND archived_at IS NULL
    AND (${p.kind !== 'api_key'} OR location_id=${p.locationId}::uuid)
    AND (${location ?? null}::uuid IS NULL OR location_id=${location ?? null}::uuid)
    AND (display_name ILIKE ${pattern} OR email ILIKE ${pattern} OR phone ILIKE ${pattern} OR alt_phone ILIKE ${pattern}) ORDER BY display_name,id`.execute(db)).rows;
}
export async function getCustomer(db: DB, p: Principal, id: string): Promise<Row> {
  const row=(await sql<Row>`SELECT *, to_char(resale_cert_expires_at, 'YYYY-MM-DD') AS resale_cert_expires_at FROM customers
    WHERE organization_id=${p.orgId} AND id=${id} AND archived_at IS NULL AND (${p.kind !== 'api_key'} OR location_id=${p.locationId}::uuid)`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Customer not found',404);
  return customerCapabilities(db,p,row);
}
export async function createCustomer(db: Kysely<unknown>, p: Principal, input: z.infer<typeof createCustomerInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    await requirePermission(trx,p,'customers.write',input.location_id); await validLocation(trx,p,input.location_id);
    const pairs=Object.entries(input);
    const row=(await sql<Row>`INSERT INTO customers(organization_id,${sql.join(pairs.map(([key])=>sql.ref(key)))}) VALUES (${p.orgId},${sql.join(pairs.map(([,value])=>sql`${value}`))}) RETURNING *, to_char(resale_cert_expires_at, 'YYYY-MM-DD') AS resale_cert_expires_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Customer creation failed');
    await audit(trx,p,input.location_id,'customer.create','customer',row.id,null,row); return row;
  });
}
export async function updateCustomer(db: Kysely<unknown>, p: Principal, id: string, input: CustomerInput, archive = false): Promise<Row> {
  return db.transaction().execute(async trx => {
    const current=await customer(trx,p,id,true); await requirePermission(trx,p,'customers.write',current.location_id);
    if (input.location_id && input.location_id !== current.location_id) {
      await requirePermission(trx,p,'customers.write',input.location_id); await validLocation(trx,p,input.location_id);
    }
    const before=(await sql<Row>`SELECT *, to_char(resale_cert_expires_at, 'YYYY-MM-DD') AS resale_cert_expires_at FROM customers WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx)).rows[0];
    const changes=Object.entries(input).map(([key,value])=>sql`${sql.ref(key)}=${value}`);
    if (archive) changes.push(sql`archived_at=now()`);
    const after=(await sql<Row>`UPDATE customers SET ${sql.join([...changes,sql`updated_at=now()`])} WHERE organization_id=${p.orgId} AND id=${id} RETURNING *, to_char(resale_cert_expires_at, 'YYYY-MM-DD') AS resale_cert_expires_at`.execute(trx)).rows[0];
    if (!after) throw new Error('Customer update failed');
    if (input.location_id && input.location_id !== current.location_id) {
      await sql`UPDATE customer_assets SET location_id=${input.location_id},updated_at=now() WHERE organization_id=${p.orgId} AND customer_id=${id}`.execute(trx);
      await sql`UPDATE attachments SET location_id=${input.location_id} WHERE organization_id=${p.orgId} AND (customer_id=${id} OR asset_id IN (SELECT id FROM customer_assets WHERE organization_id=${p.orgId} AND customer_id=${id}))`.execute(trx);
      await sql`UPDATE media_assets SET location_id=${input.location_id} WHERE organization_id=${p.orgId} AND id IN (SELECT media_asset_id FROM attachments WHERE organization_id=${p.orgId} AND (customer_id=${id} OR asset_id IN (SELECT id FROM customer_assets WHERE organization_id=${p.orgId} AND customer_id=${id})) )`.execute(trx);
    }
    await audit(trx,p,current.location_id,archive?'customer.archive':'customer.update','customer',id,before,after); return after;
  });
}
export async function listAssets(db: DB, p: Principal, customerId: string): Promise<Row[]> {
  const c = await customer(db,p,customerId);
  if (p.kind === 'api_key' && p.locationId !== c.location_id) throw new PlatformError('Permission denied',403);
  return (await sql<Row>`SELECT a.*, to_char(a.purchase_date, 'YYYY-MM-DD') AS purchase_date FROM customer_assets a
    JOIN customers c ON c.organization_id=a.organization_id AND c.id=a.customer_id
    WHERE a.organization_id=${p.orgId} AND a.customer_id=${customerId} AND a.archived_at IS NULL AND c.archived_at IS NULL
      AND (${p.kind !== 'api_key'} OR c.location_id=${p.locationId}::uuid) ORDER BY a.created_at,a.id`.execute(db)).rows;
}
export async function getAsset(db: DB, p: Principal, id: string): Promise<Row> {
  const row=(await sql<Row>`SELECT a.*, to_char(a.purchase_date, 'YYYY-MM-DD') AS purchase_date FROM customer_assets a
    JOIN customers c ON c.organization_id=a.organization_id AND c.id=a.customer_id
    WHERE a.organization_id=${p.orgId} AND a.id=${id} AND a.archived_at IS NULL AND c.archived_at IS NULL
      AND (${p.kind !== 'api_key'} OR c.location_id=${p.locationId}::uuid)`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Asset not found',404); return row;
}
export async function createAsset(db: Kysely<unknown>, p: Principal, customerId: string, input: z.infer<typeof createAssetInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const c=await customer(trx,p,customerId,true); await requirePermission(trx,p,'customers.write',c.location_id);
    const pairs=Object.entries(input);
    const row=(await sql<Row>`INSERT INTO customer_assets(organization_id,location_id,customer_id,${sql.join(pairs.map(([key])=>sql.ref(key)))}) VALUES (${p.orgId},${c.location_id},${customerId},${sql.join(pairs.map(([,value])=>sql`${value}`))}) RETURNING *, to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Asset creation failed');
    await audit(trx,p,c.location_id,'asset.create','customer_asset',row.id,null,row); return row;
  });
}
export async function updateAsset(db: Kysely<unknown>, p: Principal, id: string, input: AssetInput, archive = false): Promise<Row> {
  return db.transaction().execute(async trx => {
    const current=await asset(trx,p,id,true); await requirePermission(trx,p,'customers.write',current.location_id);
    const before=await getAsset(trx,p,id); const changes=Object.entries(input).map(([key,value])=>sql`${sql.ref(key)}=${value}`);
    if (archive) changes.push(sql`archived_at=now()`);
    const after=(await sql<Row>`UPDATE customer_assets SET ${sql.join([...changes,sql`updated_at=now()`])} WHERE organization_id=${p.orgId} AND id=${id} RETURNING *, to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date`.execute(trx)).rows[0];
    if (!after) throw new Error('Asset update failed');
    await audit(trx,p,current.location_id,archive?'asset.archive':'asset.update','customer_asset',id,before,after); return after;
  });
}
export async function listAttachments(db: Kysely<unknown>, p: Principal, kind: 'customer'|'asset', id: string): Promise<Row[]> {
  return db.transaction().execute(async trx => {
    const e=await entity(trx,p,kind,id,true); await requirePermission(trx,p,'attachments.read',e.location_id);
    return (await sql<Row>`SELECT a.id,a.location_id,a.customer_id,a.asset_id,a.caption,a.uploaded_by,a.created_at,m.original_filename AS filename,m.mime_type,m.byte_size
      FROM attachments a JOIN media_assets m ON m.id=a.media_asset_id AND m.organization_id=a.organization_id
      WHERE a.organization_id=${p.orgId} AND ${kind === 'customer' ? sql`a.customer_id=${id}` : sql`a.asset_id=${id}`} AND a.deleted_at IS NULL ORDER BY a.created_at,a.id`.execute(trx)).rows;
  });
}
function validateImage(input: AttachmentInput): Buffer {
  const data=Buffer.from(input.data_base64,'base64');
  const png=data.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
  const jpg=data.length>=4 && data[0]===0xff && data[1]===0xd8 && data[2]===0xff;
  const webp=data.length>=12 && data.toString('ascii',0,4)==='RIFF' && data.toString('ascii',8,12)==='WEBP';
  if (!data.length || data.length>2097152 || data.toString('base64')!==input.data_base64 || !((input.mime_type==='image/png' && png)||(input.mime_type==='image/jpeg' && jpg)||(input.mime_type==='image/webp' && webp))) throw new PlatformError('Upload a PNG, JPEG, or WebP image up to 2 MiB');
  return data;
}
export async function createAttachment(db: Kysely<unknown>, p: Principal, kind: 'customer'|'asset', id: string, input: AttachmentInput): Promise<Row> {
  const data=validateImage(input);
  return db.transaction().execute(async trx => {
    const e=await entity(trx,p,kind,id,true); await requirePermission(trx,p,'attachments.write',e.location_id);
    const mediaId=randomUUID(); const hash=createHash('sha256').update(data).digest('hex');
    await sql`INSERT INTO media_assets(id,organization_id,location_id,kind,original_filename,storage_key,mime_type,byte_size,sha256,content,uploaded_by)
      VALUES (${mediaId},${p.orgId},${e.location_id},'crm_attachment',${input.filename},${mediaId},${input.mime_type},${data.length},${hash},${data},${p.kind === 'session' ? p.userId : null})`.execute(trx);
    const row=(await sql<Row>`INSERT INTO attachments(organization_id,location_id,customer_id,asset_id,media_asset_id,caption,uploaded_by)
      VALUES (${p.orgId},${e.location_id},${kind === 'customer' ? id : null},${kind === 'asset' ? id : null},${mediaId},${input.caption ?? null},${p.kind === 'session' ? p.userId : null})
      RETURNING id,location_id,customer_id,asset_id,caption,uploaded_by,created_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Attachment creation failed');
    const result={...row,filename:input.filename,mime_type:input.mime_type,byte_size:data.length};
    await audit(trx,p,e.location_id,'attachment.create','attachment',row.id,null,result); return result;
  });
}
type Attachment = {id:string;location_id:string;customer_id:string|null;asset_id:string|null;media_asset_id:string};
async function attachment(db: DB, p: Principal, id: string): Promise<Attachment> {
  const row=(await sql<Attachment>`SELECT a.id,a.location_id,a.customer_id,a.asset_id,a.media_asset_id FROM attachments a
    WHERE a.organization_id=${p.orgId} AND a.id=${id} AND a.deleted_at IS NULL`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Attachment not found',404);
  // Customer, then asset, then attachment: the same order as a location change.
  await entity(db,p,row.customer_id ? 'customer':'asset',row.customer_id ?? row.asset_id ?? '',true);
  // A concurrent move or deletion may have committed while we waited for the parent.
  const locked=(await sql<Attachment>`SELECT a.id,a.location_id,a.customer_id,a.asset_id,a.media_asset_id FROM attachments a
    WHERE a.organization_id=${p.orgId} AND a.id=${id} AND a.deleted_at IS NULL
      AND a.customer_id IS NOT DISTINCT FROM ${row.customer_id}::uuid AND a.asset_id IS NOT DISTINCT FROM ${row.asset_id}::uuid FOR UPDATE`.execute(db)).rows[0];
  if (!locked) throw new PlatformError('Attachment not found',404);
  return locked;
}
export async function attachmentContent(db: Kysely<unknown>, p: Principal, id: string): Promise<{content:Buffer;mime_type:string}> {
  return db.transaction().execute(async trx => {
    const a=await attachment(trx,p,id); await requirePermission(trx,p,'attachments.read',a.location_id);
    const content=(await sql<{content:Buffer;mime_type:string}>`SELECT content,mime_type FROM media_assets WHERE id=${a.media_asset_id} AND organization_id=${p.orgId}`.execute(trx)).rows[0];
    if (!content) throw new PlatformError('Attachment not found',404); return content;
  });
}
export async function deleteAttachment(db: Kysely<unknown>, p: Principal, id: string): Promise<{ok:boolean}> {
  return db.transaction().execute(async trx => {
    const a=await attachment(trx,p,id); await requirePermission(trx,p,'attachments.write',a.location_id);
    await sql`UPDATE attachments SET deleted_at=now() WHERE organization_id=${p.orgId} AND id=${id}`.execute(trx);
    await audit(trx,p,a.location_id,'attachment.delete','attachment',id,a,null); return {ok:true};
  });
}
