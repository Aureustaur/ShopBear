import { createHash, createHmac, randomBytes, scrypt as nodeScrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { sql, type Kysely, type Transaction } from 'kysely';
import { PlatformError } from './platform.js';

const scrypt = promisify(nodeScrypt);
type DB = Kysely<unknown> | Transaction<unknown>;
export type Role = 'SuperAdmin' | 'Manager' | 'Tech' | 'Counter';
export type Principal = { kind: 'session' | 'api_key'; id: string; userId: string; orgId: string; locationId: string | null; authMethod: string; scopes: string[] };
export type Identity = { user: { id: string; display_name: string; email: string | null }; active_location_id: string | null; permissions: string[]; roles: string[]; auth_method: string };
export const roles: Role[] = ['SuperAdmin', 'Manager', 'Tech', 'Counter'];
const adminPermissions = new Set(['locations.write', 'settings.branding.write', 'users.manage', 'api_keys.manage', 'backups.read', 'backups.manage']);
export function secret(): string {
  const value = process.env.AUTH_SECRET;
  if (!value || Buffer.byteLength(value) < 32) throw new Error('AUTH_SECRET must be at least 32 bytes');
  return value;
}
export function lookup(kind: string, value: string): string { return createHmac('sha256', secret()).update(`${kind}:${value}`).digest('hex'); }
export function hashToken(token: string): string { return createHash('sha256').update(token).digest('hex'); }
export async function hashPassword(value: string): Promise<string> {
  const salt = randomBytes(16).toString('hex');
  const result = await scrypt(value, salt, 64) as Buffer;
  return `scrypt:${salt}:${result.toString('hex')}`;
}
export async function verifyPassword(value: string, encoded: string | null): Promise<boolean> {
  const [algorithm, salt, hash] = (encoded ?? '').split(':');
  if (algorithm !== 'scrypt' || !salt || !hash || !/^[0-9a-f]{128}$/.test(hash)) { await scrypt(value, '00000000000000000000000000000000', 64); return false; }
  const result = await scrypt(value, salt, 64) as Buffer;
  return timingSafeEqual(result, Buffer.from(hash, 'hex'));
}
export async function orgId(db: DB): Promise<string> {
  const row = (await sql<{id:string}>`SELECT id FROM organizations LIMIT 1`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Organization not set up', 503);
  return row.id;
}
export async function auditAuth(db: DB, p: Principal | null, action: string, entity: string, id: string, location: string | null, after: unknown): Promise<void> {
  const org = p?.orgId ?? await orgId(db);
  await sql`INSERT INTO audit_logs (organization_id, location_id, actor_user_id, actor_type, action, entity_type, entity_id, after)
    VALUES (${org}, ${location}, ${p?.kind === 'session' ? p.userId : null}, ${p?.kind === 'api_key' ? 'api_key' : p ? 'user' : 'system'}, ${action}, ${entity}, ${id}, ${JSON.stringify(after)}::jsonb)`.execute(db);
}
export async function authenticate(db: DB, token: string): Promise<Principal | null> {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const hash = hashToken(token);
  const s = (await sql<{id:string;user_id:string;organization_id:string;active_location_id:string|null;auth_method:string}>`
    SELECT s.id,s.user_id,u.organization_id,s.active_location_id,s.auth_method FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=${hash} AND s.revoked_at IS NULL AND s.expires_at > now() AND u.is_active`.execute(db)).rows[0];
  if (s) return {kind:'session', id:s.id, userId:s.user_id, orgId:s.organization_id, locationId:s.active_location_id, authMethod:s.auth_method, scopes:[]};
  const k = (await sql<{id:string;created_by:string;organization_id:string;location_id:string;scopes:string[]}>`
    SELECT k.id,k.created_by,k.organization_id,k.location_id,k.scopes FROM api_keys k JOIN users u ON u.id=k.created_by
    JOIN locations l ON l.id=k.location_id WHERE k.key_hash=${hash} AND k.revoked_at IS NULL AND k.expires_at > now() AND u.is_active AND l.is_active AND l.archived_at IS NULL`.execute(db)).rows[0];
  return k ? {kind:'api_key', id:k.id, userId:k.created_by, orgId:k.organization_id, locationId:k.location_id, authMethod:'api_key', scopes:k.scopes} : null;
}
export async function can(db: DB, p: Principal, permission: string, location: string | null): Promise<boolean> {
  if (p.kind === 'api_key' && (!location || p.locationId !== location || !p.scopes.includes(permission) || adminPermissions.has(permission))) return false;
  const row = (await sql<{ok:boolean}>`SELECT EXISTS (
    SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_code=ur.role_code
    JOIN users u ON u.id=ur.user_id WHERE ur.user_id=${p.userId} AND u.is_active AND rp.permission_code=${permission}
      AND (ur.role_code='SuperAdmin' OR (ur.location_id=${location}::uuid AND EXISTS (SELECT 1 FROM locations l WHERE l.id=ur.location_id AND l.is_active AND l.archived_at IS NULL)))
  ) AS ok`.execute(db)).rows[0];
  if (!row?.ok) return false;
  if (adminPermissions.has(permission) && p.authMethod !== 'password') return false;
  return true;
}
export async function requirePermission(db: DB, p: Principal | null, permission: string, location: string | null): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  if (!(await can(db,p,permission,location))) throw new PlatformError('Permission denied',403);
  return p;
}
export async function identity(db: DB, p: Principal): Promise<Identity> {
  if (p.kind !== 'session') throw new PlatformError('Session required',403);
  const user = (await sql<{id:string;display_name:string;email:string|null}>`SELECT id,display_name,email FROM users WHERE id=${p.userId}`.execute(db)).rows[0];
  if (!user) throw new PlatformError('Sign in required',401);
  const roleRows = (await sql<{role_code:string}>`SELECT role_code FROM user_roles WHERE user_id=${p.userId} AND (location_id=${p.locationId}::uuid OR role_code='SuperAdmin') ORDER BY role_code`.execute(db)).rows;
  const all = (await sql<{code:string}>`SELECT code FROM permissions ORDER BY code`.execute(db)).rows;
  const permitted = await Promise.all(all.map(async ({code}) => (await can(db,p,code,p.locationId)) ? code : null));
  return {user,active_location_id:p.locationId,permissions:permitted.filter((item): item is string => item !== null),roles:roleRows.map(r=>r.role_code),auth_method:p.authMethod};
}
export async function signIn(db: Kysely<unknown>, method: 'password'|'pin'|'badge', identifier: string, password: string, ip: string): Promise<{token:string; principal:Principal}> {
  const org = await orgId(db);
  // PINs do not identify a user until they are correct, so count failures across the organization.
  const lockKey = lookup('attempt', `${method}:${ip}`);
  const pinLockKey = method === 'pin' ? lookup('pin-attempts', org) : null;
  const result = await db.transaction().execute(async trx => {
    // Always lock the shared row first. This serializes concurrent PIN attempts across servers.
    if (pinLockKey) {
      await sql`INSERT INTO login_attempts(key) VALUES (${pinLockKey}) ON CONFLICT DO NOTHING`.execute(trx);
      const shared = (await sql<{locked:boolean}>`SELECT locked_until > clock_timestamp() AS locked FROM login_attempts WHERE key=${pinLockKey} FOR UPDATE`.execute(trx)).rows[0];
      if (shared?.locked) return null;
    }
    await sql`INSERT INTO login_attempts(key) VALUES (${lockKey}) ON CONFLICT DO NOTHING`.execute(trx);
    const lock = (await sql<{failures:number;locked:boolean}>`SELECT failures, locked_until > clock_timestamp() AS locked FROM login_attempts WHERE key=${lockKey} FOR UPDATE`.execute(trx)).rows[0];
    if (lock?.locked) return null;
    const value = method === 'password' ? identifier.trim().toLowerCase() : lookup(method, identifier);
    const user = (await sql<{id:string;organization_id:string;password_hash:string|null;pin_hash:string|null;default_location_id:string|null}>`
      SELECT id,organization_id,password_hash,pin_hash,default_location_id FROM users WHERE organization_id=${org} AND is_active AND
      (${method}='password' AND email=${value}::citext OR ${method}='pin' AND pin_lookup_hash=${value} OR ${method}='badge' AND badge_lookup_hash=${value})`.execute(trx)).rows[0];
    const verified = method === 'badge' ? !!user : await verifyPassword(method === 'password' ? password : identifier, method === 'password' ? user?.password_hash ?? null : user?.pin_hash ?? null);
    if (!user || !verified) {
      await sql`UPDATE login_attempts SET failures=CASE WHEN locked_until <= clock_timestamp() THEN 1 ELSE failures+1 END,
        locked_until=CASE WHEN (CASE WHEN locked_until <= clock_timestamp() THEN 1 ELSE failures+1 END) >= 5 THEN clock_timestamp()+interval '15 minutes' ELSE NULL END, updated_at=clock_timestamp() WHERE key=${lockKey}`.execute(trx);
      if (pinLockKey) {
        // Keep timestamps across successful PINs and count failures in the last 15 minutes.
        // The shared row remains locked until the count and lockout are committed.
        await sql`DELETE FROM pin_failures WHERE lock_key=${pinLockKey} AND failed_at <= clock_timestamp()-interval '15 minutes'`.execute(trx);
        await sql`INSERT INTO pin_failures (lock_key) VALUES (${pinLockKey})`.execute(trx);
        await sql`UPDATE login_attempts SET
          failures=(SELECT count(*)::integer FROM pin_failures WHERE lock_key=${pinLockKey}),
          locked_until=CASE WHEN (SELECT count(*) FROM pin_failures WHERE lock_key=${pinLockKey}) >= 5 THEN clock_timestamp()+interval '15 minutes' ELSE NULL END,
          updated_at=clock_timestamp() WHERE key=${pinLockKey}`.execute(trx);
      }
      return null;
    }
    await sql`UPDATE login_attempts SET failures=0,locked_until=NULL,updated_at=now() WHERE key=${lockKey}`.execute(trx);
    let location = user.default_location_id;
    if (location) {
      const has = (await sql<{ok:boolean}>`SELECT EXISTS(SELECT 1 FROM locations l JOIN user_roles r ON r.user_id=${user.id} AND (r.location_id=l.id OR r.role_code='SuperAdmin') WHERE l.id=${location} AND l.is_active AND l.archived_at IS NULL) AS ok`.execute(trx)).rows[0]?.ok;
      if (!has) location = null;
    }
    if (!location) location = (await sql<{id:string}>`SELECT l.id FROM locations l JOIN user_roles r ON r.user_id=${user.id} AND (r.location_id=l.id OR r.role_code='SuperAdmin') WHERE l.is_active AND l.archived_at IS NULL ORDER BY l.created_at LIMIT 1`.execute(trx)).rows[0]?.id ?? null;
    const token = randomBytes(32).toString('base64url');
    const session = (await sql<{id:string}>`INSERT INTO sessions(user_id,active_location_id,token_hash,auth_method,expires_at) VALUES (${user.id},${location},${hashToken(token)},${method},now()+interval '12 hours') RETURNING id`.execute(trx)).rows[0];
    if (!session) throw new Error('Session creation failed');
    const principal:Principal={kind:'session',id:session.id,userId:user.id,orgId:org,locationId:location,authMethod:method,scopes:[]};
    await auditAuth(trx,principal,'auth.login','user',user.id,location,{method});
    return {token,principal};
  });
  if (!result) throw new PlatformError('Invalid credentials or sign-in temporarily locked', 401);
  return result;
}
export async function switchLocation(db: Kysely<unknown>, p: Principal, location: string): Promise<Principal> {
  if (p.kind !== 'session') throw new PlatformError('Session required',403);
  if (!await can(db,p,'locations.read',location)) throw new PlatformError('Permission denied',403);
  const updated = await sql`UPDATE sessions SET active_location_id=${location} WHERE id=${p.id} AND revoked_at IS NULL AND expires_at > now() RETURNING id`.execute(db);
  if (!updated.rows.length) throw new PlatformError('Sign in required',401);
  return {...p,locationId:location};
}
