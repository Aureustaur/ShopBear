import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { authenticate, signIn, identity, requirePermission, switchLocation, hashPassword, hashToken, lookup, roles, auditAuth, can, secret, type Principal, type Role } from './auth.js';
import { PlatformError, uuid } from './platform.js';

const authData = new WeakMap<FastifyRequest, Principal>();
export function principal(request: FastifyRequest): Principal | null { return authData.get(request) ?? null; }
const body = (properties: Record<string, unknown>, required: string[] = []) => ({type:'object', additionalProperties:false, properties, required});
const string = {type:'string'};
const idParams = body({id:{type:'string',format:'uuid'}},['id']);
const nullableString = {type:['string','null']};
const id = {type:'string',format:'uuid'};
const errorSchema = body({error:string}, ['error']);
const errors = {400:errorSchema,401:errorSchema,403:errorSchema,404:errorSchema,409:errorSchema,503:errorSchema};
const success = body({ok:{type:'boolean'}}, ['ok']);
const userSummary = body({id,display_name:string,email:nullableString,is_active:{type:'boolean'}}, ['id','display_name','email','is_active']);
const identitySchema = body({user:body({id,display_name:string,email:nullableString},['id','display_name','email']),active_location_id:nullableString,permissions:{type:'array',items:string},roles:{type:'array',items:string},auth_method:string}, ['user','active_location_id','permissions','roles','auth_method']);
const userDetail = body({...userSummary.properties,default_location_id:nullableString,roles:{type:'array',items:body({role_code:string,location_id:nullableString},['role_code','location_id'])}}, [...userSummary.required,'default_location_id','roles']);
const apiKeySummary = body({id,name:string,key_prefix:string,location_id:id,scopes:{type:'array',items:string},expires_at:string,revoked_at:nullableString,created_at:string}, ['id','name','key_prefix','location_id','scopes','expires_at','revoked_at','created_at']);
const response = (schema: object, status = 200): Record<number, object> => ({...errors,[status]:schema});
const cookieName = 'shopbear_session';
function getCookie(request: FastifyRequest): string | null {
  const cookies = request.headers.cookie?.split(';') ?? [];
  const cookie = cookies.map(c => c.trim()).find(c => c.startsWith(`${cookieName}=`));
  return cookie ? cookie.slice(cookieName.length+1) : null;
}
export function setSessionCookie(reply: {header: (key:string,value:string)=>unknown}, token: string, request: FastifyRequest): void {
  reply.header('Set-Cookie', `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${token ? 43200 : 0}${request.protocol === 'https' ? '; Secure' : ''}`);
}
function requireSameOrigin(request: FastifyRequest): void {
  const origin = request.headers.origin;
  if (!origin) throw new PlatformError('Origin required',403);
  try {
    const parsed = new URL(origin);
    const expected = new URL(`${request.protocol}://${request.headers.host}`);
    if (parsed.origin !== expected.origin || parsed.href !== `${parsed.origin}/`) throw new Error('mismatch');
  } catch { throw new PlatformError('Origin not allowed',403); }
}
export async function registerAuth(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  secret();
  app.addHook('onRequest', async request => {
    const authorization = request.headers.authorization;
    const bearer = authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
    const cookie = getCookie(request);
    if (authorization && (!bearer || cookie)) throw new PlatformError('Use one authentication method', 400);
    const token = bearer ?? cookie;
    if (token) {
      const p = await authenticate(db,token);
      // Session credentials are accepted only in the browser cookie; bearer is for API keys.
      if (p && (!bearer || p.kind === 'api_key')) authData.set(request,p);
    }
    const p = principal(request);
    // Commerce webhooks are server-to-server calls with no browser Origin; they use an HMAC signature instead.
    if (!request.url.startsWith('/api/v1/webhooks/commerce/') && !['GET','HEAD','OPTIONS'].includes(request.method) && (p?.kind !== 'api_key' || request.headers.origin)) requireSameOrigin(request);
  });
  const login = async (request: FastifyRequest, reply: {header:(key:string,value:string)=>unknown}, method:'password'|'pin'|'badge', identifier:string, password='') => {
    const result = await signIn(db,method,identifier,password,request.ip);
    const previous = principal(request);
    if (previous?.kind === 'session') await sql`UPDATE sessions SET revoked_at=now() WHERE id=${previous.id}`.execute(db);
    setSessionCookie(reply,result.token,request);
    return identity(db,result.principal);
  };
  app.post('/api/v1/auth/login',{schema:{summary:'Sign in with email and password',body:body({email:string,password:string},['email','password']),response:response(identitySchema)}},async(request,reply)=>{
    const input=z.object({email:z.email().max(254),password:z.string().min(1).max(1024)}).strict().parse(request.body);
    return login(request,reply,'password',input.email,input.password);
  });
  app.post('/api/v1/auth/pin',{schema:{summary:'Sign in with a PIN',body:body({pin:string},['pin']),response:response(identitySchema)}},async(request,reply)=>{
    const input=z.object({pin:z.string().regex(/^\d{4}$/)}).strict().parse(request.body); return login(request,reply,'pin',input.pin);
  });
  app.post('/api/v1/auth/badge',{schema:{summary:'Sign in with a badge',body:body({badge:string},['badge']),response:response(identitySchema)}},async(request,reply)=>{
    const input=z.object({badge:z.string().min(1).max(256)}).strict().parse(request.body); return login(request,reply,'badge',input.badge);
  });
  app.get('/api/v1/auth/me',{schema:{summary:'Get the current session',response:response(identitySchema)}},async request=>{
    const p=principal(request); if (!p) throw new PlatformError('Sign in required',401); return identity(db,p);
  });
  app.post('/api/v1/auth/logout',{schema:{summary:'Revoke the current session',response:response(success)}},async(request,reply)=>{
    const p=principal(request); if (!p || p.kind!=='session') throw new PlatformError('Sign in required',401);
    await sql`UPDATE sessions SET revoked_at=now() WHERE id=${p.id}`.execute(db);
    setSessionCookie(reply,'',request); return {ok:true};
  });
  app.post('/api/v1/auth/location',{schema:{summary:'Switch the session location',body:body({location_id:{type:'string',format:'uuid'}},['location_id']),response:response(identitySchema)}},async request=>{
    const p=principal(request); if (!p) throw new PlatformError('Sign in required',401);
    const input=z.object({location_id:uuid}).strict().parse(request.body); return identity(db,await switchLocation(db,p,input.location_id));
  });
  app.get('/api/v1/users',{schema:{summary:'List users visible to a manager',response:response({type:'array',items:userSummary})}},async request=>{
    const p=principal(request); if (!p) throw new PlatformError('Sign in required',401);
    await requirePermission(db,p,'users.manage',p.locationId);
    return (await sql`SELECT DISTINCT u.id,u.display_name,u.email,u.is_active FROM users u JOIN user_roles r ON r.user_id=u.id WHERE u.organization_id=${p.orgId} AND (r.location_id=${p.locationId}::uuid OR EXISTS(SELECT 1 FROM user_roles s WHERE s.user_id=${p.userId} AND s.role_code='SuperAdmin')) ORDER BY u.display_name`.execute(db)).rows;
  });
  const manageTarget = async (request: FastifyRequest, id: string): Promise<Principal> => {
    const p=principal(request); if(!p) throw new PlatformError('Sign in required',401);
    await requirePermission(db,p,'users.manage',p.locationId);
    const target=(await sql<{is_global:boolean;visible:boolean;other_location:boolean}>`SELECT
      EXISTS(SELECT 1 FROM user_roles WHERE user_id=u.id AND role_code='SuperAdmin') AS is_global,
      EXISTS(SELECT 1 FROM user_roles WHERE user_id=u.id AND location_id=${p.locationId}::uuid) AS visible,
      EXISTS(SELECT 1 FROM user_roles WHERE user_id=u.id AND location_id IS NOT NULL AND location_id<>${p.locationId}::uuid) AS other_location
      FROM users u WHERE u.id=${id} AND u.organization_id=${p.orgId}`.execute(db)).rows[0];
    if(!target) throw new PlatformError('User not found',404);
    const superAdmin=await can(db,p,'view_all_locations',null);
    if((target.is_global || target.other_location || !target.visible) && !superAdmin) throw new PlatformError('Permission denied',403);
    return p;
  };
  app.get('/api/v1/users/:id',{schema:{summary:'Get a user',params:idParams,response:response(userDetail)}},async request=>{
    const {id}=z.object({id:uuid}).parse(request.params); await manageTarget(request,id);
    const user=(await sql<{id:string;display_name:string;email:string|null;is_active:boolean;default_location_id:string|null}>`SELECT id,display_name,email,is_active,default_location_id FROM users WHERE id=${id}`.execute(db)).rows[0];
    if (!user) throw new PlatformError('User not found',404);
    const userRoles=(await sql`SELECT role_code,location_id FROM user_roles WHERE user_id=${id} ORDER BY role_code`.execute(db)).rows;
    return {...user,roles:userRoles};
  });
  app.put('/api/v1/users/:id',{schema:{summary:'Update a user',params:idParams,body:body({display_name:string,email:string,password:string},[]),response:response(success)}},async request=>{
    const {id}=z.object({id:uuid}).parse(request.params);
    const input=z.object({display_name:z.string().trim().min(1).max(200).optional(),email:z.email().max(254).optional(),password:z.string().min(12).max(1024).optional()}).strict().parse(request.body);
    const p=await manageTarget(request,id);
    const passwordHash=input.password ? await hashPassword(input.password) : undefined;
    await db.transaction().execute(async trx=>{
      const updates=[];
      if(input.display_name!==undefined) updates.push(sql`display_name=${input.display_name}`);
      if(input.email!==undefined) updates.push(sql`email=${input.email}`);
      if(passwordHash!==undefined) updates.push(sql`password_hash=${passwordHash}`);
      updates.push(sql`updated_at=now()`);
      await sql`UPDATE users SET ${sql.join(updates)} WHERE id=${id}`.execute(trx);
      if(passwordHash) await sql`UPDATE sessions SET revoked_at=now() WHERE user_id=${id} AND id<>${p.id}`.execute(trx);
      await auditAuth(trx,p,'user.update','user',id,p.locationId,{display_name:input.display_name,email:input.email,password_changed:!!passwordHash});
    }); return {ok:true};
  });
  app.delete('/api/v1/users/:id',{schema:{summary:'Deactivate a user',params:idParams,response:response(success)}},async request=>{
    const {id}=z.object({id:uuid}).parse(request.params); const p=await manageTarget(request,id);
    if(id===p.userId) throw new PlatformError('Cannot deactivate your own account');
    await db.transaction().execute(async trx=>{
      await sql`UPDATE users SET is_active=false,updated_at=now() WHERE id=${id}`.execute(trx);
      await sql`UPDATE sessions SET revoked_at=now() WHERE user_id=${id}`.execute(trx);
      await auditAuth(trx,p,'user.deactivate','user',id,p.locationId,{});
    }); return {ok:true};
  });
  const assignInput=z.object({role:z.enum(['SuperAdmin','Manager','Tech','Counter']),location_id:uuid.nullable()}).strict().refine(v=>(v.role==='SuperAdmin') === (v.location_id===null),'SuperAdmin must be global; other roles require a location');
  const authorizeAssignment=async(p:Principal|null, role:Role, location:string|null) => {
    await requirePermission(db,p,'users.manage',location);
    if (!p) throw new PlatformError('Sign in required',401);
    if (role==='SuperAdmin' && !await can(db,p,'view_all_locations',null)) throw new PlatformError('Permission denied',403);
    if (location && !(await sql<{ok:boolean}>`SELECT EXISTS(SELECT 1 FROM locations WHERE id=${location} AND organization_id=${p.orgId} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok) throw new PlatformError('Location not found',404);
    return p;
  };
  app.post('/api/v1/users',{schema:{summary:'Create a user and assign a role',body:body({display_name:string,email:string,password:string,role:string,location_id:{type:['string','null']}},['display_name','email','password','role','location_id']),response:response(body({id,display_name:string,email:string},['id','display_name','email']),201)}},async(request,reply)=>{
    const input=z.object({display_name:z.string().trim().min(1).max(200),email:z.email().max(254),password:z.string().min(12).max(1024),role:z.enum(['SuperAdmin','Manager','Tech','Counter']),location_id:uuid.nullable()}).strict().parse(request.body);
    const assignment=assignInput.parse({role:input.role,location_id:input.location_id}); const p=await authorizeAssignment(principal(request),assignment.role,assignment.location_id);
    const passwordHash=await hashPassword(input.password);
    const user=await db.transaction().execute(async trx=>{
      const row=(await sql<{id:string;display_name:string;email:string}>`INSERT INTO users(organization_id,display_name,email,password_hash,default_location_id) VALUES (${p.orgId},${input.display_name},${input.email},${passwordHash},${input.location_id}) RETURNING id,display_name,email`.execute(trx)).rows[0];
      if (!row) throw new Error('Could not create user');
      await sql`INSERT INTO user_roles(user_id,role_code,location_id,granted_by) VALUES (${row.id},${input.role},${input.location_id},${p.userId})`.execute(trx);
      await auditAuth(trx,p,'user.create','user',row.id,input.location_id,{display_name:row.display_name,email:row.email,role:input.role}); return row;
    }); return reply.code(201).send(user);
  });
  app.post('/api/v1/users/:id/role',{schema:{summary:'Assign a user role',params:idParams,body:body({role:string,location_id:{type:['string','null']}},['role','location_id']),response:response(success)}},async request=>{
    const {id}=z.object({id:uuid}).parse(request.params); const input=assignInput.parse(request.body); const p=await authorizeAssignment(principal(request),input.role,input.location_id);
    await manageTarget(request,id);
    await db.transaction().execute(async trx=>{
      const target=(await sql<{id:string}>`SELECT id FROM users WHERE id=${id} AND organization_id=${p.orgId} AND is_active`.execute(trx)).rows[0]; if(!target) throw new PlatformError('User not found',404);
      const targetGlobal = (await sql<{ok:boolean}>`SELECT EXISTS(SELECT 1 FROM user_roles WHERE user_id=${id} AND role_code='SuperAdmin') AS ok`.execute(trx)).rows[0]?.ok;
      if (targetGlobal && !await can(trx,p,'view_all_locations',null)) throw new PlatformError('Permission denied',403);
      await sql`INSERT INTO user_roles(user_id,role_code,location_id,granted_by) VALUES (${id},${input.role},${input.location_id},${p.userId}) ON CONFLICT DO NOTHING`.execute(trx);
      await auditAuth(trx,p,'user.role.assign','user',id,input.location_id,{role:input.role});
    }); return {ok:true};
  });
  app.delete('/api/v1/users/:id/role',{schema:{summary:'Remove a user role',params:idParams,body:body({role:string,location_id:{type:['string','null']}},['role','location_id']),response:response(success)}},async request=>{
    const {id}=z.object({id:uuid}).parse(request.params); const input=assignInput.parse(request.body);
    const p=await authorizeAssignment(principal(request),input.role,input.location_id); await manageTarget(request,id);
    if(id===p.userId && input.role==='SuperAdmin') throw new PlatformError('Cannot remove your own SuperAdmin role');
    await db.transaction().execute(async trx=>{
      await sql`DELETE FROM user_roles WHERE user_id=${id} AND role_code=${input.role} AND location_id IS NOT DISTINCT FROM ${input.location_id}::uuid`.execute(trx);
      await auditAuth(trx,p,'user.role.remove','user',id,input.location_id,{role:input.role});
    }); return {ok:true};
  });
  async function userCredential(request:FastifyRequest, kind:'pin'|'badge') {
    const {id}=z.object({id:uuid}).parse(request.params);
    const input = kind==='pin' ? z.object({pin:z.string().regex(/^\d{4}$/)}).strict().parse(request.body).pin : z.object({badge:z.string().min(1).max(256)}).strict().parse(request.body).badge;
    const p=await manageTarget(request,id);
    const hashed=kind==='pin' ? await hashPassword(input) : null;
    await db.transaction().execute(async trx=>{
      if(kind==='pin') await sql`UPDATE users SET pin_hash=${hashed},pin_lookup_hash=${lookup('pin',input)},updated_at=now() WHERE id=${id}`.execute(trx);
      else await sql`UPDATE users SET badge_lookup_hash=${lookup('badge',input)},updated_at=now() WHERE id=${id}`.execute(trx);
      await sql`UPDATE sessions SET revoked_at=now() WHERE user_id=${id} AND auth_method=${kind} AND revoked_at IS NULL`.execute(trx);
      await auditAuth(trx,p,`user.${kind}.reset`,'user',id,p.locationId,{});
    }); return {ok:true};
  }
  app.post('/api/v1/users/:id/pin',{schema:{summary:'Set a user PIN',params:idParams,body:body({pin:string},['pin']),response:response(success)}},async request=>userCredential(request,'pin'));
  app.post('/api/v1/users/:id/badge',{schema:{summary:'Set a user badge',params:idParams,body:body({badge:string},['badge']),response:response(success)}},async request=>userCredential(request,'badge'));
  app.get('/api/v1/api-keys',{schema:{summary:'List API keys for the active location',response:response({type:'array',items:apiKeySummary})}},async request=>{
    const p=principal(request); if(!p) throw new PlatformError('Sign in required',401); await requirePermission(db,p,'api_keys.manage',p.locationId);
    return (await sql`SELECT id,name,key_prefix,location_id,scopes,expires_at,revoked_at,created_at FROM api_keys WHERE organization_id=${p.orgId} AND location_id=${p.locationId} ORDER BY created_at DESC`.execute(db)).rows;
  });
  app.post('/api/v1/api-keys',{schema:{summary:'Create a location-scoped API key',body:body({name:string,location_id:string,scopes:{type:'array',items:string},expires_at:string},['name','location_id','scopes','expires_at']),response:response(body({id,token:string},['id','token']),201)}},async(request,reply)=>{
    const input=z.object({name:z.string().trim().min(1).max(200),location_id:uuid,scopes:z.array(z.enum(['locations.read','settings.branding.read','customers.read','customers.write','attachments.read','attachments.write','inventory.read','inventory.write','inventory.adjust'])).min(1).max(9),expires_at:z.iso.datetime()}).strict().parse(request.body);
    const p=await requirePermission(db,principal(request),'api_keys.manage',input.location_id);
    if(new Date(input.expires_at).getTime()<=Date.now()) throw new PlatformError('Expiry must be in the future');
    for(const scope of input.scopes) if(!await can(db,p,scope,input.location_id)) throw new PlatformError('Permission denied',403);
    const token=randomBytes(32).toString('base64url');
    const row=await db.transaction().execute(async trx=>{
      const key=(await sql<{id:string}>`INSERT INTO api_keys(organization_id,location_id,name,key_prefix,key_hash,scopes,created_by,expires_at) VALUES (${p.orgId},${input.location_id},${input.name},${token.slice(0,6)},${hashToken(token)},${input.scopes},${p.userId},${input.expires_at}::timestamptz) RETURNING id`.execute(trx)).rows[0];
      if(!key) throw new Error('Could not create API key'); await auditAuth(trx,p,'api_key.create','api_key',key.id,input.location_id,{name:input.name,scopes:input.scopes}); return key;
    }); return reply.code(201).send({...row,token});
  });
  app.delete('/api/v1/api-keys/:id',{schema:{summary:'Revoke an API key',params:idParams,response:response(success)}},async request=>{
    const {id}=z.object({id:uuid}).parse(request.params); const p=principal(request); if(!p) throw new PlatformError('Sign in required',401);
    const key=(await sql<{location_id:string}>`SELECT location_id FROM api_keys WHERE id=${id} AND organization_id=${p.orgId}`.execute(db)).rows[0]; if(!key) throw new PlatformError('API key not found',404);
    await requirePermission(db,p,'api_keys.manage',key.location_id);
    await db.transaction().execute(async trx=>{await sql`UPDATE api_keys SET revoked_at=now() WHERE id=${id}`.execute(trx); await auditAuth(trx,p,'api_key.revoke','api_key',id,key.location_id,{});}); return {ok:true};
  });
}
export { roles };
