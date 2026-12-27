import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { PlatformError, uuid } from './platform.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;
const short = z.string().trim().min(1).max(200);
const decimal = (scale: number, signed = false) => z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => new RegExp(`^${signed ? '-?' : ''}\\d{1,10}(?:\\.\\d{1,${scale}})?$`).test(value), `Use a decimal with at most ${scale} places`);
export const quantity = decimal(3, true).refine(value => Number(value) !== 0, 'Quantity must not be zero');
const positiveQuantity = decimal(3).refine(value => Number(value) > 0, 'Quantity must be positive');
const money = decimal(4);
const optionalText = z.string().trim().max(2000).nullable().optional();
export const productCreate = z.object({sku:short,name:short,product_type:z.enum(['part_bulk','part_serialized','service','non_inventory']),description:optionalText,
  unit_of_measure:short.optional(),default_sale_price:decimal(2).optional(),default_cost:money.optional()}).strict();
export const productUpdate = productCreate.omit({product_type:true}).partial().strict();
export const barcodeInput = z.object({barcode:short}).strict();
export const binCreate = z.object({location_id:uuid,code:short,name:short}).strict();
export const binUpdate = z.object({code:short.optional(),name:short.optional()}).strict();
export const stockInput = z.object({location_id:uuid,product_id:uuid,bin_id:uuid.nullable().optional(),quantity,unit_cost:money.optional(),reason:optionalText}).strict();
export const unitInput = z.object({location_id:uuid,product_id:uuid,bin_id:uuid.nullable().optional(),serial_number:short,unit_cost:money,reason:optionalText}).strict();
export const unitStatusInput = z.object({status:z.enum(['in_stock','sold','defective','quarantine','in_transit','returned']),reason:optionalText}).strict();
export const reservationInput = z.object({location_id:uuid,product_id:uuid,bin_id:uuid.nullable().optional(),inventory_unit_id:uuid.nullable().optional(),quantity:positiveQuantity,reference_type:short,reference_id:short}).strict();
export type StockInput = z.infer<typeof stockInput>;
type ProductInput = z.infer<typeof productCreate>;
type UnitInput = z.infer<typeof unitInput>;
type ReservationInput = z.infer<typeof reservationInput>;

export async function inventoryAccess(db:DB,p:Principal|null,permission:string,location:string|null):Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required',401);
  if (!location) throw new PlatformError('Choose an active location',403);
  await requirePermission(db,p,permission,location);
  const found=(await sql<{ok:boolean}>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if(!found) throw new PlatformError('Location not found',404);
  return p;
}
// The catalog is shared by every location. Only a global session may change it.
async function catalogAccess(db:DB,p:Principal,location:string):Promise<void> {
  await inventoryAccess(db,p,'inventory.write',location);
  await requirePermission(db,p,'view_all_locations',null);
}
async function product(db:DB,p:Principal,id:string,lock=false):Promise<{id:string;product_type:string;default_cost:string}> {
  const row=(await sql<{id:string;product_type:string;default_cost:string}>`SELECT id,product_type,default_cost FROM products WHERE id=${id} AND organization_id=${p.orgId} AND archived_at IS NULL ${lock?sql`FOR SHARE`:sql``}`.execute(db)).rows[0];
  if(!row) throw new PlatformError('Product not found',404); return row;
}
async function bin(db:DB,p:Principal,location:string,id:string|null):Promise<void> {
  if(!id) return;
  const found=(await sql`SELECT id FROM bins WHERE id=${id} AND organization_id=${p.orgId} AND location_id=${location} AND archived_at IS NULL FOR SHARE`.execute(db)).rows[0];
  if(!found) throw new PlatformError('Bin not found',404);
}
// All changes to one product at a location take the same transaction lock, including the first receipt.
async function orderStockLock(trx:Transaction<unknown>,org:string,location:string,productId:string):Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`inventory:${org}:${location}:${productId}`},0))`.execute(trx);
}
async function stockLock(trx:Transaction<unknown>,p:Principal,location:string,productId:string):Promise<void> {
  await orderStockLock(trx,p.orgId,location,productId);
}
async function audit(db:DB,p:Principal,action:string,entity:string,id:string,location:string,after:unknown):Promise<void> {
  await auditAuth(db,p,action,entity,id,location,after);
}
export async function listProducts(db:DB,p:Principal,search:string):Promise<Row[]> {
  const term=`%${search.replace(/[\\%_]/g,'\\$&')}%`;
  return (await sql<Row>`SELECT * FROM products WHERE organization_id=${p.orgId} AND archived_at IS NULL AND (name ILIKE ${term} OR sku::text ILIKE ${term}) ORDER BY name,id`.execute(db)).rows;
}
export async function getProduct(db:DB,p:Principal,id:string):Promise<Row> {
  const row=(await sql<Row>`SELECT * FROM products WHERE organization_id=${p.orgId} AND id=${id} AND archived_at IS NULL`.execute(db)).rows[0];
  if(!row) throw new PlatformError('Product not found',404);
  const barcodes=(await sql`SELECT id,barcode FROM product_barcodes WHERE organization_id=${p.orgId} AND product_id=${id} ORDER BY barcode`.execute(db)).rows;
  return {...row,barcodes};
}
export async function createProduct(db:Kysely<unknown>,p:Principal,location:string,input:ProductInput):Promise<Row> {
  return db.transaction().execute(async trx=>{
    await catalogAccess(trx,p,location);
    const row=(await sql<Row>`INSERT INTO products(organization_id,sku,name,product_type,description,unit_of_measure,default_sale_price,default_cost)
      VALUES (${p.orgId},${input.sku},${input.name},${input.product_type},${input.description ?? null},${input.unit_of_measure ?? 'each'},${input.default_sale_price ?? '0'}::numeric,${input.default_cost ?? '0'}::numeric) RETURNING *`.execute(trx)).rows[0];
    if(!row || typeof row.id!=='string') throw new Error('Product creation failed'); await audit(trx,p,'inventory.product.create','product',row.id,location,row); return row;
  });
}
export async function updateProduct(db:Kysely<unknown>,p:Principal,location:string,id:string,input:z.infer<typeof productUpdate>,archive=false):Promise<Row> {
  return db.transaction().execute(async trx=>{
    await catalogAccess(trx,p,location);
    const locked=(await sql`SELECT id FROM products WHERE id=${id} AND organization_id=${p.orgId} AND archived_at IS NULL FOR UPDATE`.execute(trx)).rows[0];
    if(!locked) throw new PlatformError('Product not found',404);
    if(archive) {
      const used=(await sql<{used:boolean}>`SELECT EXISTS(SELECT 1 FROM stock_levels WHERE product_id=${id} AND quantity_on_hand>0) OR EXISTS(SELECT 1 FROM inventory_units WHERE product_id=${id}) OR EXISTS(SELECT 1 FROM stock_reservations WHERE product_id=${id} AND status='active') AS used`.execute(trx)).rows[0]?.used;
      if(used) throw new PlatformError('Product has stock, serialized units, or active reservations',409);
    }
    const changes=Object.entries(input).map(([key,value])=>sql`${sql.ref(key)}=${value}`);
    if(archive) changes.push(sql`archived_at=now()`);
    const row=(await sql<Row>`UPDATE products SET ${sql.join([...changes,sql`updated_at=now()`])} WHERE id=${id} AND organization_id=${p.orgId} RETURNING *`.execute(trx)).rows[0];
    if(!row) throw new Error('Product update failed'); await audit(trx,p,archive?'inventory.product.archive':'inventory.product.update','product',id,location,row); return row;
  });
}
export async function addBarcode(db:Kysely<unknown>,p:Principal,location:string,id:string,code:string):Promise<Row> {
  return db.transaction().execute(async trx=>{ await catalogAccess(trx,p,location); await product(trx,p,id,true); const row=(await sql<Row>`INSERT INTO product_barcodes(organization_id,product_id,barcode) VALUES (${p.orgId},${id},${code}) RETURNING *`.execute(trx)).rows[0];
    if(!row || typeof row.id!=='string') throw new Error('Barcode creation failed'); await audit(trx,p,'inventory.barcode.create','product_barcode',row.id,location,row); return row; });
}
export async function updateBarcode(db:Kysely<unknown>,p:Principal,location:string,id:string,code:string):Promise<Row> {
  return db.transaction().execute(async trx=>{
    await catalogAccess(trx,p,location);
    const current=(await sql<{product_id:string}>`SELECT product_id FROM product_barcodes WHERE id=${id} AND organization_id=${p.orgId}`.execute(trx)).rows[0];
    if(!current) throw new PlatformError('Barcode not found',404); await product(trx,p,current.product_id,true);
    const row=(await sql<Row>`UPDATE product_barcodes SET barcode=${code} WHERE id=${id} AND organization_id=${p.orgId} RETURNING *`.execute(trx)).rows[0];
    if(!row) throw new PlatformError('Barcode not found',404); await audit(trx,p,'inventory.barcode.update','product_barcode',id,location,row); return row;
  });
}
export async function deleteBarcode(db:Kysely<unknown>,p:Principal,location:string,id:string):Promise<{ok:boolean}> {
  return db.transaction().execute(async trx=>{await catalogAccess(trx,p,location); const row=(await sql<Row>`DELETE FROM product_barcodes WHERE id=${id} AND organization_id=${p.orgId} RETURNING *`.execute(trx)).rows[0];
    if(!row) throw new PlatformError('Barcode not found',404); await audit(trx,p,'inventory.barcode.delete','product_barcode',id,location,row); return {ok:true};});
}
export async function resolveBarcode(db:DB,p:Principal,barcode:string):Promise<Row> {
  const row=(await sql<Row>`SELECT p.* FROM product_barcodes b JOIN products p ON p.id=b.product_id AND p.organization_id=b.organization_id WHERE b.organization_id=${p.orgId} AND b.barcode=${barcode} AND p.archived_at IS NULL`.execute(db)).rows[0];
  if(!row) throw new PlatformError('Barcode not found',404); return row;
}
export async function listBins(db:DB,p:Principal,location:string):Promise<Row[]> { return (await sql<Row>`SELECT * FROM bins WHERE organization_id=${p.orgId} AND location_id=${location} AND archived_at IS NULL ORDER BY code`.execute(db)).rows; }
export async function createBin(db:Kysely<unknown>,p:Principal,input:z.infer<typeof binCreate>):Promise<Row> {
  return db.transaction().execute(async trx=>{await inventoryAccess(trx,p,'inventory.write',input.location_id); const row=(await sql<Row>`INSERT INTO bins(organization_id,location_id,code,name) VALUES (${p.orgId},${input.location_id},${input.code},${input.name}) RETURNING *`.execute(trx)).rows[0];
    if(!row || typeof row.id!=='string') throw new Error('Bin creation failed'); await audit(trx,p,'inventory.bin.create','bin',row.id,input.location_id,row); return row;});
}
export async function updateBin(db:Kysely<unknown>,p:Principal,id:string,input:z.infer<typeof binUpdate>,archive=false):Promise<Row> {
  return db.transaction().execute(async trx=>{
    const b=(await sql<{location_id:string}>`SELECT location_id FROM bins WHERE id=${id} AND organization_id=${p.orgId} AND archived_at IS NULL FOR UPDATE`.execute(trx)).rows[0];
    if(!b) throw new PlatformError('Bin not found',404); await inventoryAccess(trx,p,'inventory.write',b.location_id);
    if(archive) {const used=(await sql<{used:boolean}>`SELECT EXISTS(SELECT 1 FROM stock_levels WHERE bin_id=${id} AND quantity_on_hand>0) OR EXISTS(SELECT 1 FROM inventory_units WHERE bin_id=${id}) OR EXISTS(SELECT 1 FROM stock_reservations WHERE bin_id=${id} AND status='active') AS used`.execute(trx)).rows[0]?.used; if(used) throw new PlatformError('Bin has stock, serialized units, or active reservations',409);}
    const changes=Object.entries(input).map(([key,value])=>sql`${sql.ref(key)}=${value}`); if(archive) changes.push(sql`archived_at=now()`);
    if(!changes.length) throw new PlatformError('No changes provided');
    const row=(await sql<Row>`UPDATE bins SET ${sql.join(changes)} WHERE id=${id} RETURNING *`.execute(trx)).rows[0]; if(!row) throw new Error('Bin update failed');
    await audit(trx,p,archive?'inventory.bin.archive':'inventory.bin.update','bin',id,b.location_id,row); return row;
  });
}
export async function stockList(db:DB,p:Principal,location:string,productId:string|undefined):Promise<Row[]> {
  return (await sql<Row>`SELECT s.product_id,s.location_id,s.bin_id,s.quantity_on_hand::text,
    COALESCE((SELECT sum(r.quantity) FROM stock_reservations r WHERE r.location_id=s.location_id AND r.product_id=s.product_id AND r.bin_id IS NOT DISTINCT FROM s.bin_id AND r.status='active' AND r.inventory_unit_id IS NULL),0)::text AS reserved,
    (s.quantity_on_hand-COALESCE((SELECT sum(r.quantity) FROM stock_reservations r WHERE r.location_id=s.location_id AND r.product_id=s.product_id AND r.bin_id IS NOT DISTINCT FROM s.bin_id AND r.status='active' AND r.inventory_unit_id IS NULL),0))::text AS available
    FROM stock_levels s WHERE s.organization_id=${p.orgId} AND s.location_id=${location} AND (${productId ?? null}::uuid IS NULL OR s.product_id=${productId ?? null}::uuid)
    UNION ALL SELECT u.product_id,u.location_id,u.bin_id,count(*)::numeric::text,
      count(*) FILTER (WHERE u.status='reserved')::numeric::text,count(*) FILTER (WHERE u.status='in_stock')::numeric::text
      FROM inventory_units u WHERE u.organization_id=${p.orgId} AND u.location_id=${location} AND u.status IN ('in_stock','reserved') AND (${productId ?? null}::uuid IS NULL OR u.product_id=${productId ?? null}::uuid)
      GROUP BY u.product_id,u.location_id,u.bin_id`.execute(db)).rows;
}
export async function movements(db:DB,p:Principal,location:string,productId:string|undefined):Promise<Row[]> {
  return (await sql<Row>`SELECT * FROM inventory_movements WHERE organization_id=${p.orgId} AND location_id=${location} AND (${productId ?? null}::uuid IS NULL OR product_id=${productId ?? null}::uuid) ORDER BY created_at DESC,id DESC`.execute(db)).rows;
}
async function cost(trx:Transaction<unknown>,p:Principal,location:string,productId:string):Promise<string> {
  const row=(await sql<{average_cost:string}>`INSERT INTO inventory_costs(organization_id,location_id,product_id) VALUES (${p.orgId},${location},${productId}) ON CONFLICT(location_id,product_id) DO UPDATE SET product_id=EXCLUDED.product_id RETURNING average_cost`.execute(trx)).rows[0];
  if(!row) throw new Error('Cost unavailable'); return row.average_cost;
}
async function receiveCost(trx:Transaction<unknown>,p:Principal,location:string,productId:string,quantity:string,unitCost:string):Promise<string> {
  await cost(trx,p,location,productId);
  const row=(await sql<{average_cost:string}>`UPDATE inventory_costs SET average_cost=round((average_cost * (
    SELECT COALESCE((SELECT sum(quantity_on_hand) FROM stock_levels WHERE location_id=${location} AND product_id=${productId}),0)+
    (SELECT count(*) FROM inventory_units WHERE location_id=${location} AND product_id=${productId} AND status IN ('in_stock','reserved'))
  ) + ${quantity}::numeric * ${unitCost}::numeric) / ((SELECT COALESCE((SELECT sum(quantity_on_hand) FROM stock_levels WHERE location_id=${location} AND product_id=${productId}),0)+
    (SELECT count(*) FROM inventory_units WHERE location_id=${location} AND product_id=${productId} AND status IN ('in_stock','reserved'))) + ${quantity}::numeric),6)
    WHERE location_id=${location} AND product_id=${productId} RETURNING average_cost`.execute(trx)).rows[0];
  if(!row) throw new Error('Cost update failed'); return row.average_cost;
}
async function movement(trx:Transaction<unknown>,p:Principal,location:string,productId:string,binId:string|null,unitId:string|null,type:string,delta:string,unitCost:string,reason:string|null,referenceType:string|null=null,referenceId:string|null=null,sourceCost:string|null=null):Promise<Row> {
  const row=(await sql<Row>`INSERT INTO inventory_movements(organization_id,location_id,product_id,bin_id,inventory_unit_id,movement_type,quantity_delta,unit_cost,source_unit_cost,reason,reference_type,reference_id,created_by)
    VALUES (${p.orgId},${location},${productId},${binId},${unitId},${type},${delta}::numeric,${unitCost}::numeric,${sourceCost}::numeric,${reason},${referenceType},${referenceId},${p.kind==='session'?p.userId:null}) RETURNING *`.execute(trx)).rows[0];
  if(!row) throw new Error('Movement creation failed'); return row;
}
export async function adjustStock(db:Kysely<unknown>,p:Principal,input:StockInput,receipt:boolean):Promise<Row> {
  if(receipt && Number(input.quantity)<=0) throw new PlatformError('Receipt quantity must be positive');
  if(Number(input.quantity)<0 && input.unit_cost !== undefined) throw new PlatformError('Unit cost is not accepted when removing stock');
  return db.transaction().execute(async trx=>{
    await inventoryAccess(trx,p,'inventory.adjust',input.location_id); const prod=await product(trx,p,input.product_id,true);
    if(prod.product_type!=='part_bulk') throw new PlatformError('Bulk stock requires a bulk product');
    await bin(trx,p,input.location_id,input.bin_id ?? null); await stockLock(trx,p,input.location_id,input.product_id);
    const sourceCost=Number(input.quantity)>0 ? input.unit_cost ?? prod.default_cost : null;
    const average=sourceCost !== null ? await receiveCost(trx,p,input.location_id,input.product_id,input.quantity,sourceCost) : await cost(trx,p,input.location_id,input.product_id);
    await sql`INSERT INTO stock_levels(organization_id,location_id,product_id,bin_id) VALUES (${p.orgId},${input.location_id},${input.product_id},${input.bin_id ?? null}) ON CONFLICT(location_id,product_id,bin_id) DO NOTHING`.execute(trx);
    const row=(await sql<Row>`UPDATE stock_levels SET quantity_on_hand=quantity_on_hand+${input.quantity}::numeric,updated_at=now()
      WHERE location_id=${input.location_id} AND product_id=${input.product_id} AND bin_id IS NOT DISTINCT FROM ${input.bin_id ?? null}::uuid
      AND quantity_on_hand+${input.quantity}::numeric >= COALESCE((SELECT sum(quantity) FROM stock_reservations WHERE location_id=${input.location_id} AND product_id=${input.product_id} AND bin_id IS NOT DISTINCT FROM ${input.bin_id ?? null}::uuid AND inventory_unit_id IS NULL AND status='active'),0) RETURNING *`.execute(trx)).rows[0];
    if(!row) throw new PlatformError('Insufficient available stock',409);
    const m=await movement(trx,p,input.location_id,input.product_id,input.bin_id ?? null,null,receipt?'receipt':'adjustment',input.quantity,average,input.reason ?? null,null,null,sourceCost);
    await audit(trx,p,receipt?'inventory.receipt':'inventory.adjustment','inventory_movement',String(m.id),input.location_id,m); return {...row,movement:m};
  });
}
export async function receiveUnit(db:Kysely<unknown>,p:Principal,input:UnitInput):Promise<Row> {
  return db.transaction().execute(async trx=>{
    await inventoryAccess(trx,p,'inventory.adjust',input.location_id); const prod=await product(trx,p,input.product_id,true); if(prod.product_type!=='part_serialized') throw new PlatformError('Serial numbers require a serialized product');
    await bin(trx,p,input.location_id,input.bin_id ?? null); await stockLock(trx,p,input.location_id,input.product_id);
    const average=await receiveCost(trx,p,input.location_id,input.product_id,'1',input.unit_cost);
    const row=(await sql<Row>`INSERT INTO inventory_units(organization_id,location_id,product_id,bin_id,serial_number,status,unit_cost,received_by) VALUES (${p.orgId},${input.location_id},${input.product_id},${input.bin_id ?? null},${input.serial_number},'in_stock',${input.unit_cost}::numeric,${p.kind==='session'?p.userId:null}) RETURNING *`.execute(trx)).rows[0];
    if(!row || typeof row.id!=='string') throw new Error('Unit creation failed'); const m=await movement(trx,p,input.location_id,input.product_id,input.bin_id ?? null,row.id,'receipt','1',average,input.reason ?? null,null,null,input.unit_cost);
    await audit(trx,p,'inventory.unit.receive','inventory_unit',row.id,input.location_id,{unit:row,movement:m}); return row;
  });
}
export type PurchaseReceiptStockInput = {
  locationId: string; productId: string; binId: string | null; disposition: 'good' | 'damaged' | 'quarantine';
  quantity: string; unitCost: string; serialNumber: string | null; receiptId: string;
};
// Called inside the procurement receipt transaction after permission and PO checks.
export async function receivePurchaseStock(trx:Transaction<unknown>,p:Principal,input:PurchaseReceiptStockInput):Promise<{movement:Row|null;unit:Row|null;averageCost:string|null}> {
  const prod=await product(trx,p,input.productId,true);
  await bin(trx,p,input.locationId,input.binId); await stockLock(trx,p,input.locationId,input.productId);
  const receivedBy=p.kind==='session'?p.userId:null;
  if(prod.product_type==='part_bulk') {
    if(input.serialNumber) throw new PlatformError('Serial numbers require a serialized product');
    if(input.disposition!=='good') return {movement:null,unit:null,averageCost:null};
    const average=await receiveCost(trx,p,input.locationId,input.productId,input.quantity,input.unitCost);
    await sql`INSERT INTO stock_levels(organization_id,location_id,product_id,bin_id) VALUES (${p.orgId},${input.locationId},${input.productId},${input.binId}) ON CONFLICT(location_id,product_id,bin_id) DO NOTHING`.execute(trx);
    const level=(await sql<Row>`UPDATE stock_levels SET quantity_on_hand=quantity_on_hand+${input.quantity}::numeric,updated_at=now()
      WHERE location_id=${input.locationId} AND product_id=${input.productId} AND bin_id IS NOT DISTINCT FROM ${input.binId}::uuid RETURNING id`.execute(trx)).rows[0];
    if(!level) throw new Error('Stock receipt update failed');
    const m=await movement(trx,p,input.locationId,input.productId,input.binId,null,'receipt',input.quantity,average,null,'goods_receipt',input.receiptId,input.unitCost);
    return {movement:m,unit:null,averageCost:average};
  }
  if(prod.product_type==='part_serialized') {
    if(!input.serialNumber || Number(input.quantity)!==1) throw new PlatformError('Serialized receipts need one serial number per unit');
    const duplicate=(await sql`SELECT id FROM inventory_units WHERE organization_id=${p.orgId} AND product_id=${input.productId} AND serial_number=${input.serialNumber}`.execute(trx)).rows[0];
    if(duplicate) throw new PlatformError('Serial number already exists for this product',409);
    if(input.disposition!=='good') {
      const row=(await sql<Row>`INSERT INTO inventory_units(organization_id,location_id,product_id,bin_id,serial_number,status,unit_cost,received_by)
        VALUES (${p.orgId},${input.locationId},${input.productId},${input.binId},${input.serialNumber},${input.disposition==='damaged'?'defective':'quarantine'},${input.unitCost}::numeric,${receivedBy}) RETURNING *`.execute(trx)).rows[0];
      if(!row || typeof row.id!=='string') throw new Error('Unit creation failed');
      return {movement:null,unit:row,averageCost:null};
    }
    const average=await receiveCost(trx,p,input.locationId,input.productId,'1',input.unitCost);
    const row=(await sql<Row>`INSERT INTO inventory_units(organization_id,location_id,product_id,bin_id,serial_number,status,unit_cost,received_by)
      VALUES (${p.orgId},${input.locationId},${input.productId},${input.binId},${input.serialNumber},'in_stock',${input.unitCost}::numeric,${receivedBy}) RETURNING *`.execute(trx)).rows[0];
    if(!row || typeof row.id!=='string') throw new Error('Unit creation failed');
    const m=await movement(trx,p,input.locationId,input.productId,input.binId,row.id,'receipt','1',average,null,'goods_receipt',input.receiptId,input.unitCost);
    return {movement:m,unit:row,averageCost:average};
  }
  throw new PlatformError('Product does not track stock');
}
export type StockTransferMoveInput = {transferId:string;locationId:string;productId:string;quantity:string};
// Deducts bulk stock across bins in bin code order, or the oldest available serialized units.
// Returns the line unit cost recorded on the transfer dispatch.
export async function sendStockTransferStock(trx:Transaction<unknown>,p:Principal,input:StockTransferMoveInput):Promise<{unitCost:string}> {
  const prod=await product(trx,p,input.productId,true);
  if(prod.product_type!=='part_bulk' && prod.product_type!=='part_serialized') throw new PlatformError('Product does not track stock',409);
  await stockLock(trx,p,input.locationId,input.productId);
  if(prod.product_type==='part_serialized') {
    const qty=Number(input.quantity);
    if(!Number.isInteger(qty)) throw new PlatformError('Serialized transfers need a whole quantity',409);
    const units=(await sql<{id:string;bin_id:string|null;unit_cost:string}>`SELECT id, bin_id, unit_cost::text AS unit_cost FROM inventory_units
      WHERE organization_id=${p.orgId} AND location_id=${input.locationId} AND product_id=${input.productId} AND status='in_stock'
      ORDER BY received_at,id LIMIT ${qty}`.execute(trx)).rows;
    if(units.length!==qty) throw new PlatformError('Insufficient available stock',409);
    const avg=await cost(trx,p,input.locationId,input.productId);
    let totalCost=0;
    for(const unit of units) {
      const updated=await sql`UPDATE inventory_units SET status='in_transit'
        WHERE id=${unit.id} AND status='in_stock' RETURNING id`.execute(trx);
      if(!updated.rows.length) throw new PlatformError('Unit not available',409);
      await movement(trx,p,input.locationId,input.productId,unit.bin_id,unit.id,'transfer_out','-1',avg,null,'stock_transfer',input.transferId,null);
      totalCost+=Number(unit.unit_cost);
    }
    return {unitCost:(totalCost/qty).toFixed(6)};
  }
  const levels=(await sql<{id:string;bin_id:string|null;available:string}>`SELECT s.id,s.bin_id,
    (s.quantity_on_hand-COALESCE((SELECT sum(r.quantity) FROM stock_reservations r WHERE r.location_id=s.location_id AND r.product_id=s.product_id AND r.bin_id IS NOT DISTINCT FROM s.bin_id AND inventory_unit_id IS NULL AND status='active'),0))::text AS available
    FROM stock_levels s LEFT JOIN bins b ON b.id=s.bin_id AND b.location_id=s.location_id
    WHERE s.organization_id=${p.orgId} AND s.location_id=${input.locationId} AND s.product_id=${input.productId}
    ORDER BY b.code NULLS LAST,s.bin_id NULLS LAST`.execute(trx)).rows;
  const plan:{id:string;binId:string|null;take:string}[]=[];
  let remaining=Number(input.quantity);
  for(const level of levels) {
    if(remaining<=0) break;
    const available=Number(level.available);
    if(available<=0) continue;
    const take=Math.min(available,remaining);
    plan.push({id:level.id,binId:level.bin_id,take:String(Number(take.toFixed(3)))});
    remaining=Number((remaining-take).toFixed(3));
  }
  if(remaining>0) throw new PlatformError('Insufficient available stock',409);
  const avg=await cost(trx,p,input.locationId,input.productId);
  for(const item of plan) {
    const updated=await sql`UPDATE stock_levels SET quantity_on_hand=quantity_on_hand-${item.take}::numeric,updated_at=now()
      WHERE id=${item.id} AND quantity_on_hand>=${item.take}::numeric RETURNING id`.execute(trx);
    if(!updated.rows.length) throw new PlatformError('Insufficient available stock',409);
    await movement(trx,p,input.locationId,input.productId,item.binId,null,'transfer_out',`-${item.take}`,avg,null,'stock_transfer',input.transferId,null);
  }
  return {unitCost:avg};
}
export type StockTransferReceiveInput = {transferId:string;locationId:string;productId:string;quantity:string;unitCost:string;binId:string|null};
// Adds received bulk stock at the dispatched cost, or moves dispatched serialized units to the destination.
export async function receiveStockTransferStock(trx:Transaction<unknown>,p:Principal,input:StockTransferReceiveInput):Promise<Row> {
  const prod=await product(trx,p,input.productId,true);
  if(prod.product_type!=='part_bulk' && prod.product_type!=='part_serialized') throw new PlatformError('Product does not track stock',409);
  await bin(trx,p,input.locationId,input.binId); await stockLock(trx,p,input.locationId,input.productId);
  if(prod.product_type==='part_serialized') {
    const qty=Number(input.quantity);
    if(!Number.isInteger(qty) || qty<1) throw new PlatformError('Serialized transfers need a whole quantity',409);
    const units=(await sql<{id:string;unit_cost:string}>`SELECT u.id, u.unit_cost::text AS unit_cost
      FROM inventory_movements m JOIN inventory_units u ON u.organization_id=m.organization_id AND u.id=m.inventory_unit_id
      WHERE m.organization_id=${p.orgId} AND m.movement_type='transfer_out' AND m.reference_type='stock_transfer'
        AND m.reference_id=${input.transferId} AND m.product_id=${input.productId} AND m.inventory_unit_id IS NOT NULL
        AND u.status='in_transit' AND u.location_id=m.location_id
      ORDER BY m.sequence`.execute(trx)).rows;
    if(units.length!==qty) throw new PlatformError('Dispatched serialized units are not available',409);
    let lastUnit:Row|null=null; let lastMove:Row|null=null;
    for(const unit of units) {
      const average=await receiveCost(trx,p,input.locationId,input.productId,'1',unit.unit_cost);
      const updated=(await sql<Row>`UPDATE inventory_units SET location_id=${input.locationId}, bin_id=${input.binId}, status='in_stock'
        WHERE id=${unit.id} AND organization_id=${p.orgId} AND status='in_transit' RETURNING *`.execute(trx)).rows[0];
      if(!updated) throw new PlatformError('Dispatched serialized unit not found',409);
      lastUnit=updated;
      lastMove=await movement(trx,p,input.locationId,input.productId,input.binId,unit.id,'transfer_in','1',average,null,'stock_transfer',input.transferId,unit.unit_cost);
    }
    if(!lastUnit || !lastMove) throw new PlatformError('Transfer has no serialized units',409);
    return {unit:lastUnit,movement:lastMove};
  }
  const average=await receiveCost(trx,p,input.locationId,input.productId,input.quantity,input.unitCost);
  await sql`INSERT INTO stock_levels(organization_id,location_id,product_id,bin_id) VALUES (${p.orgId},${input.locationId},${input.productId},${input.binId}) ON CONFLICT(location_id,product_id,bin_id) DO NOTHING`.execute(trx);
  const level=(await sql<Row>`UPDATE stock_levels SET quantity_on_hand=quantity_on_hand+${input.quantity}::numeric,updated_at=now()
    WHERE location_id=${input.locationId} AND product_id=${input.productId} AND bin_id IS NOT DISTINCT FROM ${input.binId}::uuid RETURNING *`.execute(trx)).rows[0];
  if(!level) throw new Error('Transfer stock update failed');
  const move=await movement(trx,p,input.locationId,input.productId,input.binId,null,'transfer_in',input.quantity,average,null,'stock_transfer',input.transferId,input.unitCost);
  return {...level,movement:move};
}
export async function listUnits(db:DB,p:Principal,location:string,productId:string|undefined):Promise<Row[]> {
  return (await sql<Row>`SELECT * FROM inventory_units WHERE organization_id=${p.orgId} AND location_id=${location} AND (${productId ?? null}::uuid IS NULL OR product_id=${productId ?? null}::uuid) ORDER BY received_at,id`.execute(db)).rows;
}
type Unit = {id:string;location_id:string;product_id:string;bin_id:string|null;status:string;unit_cost:string};
async function locateUnit(db:DB,p:Principal,id:string):Promise<Unit> {
  const row=(await sql<Unit>`SELECT id,location_id,product_id,bin_id,status,unit_cost FROM inventory_units WHERE organization_id=${p.orgId} AND id=${id}`.execute(db)).rows[0];
  if(!row) throw new PlatformError('Unit not found',404); return row;
}
export async function setUnitStatus(db:Kysely<unknown>,p:Principal,id:string,input:z.infer<typeof unitStatusInput>):Promise<Row> {
  return db.transaction().execute(async trx=>{
    const initial=await locateUnit(trx,p,id); await inventoryAccess(trx,p,'inventory.adjust',initial.location_id);
    await product(trx,p,initial.product_id,true); await bin(trx,p,initial.location_id,initial.bin_id); await stockLock(trx,p,initial.location_id,initial.product_id);
    const unit=await locateUnit(trx,p,id); if(unit.status==='reserved') throw new PlatformError('Release the reservation first',409);
    const was=unit.status==='in_stock', becomes=input.status==='in_stock'; let m:Row|null=null;
    if(was!==becomes) {
      // Reverse the cost of the last removal, not the original purchase cost.
      const sourceCost=becomes ? (await sql<{unit_cost:string}>`SELECT unit_cost FROM inventory_movements
        WHERE organization_id=${p.orgId} AND inventory_unit_id=${id} AND quantity_delta<0 ORDER BY sequence DESC LIMIT 1`.execute(trx)).rows[0]?.unit_cost : null;
      if(becomes && sourceCost === undefined) throw new Error('Missing unit removal cost');
      const avg=sourceCost != null ? await receiveCost(trx,p,unit.location_id,unit.product_id,'1',sourceCost) : await cost(trx,p,unit.location_id,unit.product_id);
      m=await movement(trx,p,unit.location_id,unit.product_id,unit.bin_id,id,'unit_status',becomes?'1':'-1',avg,input.reason ?? null,null,null,sourceCost ?? null);
    }
    const row=(await sql<Row>`UPDATE inventory_units SET status=${input.status} WHERE id=${id} AND organization_id=${p.orgId} RETURNING *`.execute(trx)).rows[0];
    if(!row) throw new Error('Unit update failed'); await audit(trx,p,'inventory.unit.status','inventory_unit',id,unit.location_id,{unit:row,movement:m}); return row;
  });
}
export async function reserveStock(trx:Transaction<unknown>,p:Principal,input:ReservationInput):Promise<Row> {
  await inventoryAccess(trx,p,'inventory.adjust',input.location_id); const prod=await product(trx,p,input.product_id,true);
  await bin(trx,p,input.location_id,input.bin_id ?? null); await stockLock(trx,p,input.location_id,input.product_id);
  if(prod.product_type==='part_bulk') {
    if(input.inventory_unit_id) throw new PlatformError('Bulk reservations cannot specify a unit');
    const available=(await sql<{ok:boolean}>`SELECT COALESCE((SELECT quantity_on_hand FROM stock_levels WHERE location_id=${input.location_id} AND product_id=${input.product_id} AND bin_id IS NOT DISTINCT FROM ${input.bin_id ?? null}::uuid),0)
     - COALESCE((SELECT sum(quantity) FROM stock_reservations WHERE location_id=${input.location_id} AND product_id=${input.product_id} AND bin_id IS NOT DISTINCT FROM ${input.bin_id ?? null}::uuid AND inventory_unit_id IS NULL AND status='active'),0) >= ${input.quantity}::numeric AS ok`.execute(trx)).rows[0]?.ok;
    if(!available) throw new PlatformError('Insufficient available stock',409);
  } else if(prod.product_type==='part_serialized') {
    if(!input.inventory_unit_id || Number(input.quantity)!==1) throw new PlatformError('Select one serialized unit');
    const updated=await sql`UPDATE inventory_units SET status='reserved' WHERE id=${input.inventory_unit_id} AND organization_id=${p.orgId} AND location_id=${input.location_id} AND product_id=${input.product_id} AND bin_id IS NOT DISTINCT FROM ${input.bin_id ?? null}::uuid AND status='in_stock' RETURNING id`.execute(trx);
    if(!updated.rows.length) throw new PlatformError('Unit not available',409);
  } else throw new PlatformError('Product does not track stock');
  const row=(await sql<Row>`INSERT INTO stock_reservations(organization_id,location_id,product_id,bin_id,inventory_unit_id,quantity,reference_type,reference_id,created_by)
    VALUES (${p.orgId},${input.location_id},${input.product_id},${input.bin_id ?? null},${input.inventory_unit_id ?? null},${input.quantity}::numeric,${input.reference_type},${input.reference_id},${p.kind==='session'?p.userId:null}) RETURNING *`.execute(trx)).rows[0];
  if(!row || typeof row.id!=='string') throw new Error('Reservation creation failed'); await audit(trx,p,'inventory.reservation.create','stock_reservation',row.id,input.location_id,row); return row;
}
export async function createReservation(db:Kysely<unknown>,p:Principal,input:ReservationInput):Promise<Row> {
  return db.transaction().execute(trx=>reserveStock(trx,p,input));
}
type Reservation = {id:string;location_id:string;product_id:string;bin_id:string|null;inventory_unit_id:string|null;quantity:string;status:string;reference_type:string;reference_id:string};
// POS stock helpers. The caller owns the transaction and has checked POS access.
export type PosStockInput = {locationId:string;productId:string;binId:string|null;unitId:string|null;quantity:string;referenceType:string;referenceId:string};
// Removes stock for a walk-in sale and returns the average cost used for the sale line.
export async function posSaleStock(trx:Transaction<unknown>,p:Principal,input:PosStockInput):Promise<{unitCost:string;unitSourceCost:string|null}> {
  const prod=await product(trx,p,input.productId,true);
  await bin(trx,p,input.locationId,input.binId); await stockLock(trx,p,input.locationId,input.productId);
  if(prod.product_type==='part_bulk') {
    if(input.unitId) throw new PlatformError('Bulk sale lines cannot specify a unit');
    const updated=await sql`UPDATE stock_levels SET quantity_on_hand=quantity_on_hand-${input.quantity}::numeric,updated_at=now()
      WHERE location_id=${input.locationId} AND product_id=${input.productId} AND bin_id IS NOT DISTINCT FROM ${input.binId}::uuid
      AND quantity_on_hand-${input.quantity}::numeric >= COALESCE((SELECT sum(quantity) FROM stock_reservations WHERE location_id=${input.locationId} AND product_id=${input.productId} AND bin_id IS NOT DISTINCT FROM ${input.binId}::uuid AND inventory_unit_id IS NULL AND status='active'),0) RETURNING id`.execute(trx);
    if(!updated.rows.length) throw new PlatformError('Insufficient available stock',409);
    const avg=await cost(trx,p,input.locationId,input.productId);
    await movement(trx,p,input.locationId,input.productId,input.binId,null,'pos_sale',`-${input.quantity}`,avg,null,input.referenceType,input.referenceId,null);
    return {unitCost:avg,unitSourceCost:null};
  }
  if(prod.product_type==='part_serialized') {
    if(!input.unitId || Number(input.quantity)!==1) throw new PlatformError('Select one serialized unit');
    const unit=(await sql<{unit_cost:string}>`UPDATE inventory_units SET status='sold' WHERE id=${input.unitId} AND organization_id=${p.orgId} AND location_id=${input.locationId} AND product_id=${input.productId} AND bin_id IS NOT DISTINCT FROM ${input.binId}::uuid AND status='in_stock' RETURNING unit_cost`.execute(trx)).rows[0];
    if(!unit) throw new PlatformError('Unit not available',409);
    const avg=await cost(trx,p,input.locationId,input.productId);
    // Removals never carry a source cost (inventory_movements check). The unit cost is kept on the sale line.
    await movement(trx,p,input.locationId,input.productId,input.binId,input.unitId,'pos_sale','-1',avg,null,input.referenceType,input.referenceId,null);
    return {unitCost:avg,unitSourceCost:unit.unit_cost};
  }
  throw new PlatformError('Product does not track stock');
}
export type OnlineOrderStockInput = {locationId:string;productId:string;quantity:string;referenceId:string};
// Removes stock for an online order line when the order ships. Bulk stock comes from bins with available stock, in bin code order.
export async function onlineOrderStock(trx:Transaction<unknown>,p:Principal,input:OnlineOrderStockInput):Promise<void> {
  const prod=await product(trx,p,input.productId,true);
  await stockLock(trx,p,input.locationId,input.productId);
  const qty=Number(input.quantity);
  if(prod.product_type==='part_bulk') {
    const levels=(await sql<{id:string;bin_id:string|null;available:string}>`SELECT s.id,s.bin_id,
      (s.quantity_on_hand-COALESCE((SELECT sum(r.quantity) FROM stock_reservations r WHERE r.location_id=s.location_id AND r.product_id=s.product_id AND r.bin_id IS NOT DISTINCT FROM s.bin_id AND inventory_unit_id IS NULL AND status='active'),0))::text AS available
      FROM stock_levels s LEFT JOIN bins b ON b.id=s.bin_id AND b.location_id=s.location_id
      WHERE s.organization_id=${p.orgId} AND s.location_id=${input.locationId} AND s.product_id=${input.productId}
      ORDER BY b.code NULLS LAST,s.bin_id NULLS LAST`.execute(trx)).rows;
    const plan:{id:string;binId:string|null;take:string}[]=[];
    let remaining=qty;
    for(const level of levels) {
      if(remaining<=0) break;
      const available=Number(level.available);
      if(available<=0) continue;
      const take=Math.min(available,remaining);
      plan.push({id:level.id,binId:level.bin_id,take:String(Number(take.toFixed(3)))});
      remaining=Number((remaining-take).toFixed(3));
    }
    if(remaining>0) throw new PlatformError('Insufficient available stock',409);
    const avg=await cost(trx,p,input.locationId,input.productId);
    for(const item of plan) {
      const updated=await sql`UPDATE stock_levels SET quantity_on_hand=quantity_on_hand-${item.take}::numeric,updated_at=now()
        WHERE id=${item.id} AND quantity_on_hand>=${item.take}::numeric RETURNING id`.execute(trx);
      if(!updated.rows.length) throw new PlatformError('Insufficient available stock',409);
      await movement(trx,p,input.locationId,input.productId,item.binId,null,'online_sale',`-${item.take}`,avg,null,'online_order',input.referenceId,null);
    }
    return;
  }
  if(prod.product_type==='part_serialized') {
    if(!Number.isInteger(qty)) throw new PlatformError('Serialized online order lines need a whole quantity',409);
    const units=(await sql<{id:string;bin_id:string|null}>`SELECT id,bin_id FROM inventory_units
      WHERE organization_id=${p.orgId} AND location_id=${input.locationId} AND product_id=${input.productId} AND status='in_stock'
      ORDER BY received_at,id LIMIT ${Math.trunc(qty)}`.execute(trx)).rows;
    if(units.length<qty) throw new PlatformError('Insufficient available stock',409);
    const avg=await cost(trx,p,input.locationId,input.productId);
    for(const unit of units) {
      const updated=await sql`UPDATE inventory_units SET status='sold' WHERE id=${unit.id} AND status='in_stock' RETURNING id`.execute(trx);
      if(!updated.rows.length) throw new PlatformError('Unit not available',409);
      await movement(trx,p,input.locationId,input.productId,unit.bin_id,unit.id,'online_sale','-1',avg,null,'online_order',input.referenceId,null);
    }
    return;
  }
  // Service and non-inventory products do not track stock.
}
export type OnlineOrderReserveLine = {productId:string;quantity:string};
type OnlineReservation = {id:string;product_id:string;bin_id:string|null;inventory_unit_id:string|null;quantity:string;status:string};
// Reserves stock for each online order line at intake. Bulk stock is reserved per bin in bin code order;
// serialized products reserve whole units oldest first. Service and non-inventory lines need no stock.
export async function reserveOnlineOrderStock(trx:Transaction<unknown>,org:string,location:string,orderId:string,lines:OnlineOrderReserveLine[]):Promise<void> {
  for(const line of lines) {
    const prod=(await sql<{product_type:string}>`SELECT product_type FROM products
      WHERE organization_id=${org} AND id=${line.productId} AND archived_at IS NULL`.execute(trx)).rows[0];
    if(!prod) throw new PlatformError('Product not found',404);
    if(prod.product_type!=='part_bulk' && prod.product_type!=='part_serialized') continue;
    await orderStockLock(trx,org,location,line.productId);
    const qty=Number(line.quantity);
    if(prod.product_type==='part_bulk') {
      const levels=(await sql<{bin_id:string|null;available:string}>`SELECT s.bin_id,
        (s.quantity_on_hand-COALESCE((SELECT sum(r.quantity) FROM stock_reservations r WHERE r.location_id=s.location_id AND r.product_id=s.product_id AND r.bin_id IS NOT DISTINCT FROM s.bin_id AND inventory_unit_id IS NULL AND status='active'),0))::text AS available
        FROM stock_levels s LEFT JOIN bins b ON b.id=s.bin_id AND b.location_id=s.location_id
        WHERE s.organization_id=${org} AND s.location_id=${location} AND s.product_id=${line.productId}
        ORDER BY b.code NULLS LAST,s.bin_id NULLS LAST`.execute(trx)).rows;
      const plan:{binId:string|null;take:string}[]=[];
      let remaining=qty;
      for(const level of levels) {
        if(remaining<=0) break;
        const available=Number(level.available);
        if(available<=0) continue;
        const take=Math.min(available,remaining);
        plan.push({binId:level.bin_id,take:String(Number(take.toFixed(3)))});
        remaining=Number((remaining-take).toFixed(3));
      }
      if(remaining>0) throw new PlatformError('Insufficient available stock',409);
      for(const item of plan) {
        const row=(await sql<Row>`INSERT INTO stock_reservations(organization_id,location_id,product_id,bin_id,inventory_unit_id,quantity,reference_type,reference_id,created_by)
          VALUES (${org},${location},${line.productId},${item.binId},NULL,${item.take}::numeric,'online_order',${orderId},NULL) RETURNING *`.execute(trx)).rows[0];
        if(!row || typeof row.id!=='string') throw new Error('Reservation creation failed');
        await auditAuth(trx,null,'inventory.reservation.create','stock_reservation',row.id,location,row);
      }
      continue;
    }
    if(!Number.isInteger(qty)) throw new PlatformError('Serialized online order lines need a whole quantity',409);
    const units=(await sql<{id:string;bin_id:string|null}>`SELECT id,bin_id FROM inventory_units
      WHERE organization_id=${org} AND location_id=${location} AND product_id=${line.productId} AND status='in_stock'
      ORDER BY received_at,id LIMIT ${Math.trunc(qty)}`.execute(trx)).rows;
    if(units.length<qty) throw new PlatformError('Insufficient available stock',409);
    for(const unit of units) {
      const updated=await sql`UPDATE inventory_units SET status='reserved' WHERE id=${unit.id} AND status='in_stock' RETURNING id`.execute(trx);
      if(!updated.rows.length) throw new PlatformError('Unit not available',409);
      const row=(await sql<Row>`INSERT INTO stock_reservations(organization_id,location_id,product_id,bin_id,inventory_unit_id,quantity,reference_type,reference_id,created_by)
        VALUES (${org},${location},${line.productId},${unit.bin_id},${unit.id},1,'online_order',${orderId},NULL) RETURNING *`.execute(trx)).rows[0];
      if(!row || typeof row.id!=='string') throw new Error('Reservation creation failed');
      await auditAuth(trx,null,'inventory.reservation.create','stock_reservation',row.id,location,row);
    }
  }
}
// Ships an online order line. Active reservations for the order are consumed first. Orders without
// reservations (created before intake reservations) fall back to available stock.
export async function shipOnlineOrderStock(trx:Transaction<unknown>,p:Principal,input:OnlineOrderStockInput):Promise<void> {
  const prod=await product(trx,p,input.productId,true);
  await stockLock(trx,p,input.locationId,input.productId);
  if(prod.product_type!=='part_bulk' && prod.product_type!=='part_serialized') return;
  const reserved=(await sql<OnlineReservation>`SELECT id,product_id,bin_id,inventory_unit_id,quantity::text AS quantity,status
    FROM stock_reservations WHERE organization_id=${p.orgId} AND location_id=${input.locationId}
      AND product_id=${input.productId} AND reference_type='online_order' AND reference_id=${input.referenceId} AND status='active'
    ORDER BY created_at,id FOR UPDATE`.execute(trx)).rows;
  if(!reserved.length) { await onlineOrderStock(trx,p,input); return; }
  let remaining=Number(input.quantity);
  const held=reserved.reduce((sum,row)=>sum+Number(row.quantity),0);
  if(remaining-held>1e-9) throw new PlatformError('Reserved stock unavailable',409);
  const avg=await cost(trx,p,input.locationId,input.productId);
  for(const reservation of reserved) {
    if(remaining<=0) break;
    const qty=Number(reservation.quantity);
    const whole=qty<=remaining+1e-9;
    if(reservation.inventory_unit_id && !whole) throw new PlatformError('Serialized online order lines need a whole quantity',409);
    const take=whole?qty:remaining;
    const takeText=String(Number(take.toFixed(3)));
    if(reservation.inventory_unit_id) {
      const unit=await sql`UPDATE inventory_units SET status='sold' WHERE id=${reservation.inventory_unit_id} AND status='reserved' RETURNING id`.execute(trx);
      if(!unit.rows.length) throw new PlatformError('Reserved unit unavailable',409);
      await movement(trx,p,input.locationId,input.productId,reservation.bin_id,reservation.inventory_unit_id,'online_sale','-1',avg,null,'online_order',input.referenceId,null);
    } else {
      const updated=await sql`UPDATE stock_levels SET quantity_on_hand=quantity_on_hand-${takeText}::numeric,updated_at=now()
        WHERE location_id=${input.locationId} AND product_id=${input.productId} AND bin_id IS NOT DISTINCT FROM ${reservation.bin_id}::uuid
        AND quantity_on_hand>=${takeText}::numeric RETURNING id`.execute(trx);
      if(!updated.rows.length) throw new PlatformError('Reserved stock unavailable',409);
      await movement(trx,p,input.locationId,input.productId,reservation.bin_id,null,'online_sale',`-${takeText}`,avg,null,'online_order',input.referenceId,null);
    }
    if(whole) await sql`UPDATE stock_reservations SET status='consumed',updated_at=now() WHERE id=${reservation.id} AND status='active'`.execute(trx);
    else await sql`UPDATE stock_reservations SET quantity=${String(Number((qty-take).toFixed(3)))}::numeric,updated_at=now() WHERE id=${reservation.id} AND status='active'`.execute(trx);
    remaining=Number((remaining-take).toFixed(3));
  }
}
// Releases every active reservation for a cancelled online order. Bulk stock becomes available again;
// reserved serialized units go back to in_stock.
export async function releaseOnlineOrderReservations(trx:Transaction<unknown>,p:Principal,location:string,orderId:string):Promise<number> {
  const productIds=(await sql<{product_id:string}>`SELECT DISTINCT product_id FROM stock_reservations
    WHERE organization_id=${p.orgId} AND location_id=${location} AND reference_type='online_order' AND reference_id=${orderId} AND status='active'
    ORDER BY product_id`.execute(trx)).rows.map(row=>row.product_id);
  for(const productId of productIds) await stockLock(trx,p,location,productId);
  const rows=(await sql<OnlineReservation>`SELECT id,product_id,bin_id,inventory_unit_id,quantity::text AS quantity,status
    FROM stock_reservations WHERE organization_id=${p.orgId} AND location_id=${location}
      AND reference_type='online_order' AND reference_id=${orderId} AND status='active'
    ORDER BY product_id,created_at,id FOR UPDATE`.execute(trx)).rows;
  for(const reservation of rows) {
    if(reservation.inventory_unit_id) {
      const unit=await sql`UPDATE inventory_units SET status='in_stock' WHERE id=${reservation.inventory_unit_id} AND status='reserved' RETURNING id`.execute(trx);
      if(!unit.rows.length) throw new PlatformError('Reserved unit unavailable',409);
    }
    const row=(await sql<Row>`UPDATE stock_reservations SET status='released',updated_at=now() WHERE id=${reservation.id} AND status='active' RETURNING *`.execute(trx)).rows[0];
    if(!row) throw new Error('Reservation update failed');
    await auditAuth(trx,p,'inventory.reservation.release','stock_reservation',reservation.id,location,{reservation:row});
  }
  return rows.length;
}
// Restocks the items shipped for an online order. Every online_sale movement for the order is reversed
// into the same bin (or the same serialized unit back to in_stock) at the average cost used at ship.
export type OnlineOrderReturnInput = {locationId:string;orderId:string};
export async function returnOnlineOrderStock(trx:Transaction<unknown>,p:Principal,input:OnlineOrderReturnInput):Promise<void> {
  const products=(await sql<{product_id:string}>`SELECT DISTINCT product_id FROM inventory_movements
    WHERE organization_id=${p.orgId} AND location_id=${input.locationId} AND reference_type='online_order'
      AND reference_id=${input.orderId} AND movement_type='online_sale'
    ORDER BY product_id`.execute(trx)).rows.map(row=>row.product_id);
  for(const productId of products) {
    const prod=(await sql<{product_type:string}>`SELECT product_type FROM products WHERE organization_id=${p.orgId} AND id=${productId}`.execute(trx)).rows[0];
    if(!prod) throw new PlatformError('Product not found',404);
    await stockLock(trx,p,input.locationId,productId);
    const moves=(await sql<{bin_id:string|null;inventory_unit_id:string|null;quantity_delta:string;unit_cost:string}>`SELECT bin_id,inventory_unit_id,quantity_delta::text AS quantity_delta,unit_cost::text AS unit_cost
      FROM inventory_movements WHERE organization_id=${p.orgId} AND location_id=${input.locationId} AND product_id=${productId}
        AND reference_type='online_order' AND reference_id=${input.orderId} AND movement_type='online_sale'
      ORDER BY sequence`.execute(trx)).rows;
    if(prod.product_type==='part_bulk') {
      for(const move of moves) {
        if(move.inventory_unit_id) throw new PlatformError('Bulk returns cannot reference a serialized unit',409);
        const qty=String(Number((-Number(move.quantity_delta)).toFixed(3)));
        const average=await receiveCost(trx,p,input.locationId,productId,qty,move.unit_cost);
        await sql`INSERT INTO stock_levels(organization_id,location_id,product_id,bin_id) VALUES (${p.orgId},${input.locationId},${productId},${move.bin_id}) ON CONFLICT(location_id,product_id,bin_id) DO NOTHING`.execute(trx);
        const level=await sql`UPDATE stock_levels SET quantity_on_hand=quantity_on_hand+${qty}::numeric,updated_at=now()
          WHERE location_id=${input.locationId} AND product_id=${productId} AND bin_id IS NOT DISTINCT FROM ${move.bin_id}::uuid RETURNING id`.execute(trx);
        if(!level.rows.length) throw new Error('Return stock update failed');
        await movement(trx,p,input.locationId,productId,move.bin_id,null,'online_return',qty,average,null,'online_order',input.orderId,move.unit_cost);
      }
      continue;
    }
    if(prod.product_type==='part_serialized') {
      for(const move of moves) {
        if(!move.inventory_unit_id) throw new PlatformError('Serialized returns need a unit',409);
        const unit=(await sql<{unit_cost:string}>`UPDATE inventory_units SET status='in_stock' WHERE id=${move.inventory_unit_id} AND organization_id=${p.orgId}
          AND location_id=${input.locationId} AND product_id=${productId} AND status='sold' RETURNING unit_cost`.execute(trx)).rows[0];
        if(!unit) throw new PlatformError('Returned unit is not sold',409);
        const average=await receiveCost(trx,p,input.locationId,productId,'1',unit.unit_cost);
        await movement(trx,p,input.locationId,productId,move.bin_id,move.inventory_unit_id,'online_return','1',average,null,'online_order',input.orderId,unit.unit_cost);
      }
      continue;
    }
    throw new PlatformError('Product does not track stock',409);
  }
}
// Puts a sold item back into sellable stock. Restock only; defective items use posDefectiveUnit.
export async function posRestockStock(trx:Transaction<unknown>,p:Principal,input:PosStockInput,sourceCost:string):Promise<void> {
  const prod=await product(trx,p,input.productId,true);
  await bin(trx,p,input.locationId,input.binId); await stockLock(trx,p,input.locationId,input.productId);
  if(prod.product_type==='part_bulk') {
    if(input.unitId) throw new PlatformError('Bulk return lines cannot specify a unit');
    const average=await receiveCost(trx,p,input.locationId,input.productId,input.quantity,sourceCost);
    await sql`INSERT INTO stock_levels(organization_id,location_id,product_id,bin_id) VALUES (${p.orgId},${input.locationId},${input.productId},${input.binId}) ON CONFLICT(location_id,product_id,bin_id) DO NOTHING`.execute(trx);
    const level=(await sql`UPDATE stock_levels SET quantity_on_hand=quantity_on_hand+${input.quantity}::numeric,updated_at=now()
      WHERE location_id=${input.locationId} AND product_id=${input.productId} AND bin_id IS NOT DISTINCT FROM ${input.binId}::uuid RETURNING id`.execute(trx)).rows[0];
    if(!level) throw new Error('Return stock update failed');
    await movement(trx,p,input.locationId,input.productId,input.binId,null,'pos_return',input.quantity,average,null,input.referenceType,input.referenceId,sourceCost);
    return;
  }
  if(prod.product_type==='part_serialized') {
    if(!input.unitId || Number(input.quantity)!==1) throw new PlatformError('Select one serialized unit');
    const unit=(await sql<{unit_cost:string}>`UPDATE inventory_units SET status='in_stock' WHERE id=${input.unitId} AND organization_id=${p.orgId} AND location_id=${input.locationId} AND product_id=${input.productId} AND bin_id IS NOT DISTINCT FROM ${input.binId}::uuid AND status='sold' RETURNING unit_cost`.execute(trx)).rows[0];
    if(!unit) throw new PlatformError('Unit is not sold',409);
    const average=await receiveCost(trx,p,input.locationId,input.productId,'1',unit.unit_cost);
    await movement(trx,p,input.locationId,input.productId,input.binId,input.unitId,'pos_return','1',average,null,input.referenceType,input.referenceId,unit.unit_cost);
    return;
  }
  throw new PlatformError('Product does not track stock');
}
// Marks a sold serialized unit defective. It does not add to sellable stock.
export async function posDefectiveUnit(trx:Transaction<unknown>,p:Principal,input:PosStockInput):Promise<void> {
  if(!input.unitId) return;
  const unit=(await sql`UPDATE inventory_units SET status='defective' WHERE id=${input.unitId} AND organization_id=${p.orgId} AND location_id=${input.locationId} AND product_id=${input.productId} AND status='sold' RETURNING id`.execute(trx)).rows[0];
  if(!unit) throw new PlatformError('Unit is not sold',409);
}
export async function listReservations(db:DB,p:Principal,location:string,productId:string|undefined):Promise<Row[]> {
  return (await sql<Row>`SELECT * FROM stock_reservations WHERE organization_id=${p.orgId} AND location_id=${location} AND (${productId ?? null}::uuid IS NULL OR product_id=${productId ?? null}::uuid) ORDER BY created_at DESC,id`.execute(db)).rows;
}
export async function finishReservation(db:Kysely<unknown>,p:Principal,id:string,consume:boolean):Promise<Row> {
  return db.transaction().execute(async trx=>{
    const initial=(await sql<Reservation>`SELECT * FROM stock_reservations WHERE id=${id} AND organization_id=${p.orgId}`.execute(trx)).rows[0];
    if(!initial) throw new PlatformError('Reservation not found',404); await inventoryAccess(trx,p,'inventory.adjust',initial.location_id);
    await product(trx,p,initial.product_id,true); await bin(trx,p,initial.location_id,initial.bin_id); await stockLock(trx,p,initial.location_id,initial.product_id);
    const r=(await sql<Reservation>`SELECT * FROM stock_reservations WHERE id=${id} AND organization_id=${p.orgId} FOR UPDATE`.execute(trx)).rows[0];
    if(!r || r.status!=='active') throw new PlatformError('Reservation is not active',409);
    let m:Row|null=null;
    if(r.inventory_unit_id) {
      const unit=(await sql`UPDATE inventory_units SET status=${consume?'sold':'in_stock'} WHERE id=${r.inventory_unit_id} AND status='reserved' AND location_id=${r.location_id} AND product_id=${r.product_id} RETURNING id`.execute(trx)).rows[0];
      if(!unit) throw new PlatformError('Reserved unit unavailable',409);
    } else if(consume) {
      const updated=await sql`UPDATE stock_levels SET quantity_on_hand=quantity_on_hand-${r.quantity}::numeric,updated_at=now() WHERE location_id=${r.location_id} AND product_id=${r.product_id} AND bin_id IS NOT DISTINCT FROM ${r.bin_id}::uuid AND quantity_on_hand>=${r.quantity}::numeric RETURNING id`.execute(trx);
      if(!updated.rows.length) throw new PlatformError('Reserved stock unavailable',409);
    }
    if(consume) {const avg=await cost(trx,p,r.location_id,r.product_id); m=await movement(trx,p,r.location_id,r.product_id,r.bin_id,r.inventory_unit_id,'reservation_consume',`-${r.quantity}`,avg,null,r.reference_type,r.reference_id);}
    const row=(await sql<Row>`UPDATE stock_reservations SET status=${consume?'consumed':'released'},updated_at=now() WHERE id=${id} RETURNING *`.execute(trx)).rows[0];
    if(!row) throw new Error('Reservation update failed'); await audit(trx,p,consume?'inventory.reservation.consume':'inventory.reservation.release','stock_reservation',id,r.location_id,{reservation:row,movement:m}); return row;
  });
}
