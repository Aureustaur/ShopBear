import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { uuid } from './platform.js';
import { readAccess, customerFields, assetFields, createCustomerInput, updateCustomerInput, createAssetInput, updateAssetInput, attachmentInput,
  listCustomerLocations, listCustomers, getCustomer, createCustomer, updateCustomer, listAssets, getAsset, createAsset, updateAsset,
  listAttachments, createAttachment, attachmentContent, deleteAttachment } from './crm.js';

const object=(properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({type:'object',properties,required,additionalProperties});
const string={type:'string'};
const id={type:'string',format:'uuid'};
const nullable={type:['string','null']};
const params=object({id},['id']);
const error=object({error:string},['error']);
const errors={400:error,401:error,403:error,404:error,409:error,413:error,503:error};
const result=(schema:object,status=200):Record<number,object>=>({...errors,[status]:schema});
const nullableText={type:['string','null'],maxLength:2000};
const nullableDate={type:['string','null'],format:'date',description:'Calendar date in YYYY-MM-DD format'};
const textNames=['first_name','last_name','email','phone','alt_phone','address_line1','address_line2','city','region','postal_code','country','notes','resale_cert_no'];
const customerProperties={location_id:id,type:{type:'string',enum:['individual','business']},display_name:{type:'string',minLength:1,maxLength:200,description:'Non-blank after trimming'},
  ...Object.fromEntries(textNames.map(name=>[name,nullableText])),resale_cert_expires_at:nullableDate,tax_exempt:{type:'boolean'},
  credit_limit:{type:['number','null'],minimum:0,maximum:999999999999.99,description:'At most two decimal places'},payment_terms_days:{type:['integer','null'],minimum:0,maximum:2147483647}};
const assetProperties={asset_type:{type:'string',minLength:1,maxLength:200,description:'Non-blank after trimming'},
  ...Object.fromEntries(['make','model','vin','notes'].map(name=>[name,nullableText])),serial_number:{...nullableText,minLength:1,description:'Null or non-blank after trimming'},purchase_date:nullableDate};
// Keep the JSON schemas in sync with the validated fields.
const customerColumns=Object.keys(customerFields);
const assetColumns=Object.keys(assetFields);
const customerBody=object(Object.fromEntries(customerColumns.map(name=>[name,customerProperties[name as keyof typeof customerProperties]])),['location_id','type','display_name']);
const customerUpdate=object(customerBody.properties);
const assetBody=object(Object.fromEntries(assetColumns.map(name=>[name,assetProperties[name as keyof typeof assetProperties]])),['asset_type']);
const assetUpdate=object(assetBody.properties);
const customerResponse=object({...customerProperties,id,organization_id:id,credit_limit:{type:['string','null']},created_at:string,updated_at:string,archived_at:nullable,
  can_write:{type:'boolean'},can_read_attachments:{type:'boolean'},can_write_attachments:{type:'boolean'}},[],true);
const assetResponse=object({...assetProperties,id,organization_id:id,location_id:id,customer_id:id,created_at:string,updated_at:string,archived_at:nullable},[],true);
const attachmentResponse=object({id,location_id:id,customer_id:nullable,asset_id:nullable,caption:nullable,uploaded_by:nullable,created_at:string,filename:string,mime_type:string,byte_size:{type:'integer'}},[],true);
const upload=object({filename:{type:'string',minLength:1,maxLength:255},mime_type:{type:'string',enum:['image/png','image/jpeg','image/webp']},data_base64:{type:'string',minLength:1,maxLength:2796204,description:'Canonical base64 encoding of an image up to 2 MiB'},caption:nullableText},['filename','mime_type','data_base64']);
const parsedId=(request:FastifyRequest)=>z.object({id:uuid}).parse(request.params).id;

export async function registerCrmRoutes(app:FastifyInstance, db:Kysely<unknown>):Promise<void> {
  app.get('/api/v1/customers/locations',{schema:{summary:'List locations with active customer records',response:result({type:'array',items:object({id,name:string},['id','name'])})}},async request=>
    listCustomerLocations(db,await readAccess(db,principal(request))));
  app.get('/api/v1/customers',{schema:{summary:'Search customers across the organization',querystring:object({search:{type:'string',maxLength:200},location_id:id}),response:result({type:'array',items:customerResponse})}},async request=>{
    const p=await readAccess(db,principal(request)); const q=z.object({search:z.string().max(200).optional(),location_id:uuid.optional()}).strict().parse(request.query);
    return listCustomers(db,p,q.search ?? '',q.location_id);
  });
  app.post('/api/v1/customers',{schema:{summary:'Create a customer',body:customerBody,response:result(customerResponse,201)}},async(request,reply)=>{
    const p=await readAccess(db,principal(request)); return reply.code(201).send(await createCustomer(db,p,createCustomerInput.parse(request.body)));
  });
  app.get('/api/v1/customers/:id',{schema:{summary:'Get a customer',params,response:result(customerResponse)}},async request=>getCustomer(db,await readAccess(db,principal(request)),parsedId(request)));
  app.put('/api/v1/customers/:id',{schema:{summary:'Update a customer',params,body:customerUpdate,response:result(customerResponse)}},async request=>updateCustomer(db,await readAccess(db,principal(request)),parsedId(request),updateCustomerInput.parse(request.body)));
  app.delete('/api/v1/customers/:id',{schema:{summary:'Archive a customer',params,response:result(customerResponse)}},async request=>updateCustomer(db,await readAccess(db,principal(request)),parsedId(request),{},true));
  app.get('/api/v1/customers/:id/assets',{schema:{summary:'List customer assets',params,response:result({type:'array',items:assetResponse})}},async request=>listAssets(db,await readAccess(db,principal(request)),parsedId(request)));
  app.post('/api/v1/customers/:id/assets',{schema:{summary:'Create a customer asset',params,body:assetBody,response:result(assetResponse,201)}},async(request,reply)=>{
    const p=await readAccess(db,principal(request)); return reply.code(201).send(await createAsset(db,p,parsedId(request),createAssetInput.parse(request.body)));
  });
  app.get('/api/v1/assets/:id',{schema:{summary:'Get a customer asset',params,response:result(assetResponse)}},async request=>getAsset(db,await readAccess(db,principal(request)),parsedId(request)));
  app.put('/api/v1/assets/:id',{schema:{summary:'Update a customer asset',params,body:assetUpdate,response:result(assetResponse)}},async request=>updateAsset(db,await readAccess(db,principal(request)),parsedId(request),updateAssetInput.parse(request.body)));
  app.delete('/api/v1/assets/:id',{schema:{summary:'Archive a customer asset',params,response:result(assetResponse)}},async request=>updateAsset(db,await readAccess(db,principal(request)),parsedId(request),{},true));
  for (const kind of ['customer','asset'] as const) {
    const path=kind==='customer'?'/api/v1/customers/:id/attachments':'/api/v1/assets/:id/attachments';
    app.get(path,{schema:{summary:`List ${kind} attachments`,params,response:result({type:'array',items:attachmentResponse})}},async request=>listAttachments(db,await readAccess(db,principal(request)),kind,parsedId(request)));
    app.post(path,{bodyLimit:2800000,schema:{summary:`Upload a ${kind} image attachment`,params,body:upload,response:result(attachmentResponse,201)}},async(request,reply)=>{
      const p=await readAccess(db,principal(request)); return reply.code(201).send(await createAttachment(db,p,kind,parsedId(request),attachmentInput.parse(request.body)));
    });
  }
  app.get('/api/v1/attachments/:id/content',{schema:{summary:'Get a private attachment image',params,response:result({type:'string',format:'binary'})}},async(request,reply)=>{
    const p=await readAccess(db,principal(request)); const content=await attachmentContent(db,p,parsedId(request));
    return reply.type(content.mime_type).header('X-Content-Type-Options','nosniff').header('Content-Security-Policy',"default-src 'none'; sandbox").header('Cache-Control','private, no-store').send(content.content);
  });
  app.delete('/api/v1/attachments/:id',{schema:{summary:'Delete an attachment',params,response:result(object({ok:{type:'boolean'}},['ok']))}},async request=>{
    const p=await readAccess(db,principal(request)); return deleteAttachment(db,p,parsedId(request));
  });
}
