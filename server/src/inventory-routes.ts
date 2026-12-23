import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { uuid } from './platform.js';
import { inventoryAccess, productCreate, productUpdate, barcodeInput, binCreate, binUpdate, stockInput, unitInput, unitStatusInput, reservationInput,
  listProducts,getProduct,createProduct,updateProduct,addBarcode,updateBarcode,deleteBarcode,resolveBarcode,listBins,createBin,updateBin,stockList,movements,adjustStock,receiveUnit,listUnits,setUnitStatus,createReservation,listReservations,finishReservation } from './inventory.js';

const obj=(properties:Record<string,unknown>,required:string[]=[],additionalProperties=false)=>({type:'object',properties,required,additionalProperties});
const str={type:'string'}; const id={type:'string',format:'uuid'}; const nullableId={type:['string','null'],format:'uuid'};
const dec={anyOf:[{type:'string',pattern:'^\\d{1,10}(\\.\\d{1,3})?$'},{type:'number',minimum:0}],description:'Decimal quantity, up to three decimal places'};
const signedDec={anyOf:[{type:'string',pattern:'^-?\\d{1,10}(\\.\\d{1,3})?$'},{type:'number'}],description:'Nonzero decimal quantity, up to three decimal places'};
const money={anyOf:[{type:'string',pattern:'^\\d{1,10}(\\.\\d{1,4})?$'},{type:'number',minimum:0}],description:'Non-negative cost, up to four decimal places'};
const error=obj({error:str},['error']); const errors={400:error,401:error,403:error,404:error,409:error,503:error};
const result=(schema:object,status:number=200):Record<number,object>=>({...errors,[status]:schema});
const arrayOf=(items:object)=>({type:'array',items});
// PostgreSQL numeric columns are returned as decimal strings to preserve precision.
const numericString={type:'string',description:'Decimal value returned as a string'};
const timestamp={type:'string',format:'date-time'};
const nullableTimestamp={type:['string','null'],format:'date-time'};
const nullableString={type:['string','null']};
const barcodeSummary=obj({id,barcode:str},['id','barcode'],true);
const barcodeResponse=obj({id,organization_id:id,product_id:id,barcode:str},['id','organization_id','product_id','barcode'],true);
const productResponseProperties={id,organization_id:id,sku:str,name:str,product_type:{type:'string',enum:['part_bulk','part_serialized','service','non_inventory']},
  description:nullableString,unit_of_measure:str,default_sale_price:numericString,default_cost:numericString,
  archived_at:nullableTimestamp,created_at:timestamp,updated_at:timestamp};
const productRequired=Object.keys(productResponseProperties);
const productResponse=obj(productResponseProperties,productRequired,true);
const productDetailResponse=obj({...productResponseProperties,barcodes:arrayOf(barcodeSummary)},[...productRequired,'barcodes'],true);
const binResponse=obj({id,organization_id:id,location_id:id,code:str,name:str,archived_at:nullableTimestamp,created_at:timestamp},
  ['id','organization_id','location_id','code','name','archived_at','created_at'],true);
const stockResponse=obj({product_id:id,location_id:id,bin_id:nullableId,quantity_on_hand:numericString,reserved:numericString,available:numericString},
  ['product_id','location_id','bin_id','quantity_on_hand','reserved','available'],true);
const movementResponse=obj({id,organization_id:id,location_id:id,product_id:id,bin_id:nullableId,inventory_unit_id:nullableId,
  movement_type:str,quantity_delta:numericString,unit_cost:{...numericString,description:'Weighted-average cost after a positive movement, or at removal'},
  source_unit_cost:{type:['string','null'],description:'Incoming unit cost for receipts, positive adjustments, and unit returns; null for removals'},
  sequence:{type:'string',description:'Increasing movement sequence used to order movements'},reference_type:nullableString,reference_id:nullableString,
  reason:nullableString,created_by:nullableId,created_at:timestamp},
  ['id','organization_id','location_id','product_id','bin_id','inventory_unit_id','movement_type','quantity_delta','unit_cost','source_unit_cost','sequence','reference_type','reference_id','reason','created_by','created_at'],true);
const stockChangeResponse=obj({id,organization_id:id,location_id:id,product_id:id,bin_id:nullableId,quantity_on_hand:numericString,updated_at:timestamp,movement:movementResponse},
  ['id','organization_id','location_id','product_id','bin_id','quantity_on_hand','updated_at','movement'],true);
const unitResponse=obj({id,organization_id:id,location_id:id,product_id:id,bin_id:nullableId,serial_number:str,
  status:{type:'string',enum:['in_stock','reserved','sold','defective','quarantine','in_transit','returned']},
  unit_cost:numericString,received_at:timestamp,received_by:nullableId},
  ['id','organization_id','location_id','product_id','bin_id','serial_number','status','unit_cost','received_at','received_by'],true);
const reservationResponse=obj({id,organization_id:id,location_id:id,product_id:id,bin_id:nullableId,inventory_unit_id:nullableId,
  quantity:numericString,reference_type:str,reference_id:str,status:{type:'string',enum:['active','released','consumed']},created_by:nullableId,created_at:timestamp,updated_at:timestamp},
  ['id','organization_id','location_id','product_id','bin_id','inventory_unit_id','quantity','reference_type','reference_id','status','created_by','created_at','updated_at'],true);
const listResponses={stock:arrayOf(stockResponse),movements:arrayOf(movementResponse),units:arrayOf(unitResponse),reservations:arrayOf(reservationResponse)};
const params=obj({id},['id']);
const locationQuery=obj({location_id:id,product_id:id},['location_id']);
const productProperties={sku:str,name:str,product_type:{type:'string',enum:['part_bulk','part_serialized','service','non_inventory']},description:{type:['string','null']},unit_of_measure:str,default_sale_price:money,default_cost:money};
const productBody=obj(productProperties,['sku','name','product_type']);
const productPatch=obj(Object.fromEntries(Object.entries(productProperties).filter(([key])=>key!=='product_type')));
const binProps={location_id:id,code:str,name:str};
const stockProps={location_id:id,product_id:id,bin_id:nullableId,quantity:signedDec,unit_cost:{...money,description:'Incoming unit cost for a positive quantity; omit when removing stock'},reason:{type:['string','null']}};
const unitProps={location_id:id,product_id:id,bin_id:nullableId,serial_number:str,unit_cost:money,reason:{type:['string','null']}};
const reservationProps={location_id:id,product_id:id,bin_id:nullableId,inventory_unit_id:nullableId,quantity:dec,reference_type:str,reference_id:str};
const parsedId=(request:FastifyRequest)=>z.object({id:uuid}).parse(request.params).id;
const queryLocation=z.object({location_id:uuid,product_id:uuid.optional()}).strict();
export async function registerInventoryRoutes(app:FastifyInstance,db:Kysely<unknown>):Promise<void> {
  const access=async(request:FastifyRequest,permission:string,location:string|null)=>inventoryAccess(db,principal(request),permission,location);
  app.get('/api/v1/inventory/products',{schema:{summary:'Search products',querystring:obj({location_id:id,search:str},['location_id']),response:result(arrayOf(productResponse))}},async request=>{
    const q=z.object({location_id:uuid,search:z.string().max(200).optional()}).strict().parse(request.query); const p=await access(request,'inventory.read',q.location_id); return listProducts(db,p,q.search ?? '');
  });
  app.post('/api/v1/inventory/products',{schema:{summary:'Create an organization-wide product (global session required)',body:productBody,response:result(productResponse,201)}},async(request,reply)=>{
    const p=await access(request,'inventory.write',principal(request)?.locationId ?? null); return reply.code(201).send(await createProduct(db,p,p.locationId!,productCreate.parse(request.body)));
  });
  app.get('/api/v1/inventory/products/:id',{schema:{summary:'Get a product and barcodes',params,querystring:obj({location_id:id},['location_id']),response:result(productDetailResponse)}},async request=>{
    const q=z.object({location_id:uuid}).strict().parse(request.query); const p=await access(request,'inventory.read',q.location_id); return getProduct(db,p,parsedId(request));
  });
  app.put('/api/v1/inventory/products/:id',{schema:{summary:'Update an organization-wide product (global session required)',params,body:productPatch,response:result(productResponse)}},async request=>{
    const p=await access(request,'inventory.write',principal(request)?.locationId ?? null); return updateProduct(db,p,p.locationId!,parsedId(request),productUpdate.parse(request.body));
  });
  app.delete('/api/v1/inventory/products/:id',{schema:{summary:'Archive a product without stock, units, or reservations (global session required)',params,response:result(productResponse)}},async request=>{
    const p=await access(request,'inventory.write',principal(request)?.locationId ?? null); return updateProduct(db,p,p.locationId!,parsedId(request),{},true);
  });
  app.post('/api/v1/inventory/products/:id/barcodes',{schema:{summary:'Add an organization-wide product barcode (global session required)',params,body:obj({barcode:str},['barcode']),response:result(barcodeResponse,201)}},async(request,reply)=>{
    const p=await access(request,'inventory.write',principal(request)?.locationId ?? null); return reply.code(201).send(await addBarcode(db,p,p.locationId!,parsedId(request),barcodeInput.parse(request.body).barcode));
  });
  app.put('/api/v1/inventory/barcodes/:id',{schema:{summary:'Update an organization-wide barcode (global session required)',params,body:obj({barcode:str},['barcode']),response:result(barcodeResponse)}},async request=>{
    const p=await access(request,'inventory.write',principal(request)?.locationId ?? null); return updateBarcode(db,p,p.locationId!,parsedId(request),barcodeInput.parse(request.body).barcode);
  });
  app.delete('/api/v1/inventory/barcodes/:id',{schema:{summary:'Delete an organization-wide barcode (global session required)',params,response:result(obj({ok:{type:'boolean'}},['ok']))}},async request=>{
    const p=await access(request,'inventory.write',principal(request)?.locationId ?? null); return deleteBarcode(db,p,p.locationId!,parsedId(request));
  });
  app.get('/api/v1/inventory/barcodes/resolve',{schema:{summary:'Look up a barcode',querystring:obj({location_id:id,barcode:str},['location_id','barcode']),response:result(productResponse)}},async request=>{
    const q=z.object({location_id:uuid,barcode:z.string().trim().min(1).max(200)}).strict().parse(request.query); const p=await access(request,'inventory.read',q.location_id); return resolveBarcode(db,p,q.barcode);
  });
  app.get('/api/v1/inventory/bins',{schema:{summary:'List location bins',querystring:obj({location_id:id},['location_id']),response:result(arrayOf(binResponse))}},async request=>{
    const q=z.object({location_id:uuid}).strict().parse(request.query); const p=await access(request,'inventory.read',q.location_id); return listBins(db,p,q.location_id);
  });
  app.post('/api/v1/inventory/bins',{schema:{summary:'Create a bin',body:obj(binProps,['location_id','code','name']),response:result(binResponse,201)}},async(request,reply)=>{
    const input=binCreate.parse(request.body); const p=await access(request,'inventory.write',input.location_id); return reply.code(201).send(await createBin(db,p,input));
  });
  app.put('/api/v1/inventory/bins/:id',{schema:{summary:'Update a bin',params,body:obj({code:str,name:str}),response:result(binResponse)}},async request=>{
    const p=principal(request); if(!p) return access(request,'inventory.write',null); return updateBin(db,p,parsedId(request),binUpdate.parse(request.body));
  });
  app.delete('/api/v1/inventory/bins/:id',{schema:{summary:'Archive a bin without stock, units, or reservations',params,response:result(binResponse)}},async request=>{
    const p=principal(request); if(!p) return access(request,'inventory.write',null); return updateBin(db,p,parsedId(request),{},true);
  });
  for(const path of ['stock','movements','units','reservations'] as const) app.get(`/api/v1/inventory/${path}`,{schema:{summary:`List location ${path}`,querystring:locationQuery,response:result(listResponses[path])}},async request=>{
    const q=queryLocation.parse(request.query); const p=await access(request,'inventory.read',q.location_id);
    return path==='stock'?stockList(db,p,q.location_id,q.product_id):path==='movements'?movements(db,p,q.location_id,q.product_id):path==='units'?listUnits(db,p,q.location_id,q.product_id):listReservations(db,p,q.location_id,q.product_id);
  });
  for(const path of ['receipts','adjustments'] as const) app.post(`/api/v1/inventory/${path}`,{schema:{summary:`Record bulk ${path}`,body:obj(stockProps,['location_id','product_id','quantity']),response:result(stockChangeResponse,201)}},async(request,reply)=>{
    const input=stockInput.parse(request.body); const p=await access(request,'inventory.adjust',input.location_id); return reply.code(201).send(await adjustStock(db,p,input,path==='receipts'));
  });
  app.post('/api/v1/inventory/units',{schema:{summary:'Receive one serialized unit',body:obj(unitProps,['location_id','product_id','serial_number','unit_cost']),response:result(unitResponse,201)}},async(request,reply)=>{
    const input=unitInput.parse(request.body); const p=await access(request,'inventory.adjust',input.location_id); return reply.code(201).send(await receiveUnit(db,p,input));
  });
  app.put('/api/v1/inventory/units/:id/status',{schema:{summary:'Change serialized unit status',params,body:obj({status:{type:'string',enum:['in_stock','sold','defective','quarantine','in_transit','returned']},reason:{type:['string','null']}},['status']),response:result(unitResponse)}},async request=>{
    const p=principal(request); if(!p) return access(request,'inventory.adjust',null); return setUnitStatus(db,p,parsedId(request),unitStatusInput.parse(request.body));
  });
  app.post('/api/v1/inventory/reservations',{schema:{summary:'Reserve available stock',body:obj(reservationProps,['location_id','product_id','quantity','reference_type','reference_id']),response:result(reservationResponse,201)}},async(request,reply)=>{
    const input=reservationInput.parse(request.body); const p=await access(request,'inventory.adjust',input.location_id); return reply.code(201).send(await createReservation(db,p,input));
  });
  for(const action of ['release','consume'] as const) app.post(`/api/v1/inventory/reservations/:id/${action}`,{schema:{summary:`${action} a stock reservation`,params,response:result(reservationResponse)}},async request=>{
    const p=principal(request); if(!p) return access(request,'inventory.adjust',null); return finishReservation(db,p,parsedId(request),action==='consume');
  });
}
