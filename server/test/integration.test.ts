import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InjectOptions } from 'light-my-request';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/database.js';
import { migrate } from '../src/migrations.js';
import { seed } from '../src/seed.js';
import { allocateSequence } from '../src/platform.js';
import { createFirstAdmin } from '../src/first-admin.js';
import { authenticate, can, lookup, type Principal } from '../src/auth.js';

// This test creates and removes extensions. Never point it at a real shop database.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated empty database ending in _test');
const parsedUrl = new URL(testUrl);
if (!decodeURIComponent(parsedUrl.pathname.slice(1)).endsWith('_test')) {
  throw new Error('The test database name must end in _test');
}
if (process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must not equal DATABASE_URL');
}

let db: Kysely<unknown>;
let migrated = false;

describe('migration and health integration', () => {
  beforeAll(async () => {
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    db = createDatabase(testUrl);
    const existing = await sql<{ has_extensions: boolean; migration_table: string | null }>`
      SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname IN ('citext', 'pg_trgm')) AS has_extensions,
        to_regclass('kysely_migration')::text AS migration_table
    `.execute(db);
    const state = existing.rows[0];
    if (!state || state.has_extensions) {
      throw new Error('Test database must not contain citext or pg_trgm');
    }
    if (state.migration_table) {
      const migrations = await sql<{ count: string }>`SELECT count(*)::text AS count FROM kysely_migration`.execute(db);
      if (migrations.rows[0]?.count !== '0') {
        throw new Error('Test database must not have applied migrations');
      }
    }
  });

  afterAll(async () => {
    if (db) {
      try {
        if (migrated) { for (let i = 0; i < 42; i++) await migrate(db, 'down'); }
      } finally {
        await db.destroy();
      }
    }
  });

  it('migrates up and down and serves documented health endpoints', async () => {
    await migrate(db, 'up');
    migrated = true;
    const extensions = await sql<{ extname: string }>`
      SELECT extname FROM pg_extension WHERE extname IN ('citext', 'pg_trgm') ORDER BY extname
    `.execute(db);
    expect(extensions.rows.map((row) => row.extname)).toEqual(['citext', 'pg_trgm']);

    const app = await buildApp(db);
    try {
      const health = await app.inject({ method: 'GET', url: '/api/v1/health' });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ status: 'ok', database: 'connected' });
      const openapi = await app.inject({ method: 'GET', url: '/api/v1/openapi.json' });
      expect(openapi.statusCode).toBe(200);
      expect(openapi.json().paths).toHaveProperty('/api/v1/health');
      const docs = await app.inject({ method: 'GET', url: '/api/v1/docs/' });
      expect(docs.statusCode).toBe(200);

      await seed(db);
      await seed(db);
      await createFirstAdmin(db, 'Admin', 'admin@example.test', 'secure-password-123');
      const forbidden = await app.inject({ method: 'GET', url: '/api/v1/settings/branding' });
      expect(forbidden.statusCode).toBe(401);
      const signedIn = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'admin@example.test', password: 'secure-password-123' } });
      expect(signedIn.statusCode).toBe(200);
      const cookie = String(signedIn.headers['set-cookie']).split(';')[0];
      const auth = { origin: 'http://localhost:80', cookie };
      const inject = (options: InjectOptions) => app.inject({ ...options, headers: { ...options.headers, ...auth } });
      const orgs = await sql<{ count: string }>`SELECT count(*)::text AS count FROM organizations`.execute(db);
      expect(orgs.rows[0]?.count).toBe('1');
      const initial = await inject({ method: 'GET', url: '/api/v1/branding' });
      expect(initial.statusCode).toBe(200);
      expect(initial.json().brand_name).toBe('ShopBear');
      expect((await inject({ method: 'GET', url: initial.json().logo_url })).statusCode).toBe(200);
      const rawToken = cookie?.slice('shopbear_session='.length) ?? '';
      const stored = (await sql<{token_hash:string}>`SELECT token_hash FROM sessions LIMIT 1`.execute(db)).rows[0];
      expect(stored?.token_hash).not.toBe(rawToken);
      expect(stored?.token_hash).toHaveLength(64);
      expect((await app.inject({ method: 'PUT', url: '/api/v1/settings/branding', headers: { cookie, origin: 'http://evil.test' }, payload: { location_id: null, brand_name: 'bad' } })).statusCode).toBe(403);
      const privateFields = {
        legal_name: 'Private legal name', receipt_header: 'Private receipt header', receipt_footer: 'Private receipt footer',
        invoice_header: 'Private invoice header', invoice_footer: 'Private invoice footer', email_footer: 'Private email footer',
        support_email: 'private@example.test', support_phone: '12345', website: 'https://example.test', tax_id: 'Private tax ID',
      };
      const savedSettings = await inject({ method: 'PUT', url: '/api/v1/settings/branding', payload: { location_id: null, ...privateFields } });
      expect(savedSettings.statusCode).toBe(200);
      expect(savedSettings.json()).toMatchObject(privateFields);
      const publicKeys = ['brand_name', 'favicon_asset_id', 'primary', 'primary_foreground', 'accent', 'background', 'surface', 'text', 'muted', 'success', 'warning', 'danger', 'logo_url'].sort();
      const publicBranding = await inject({ method: 'GET', url: '/api/v1/branding' });
      expect(publicBranding.statusCode).toBe(200);
      expect(Object.keys(publicBranding.json()).sort()).toEqual(publicKeys);
      expect(publicBranding.json()).toMatchObject({ brand_name: 'ShopBear', primary: initial.json().primary, logo_url: initial.json().logo_url });
      const settings = await inject({ method: 'GET', url: '/api/v1/settings/branding' });
      expect(settings.statusCode).toBe(200);
      expect(settings.json()).toMatchObject({ ...privateFields, brand_name: 'ShopBear', logo_url: initial.json().logo_url });
      const create = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Second', code: 'SECOND', timezone: 'UTC' } });
      expect(create.statusCode).toBe(201);
      const locationId: string = create.json().id;
      expect((await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Duplicate', code: 'SECOND' } })).statusCode).toBe(409);
      expect((await inject({ method: 'PUT', url: '/api/v1/settings/branding', payload: { location_id: locationId, primary: 'blue' } })).statusCode).toBe(400);
      const firstLocation = signedIn.json().active_location_id as string;
      expect(signedIn.json()).toMatchObject({user:{display_name:'Admin',email:'admin@example.test'},auth_method:'password',active_location_id:firstLocation});
      expect((await inject({method:'POST',url:'/api/v1/auth/location',payload:{location_id:locationId}})).json().active_location_id).toBe(locationId);
      expect((await inject({method:'GET',url:'/api/v1/auth/me'})).json().active_location_id).toBe(locationId);
      expect((await inject({method:'POST',url:'/api/v1/auth/location',payload:{location_id:firstLocation}})).statusCode).toBe(200);
      expect((await app.inject({method:'POST',url:'/api/v1/auth/logout',headers:{authorization:`Bearer ${rawToken}`}})).statusCode).toBe(403);
      expect((await app.inject({method:'POST',url:'/api/v1/auth/logout',headers:{authorization:`Bearer ${rawToken}`,cookie,origin:'http://localhost:80'}})).statusCode).toBe(400);
      expect((await app.inject({method:'POST',url:'/api/v1/auth/logout',headers:{authorization:`Bearer ${'a'.repeat(43)}`,cookie}})).statusCode).toBe(400);
      expect((await app.inject({method:'GET',url:'/api/v1/branding/events'})).statusCode).toBe(401);
      await app.listen({host:'127.0.0.1',port:0});
      const address = app.server.address();
      if (!address || typeof address === 'string') throw new Error('No test server address');
      const streamAbort = new AbortController();
      try {
        const stream = await fetch(`http://127.0.0.1:${address.port}/api/v1/branding/events`, {headers:{cookie:cookie ?? ''},signal:streamAbort.signal});
        expect(stream.status).toBe(200);
        expect(stream.headers.get('content-type')).toContain('text/event-stream');
        const reader=stream.body?.getReader();
        if (!reader) throw new Error('No stream');
        const first=await reader.read();
        expect(new TextDecoder().decode(first.value)).toContain('connected');
        expect((await inject({method:'PUT',url:'/api/v1/settings/branding',payload:{location_id:firstLocation,brand_name:'Streaming'}})).statusCode).toBe(200);
        const event=await Promise.race([reader.read(),new Promise<never>((_,reject)=>setTimeout(()=>reject(new Error('No branding event')),2000))]);
        expect(new TextDecoder().decode(event.value)).toContain('branding.updated');
      } finally { streamAbort.abort(); }
      for (const role of ['Manager', 'Tech', 'Counter'] as const) {
        const user = await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: role, email: `${role.toLowerCase()}@example.test`, password: 'password-123456', role, location_id: firstLocation } });
        expect(user.statusCode).toBe(201);
        const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: `${role.toLowerCase()}@example.test`, password: 'password-123456' } });
        expect(login.statusCode).toBe(200);
        const userCookie = String(login.headers['set-cookie']).split(';')[0];
        const token = userCookie?.slice('shopbear_session='.length) ?? '';
        const p = await authenticate(db, token) as Principal;
        for (const permission of ['locations.read','locations.write','settings.branding.read','settings.branding.write','users.manage','api_keys.manage','view_all_locations']) {
          const expected = role === 'Manager' ? permission !== 'view_all_locations' : permission === 'locations.read';
          expect(await can(db, p, permission, firstLocation), `${role}:${permission}`).toBe(expected);
          expect(await can(db, p, permission, locationId), `${role}:${permission}:other`).toBe(false);
        }
        expect((await app.inject({method:'GET',url:`/api/v1/locations/${locationId}`,headers:{cookie:userCookie}})).statusCode).toBe(403);
        expect((await app.inject({method:'POST',url:'/api/v1/auth/location',headers:{cookie:userCookie,origin:'http://localhost:80'},payload:{location_id:locationId}})).statusCode).toBe(403);
        expect((await app.inject({method:'GET',url:`/api/v1/settings/branding?location_id=${locationId}`,headers:{cookie:userCookie}})).statusCode).toBe(403);
        if (role === 'Manager') {
          expect((await app.inject({method:'GET',url:`/api/v1/settings/branding?location_id=${firstLocation}`,headers:{cookie:userCookie}})).statusCode).toBe(200);
          expect((await app.inject({method:'POST',url:'/api/v1/users',headers:{cookie:userCookie,origin:'http://localhost:80'},payload:{display_name:'Escalation',email:'escalate@example.test',password:'password-123456',role:'SuperAdmin',location_id:null}})).statusCode).toBe(403);
          expect((await inject({method:'POST',url:`/api/v1/users/${user.json().id}/pin`,payload:{pin:'5678'}})).statusCode).toBe(200);
          const managerPin = await app.inject({method:'POST',url:'/api/v1/auth/pin',headers:{origin:'http://localhost:80'},payload:{pin:'5678'}});
          expect(managerPin.statusCode).toBe(200);
          const managerPinCookie=String(managerPin.headers['set-cookie']).split(';')[0];
          expect((await app.inject({method:'PUT',url:'/api/v1/settings/branding',headers:{cookie:managerPinCookie,origin:'http://localhost:80'},payload:{location_id:firstLocation,brand_name:'denied'}})).statusCode).toBe(403);
          expect((await app.inject({method:'POST',url:'/api/v1/users',headers:{cookie:managerPinCookie,origin:'http://localhost:80'},payload:{display_name:'Denied',email:'denied@example.test',password:'password-123456',role:'Tech',location_id:firstLocation}})).statusCode).toBe(403);
          expect((await inject({method:'POST',url:`/api/v1/users/${user.json().id}/pin`,payload:{pin:'2468'}})).statusCode).toBe(200);
          expect((await app.inject({method:'GET',url:'/api/v1/auth/me',headers:{cookie:managerPinCookie}})).statusCode).toBe(401);
          expect((await inject({method:'POST',url:`/api/v1/users/${user.json().id}/badge`,payload:{badge:'badge-secret-987'}})).statusCode).toBe(200);
          const badgeLogin=await app.inject({method:'POST',url:'/api/v1/auth/badge',headers:{origin:'http://localhost:80'},payload:{badge:'badge-secret-987'}});
          expect(badgeLogin.statusCode).toBe(200);
          expect(badgeLogin.json()).toMatchObject({user:{id:user.json().id},auth_method:'badge'});
          const badgeCookie=String(badgeLogin.headers['set-cookie']).split(';')[0];
          const logout=await app.inject({method:'POST',url:'/api/v1/auth/logout',headers:{cookie:badgeCookie,origin:'http://localhost:80'}});
          expect(logout.json()).toEqual({ok:true});
          expect(String(logout.headers['set-cookie'])).toContain('Max-Age=0');
          expect((await app.inject({method:'GET',url:'/api/v1/auth/me',headers:{cookie:badgeCookie}})).statusCode).toBe(401);
        }
        if (role === 'Tech') {
          expect((await inject({method:'POST',url:`/api/v1/users/${user.json().id}/pin`,payload:{pin:'1234'}})).statusCode).toBe(200);
          for(let i=0;i<5;i++) expect((await app.inject({method:'POST',url:'/api/v1/auth/pin',headers:{origin:'http://localhost:80'},payload:{pin:'9999'}})).statusCode).toBe(401);
          expect((await app.inject({method:'POST',url:'/api/v1/auth/pin',headers:{origin:'http://localhost:80'},payload:{pin:'1234'}})).statusCode).toBe(401);
          await sql`UPDATE login_attempts SET locked_until=now()-interval '1 second' WHERE locked_until IS NOT NULL`.execute(db);
          await sql`UPDATE pin_failures SET failed_at=now()-interval '16 minutes'`.execute(db);
          const pinLogin=await app.inject({method:'POST',url:'/api/v1/auth/pin',headers:{origin:'http://localhost:80'},payload:{pin:'1234'}});
          expect(pinLogin.statusCode).toBe(200);
          const pinCookie=String(pinLogin.headers['set-cookie']).split(';')[0];
          expect((await app.inject({method:'PUT',url:'/api/v1/settings/branding',headers:{cookie:pinCookie,origin:'http://localhost:80'},payload:{location_id:firstLocation,brand_name:'bad'}})).statusCode).toBe(403);

          const pinAt = (ip: string, pin: string) => app.inject({method:'POST',url:'/api/v1/auth/pin',remoteAddress:ip,headers:{origin:'http://localhost:80'},payload:{pin}});
          const organization = (await sql<{id:string}>`SELECT id FROM organizations`.execute(db)).rows[0];
          if (!organization) throw new Error('No organization');
          const sharedPinKey = lookup('pin-attempts', organization.id);
          for (let i = 1; i <= 4; i++) expect((await pinAt(`192.0.2.${i}`, '9999')).statusCode).toBe(401);
          // A valid PIN from another address must not clear the shared failure budget.
          expect((await pinAt('192.0.2.10', '1234')).statusCode).toBe(200);
          expect((await pinAt('192.0.2.5', '9999')).statusCode).toBe(401);
          expect((await pinAt('192.0.2.11', '1234')).statusCode).toBe(401);
          const shared = (await sql<{failures:number;locked:boolean}>`SELECT failures, locked_until > now() AS locked FROM login_attempts WHERE key=${sharedPinKey}`.execute(db)).rows[0];
          expect(shared).toEqual({failures:5,locked:true});
          expect((await app.inject({method:'POST',url:'/api/v1/auth/login',remoteAddress:'192.0.2.11',headers:{origin:'http://localhost:80'},payload:{email:'tech@example.test',password:'password-123456'}})).statusCode).toBe(200);
          await sql`UPDATE login_attempts SET locked_until=now()-interval '1 second' WHERE key=${sharedPinKey}`.execute(db);
          await sql`UPDATE pin_failures SET failed_at=now()-interval '16 minutes' WHERE lock_key=${sharedPinKey}`.execute(db);
          expect((await pinAt('192.0.2.12', '1234')).statusCode).toBe(200);

          const concurrent = await Promise.all(Array.from({length:5}, (_, i) => pinAt(`198.51.100.${i + 1}`, '9999')));
          expect(concurrent.map(response => response.statusCode)).toEqual([401,401,401,401,401]);
          const concurrentLock = (await sql<{failures:number;locked:boolean}>`SELECT failures, locked_until > now() AS locked FROM login_attempts WHERE key=${sharedPinKey}`.execute(db)).rows[0];
          expect(concurrentLock).toEqual({failures:5,locked:true});
          expect((await pinAt('198.51.100.10', '1234')).statusCode).toBe(401);
          await sql`UPDATE login_attempts SET locked_until=now()-interval '1 second' WHERE key=${sharedPinKey}`.execute(db);
          await sql`UPDATE pin_failures SET failed_at=now()-interval '16 minutes' WHERE lock_key=${sharedPinKey}`.execute(db);
          expect((await pinAt('198.51.100.11', '1234')).statusCode).toBe(200);

          // The old window started over 15 minutes ago, but recent failures still count.
          await sql`UPDATE login_attempts SET failures=4, locked_until=NULL, updated_at=now()-interval '15 minutes 10 seconds' WHERE key=${sharedPinKey}`.execute(db);
          await sql`INSERT INTO pin_failures(lock_key, failed_at) VALUES
            (${sharedPinKey}, now()-interval '15 minutes 10 seconds'),
            (${sharedPinKey}, now()-interval '14 minutes 50 seconds'),
            (${sharedPinKey}, now()-interval '14 minutes 45 seconds'),
            (${sharedPinKey}, now()-interval '1 minute')`.execute(db);
          expect((await pinAt('203.0.113.1', '9999')).statusCode).toBe(401);
          const beforeThreshold = (await sql<{failures:number;locked:boolean}>`SELECT failures, coalesce(locked_until > now(), false) AS locked FROM login_attempts WHERE key=${sharedPinKey}`.execute(db)).rows[0];
          expect(beforeThreshold).toEqual({failures:4,locked:false});
          expect((await pinAt('203.0.113.2', '1234')).statusCode).toBe(200);
          expect((await pinAt('203.0.113.3', '9999')).statusCode).toBe(401);
          const rollingLock = (await sql<{failures:number;locked:boolean}>`SELECT failures, locked_until > now() AS locked FROM login_attempts WHERE key=${sharedPinKey}`.execute(db)).rows[0];
          expect(rollingLock).toEqual({failures:5,locked:true});
          expect((await pinAt('203.0.113.4', '1234')).statusCode).toBe(401);
          await sql`UPDATE sessions SET expires_at=now()-interval '1 second' WHERE token_hash=${stored?.token_hash}`.execute(db);
          expect((await app.inject({method:'GET',url:'/api/v1/auth/me',headers:{cookie}})).statusCode).toBe(401);
          await sql`UPDATE sessions SET expires_at=now()+interval '1 hour' WHERE token_hash=${stored?.token_hash}`.execute(db);
        }
      }
      // Customer lookup is company-wide, but writes and attachments use the home location.
      const techLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'tech@example.test', password: 'password-123456' } });
      expect(techLogin.statusCode).toBe(200);
      const techCookie = String(techLogin.headers['set-cookie']).split(';')[0];
      const techInject = (options: InjectOptions) => app.inject({ ...options, headers: { ...options.headers, origin: 'http://localhost:80', cookie: techCookie } });
      const createCustomer = (home: string, name: string) => inject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: home, type: 'individual', display_name: name, email: `${name.toLowerCase()}@example.test`, phone: '555-0100', notes: 'Customer note', tax_exempt: false } });
      const localCustomer = await createCustomer(firstLocation, 'Localcustomer');
      const remoteCustomer = await createCustomer(locationId, 'Remotecustomer');
      expect(localCustomer.statusCode).toBe(201);
      expect(remoteCustomer.statusCode).toBe(201);
      const customerId: string = localCustomer.json().id;
      const remoteCustomerId: string = remoteCustomer.json().id;
      const locationsUrl = '/api/v1/customers/locations';
      expect((await app.inject({ method: 'GET', url: locationsUrl })).statusCode).toBe(401);
      const firstName = (await sql<{name:string}>`SELECT name FROM locations WHERE id=${firstLocation}`.execute(db)).rows[0]?.name;
      if (!firstName) throw new Error('Missing first location');
      const customerLocations = await techInject({ method: 'GET', url: locationsUrl });
      expect(customerLocations.statusCode).toBe(200);
      expect(customerLocations.json()).toEqual(expect.arrayContaining([{ id: firstLocation, name: firstName }, { id: locationId, name: 'Second' }]));
      for (const row of customerLocations.json() as Record<string, unknown>[]) expect(Object.keys(row).sort()).toEqual(['id', 'name']);
      expect((await app.inject({ method: 'GET', url: '/api/v1/openapi.json' })).json().paths).toHaveProperty(locationsUrl);
      const localDetails = await techInject({ method: 'GET', url: `/api/v1/customers/${customerId}` });
      const remoteDetails = await techInject({ method: 'GET', url: `/api/v1/customers/${remoteCustomerId}` });
      expect(localDetails.json()).toMatchObject({ can_write: true, can_read_attachments: true, can_write_attachments: true });
      expect(remoteDetails.json()).toMatchObject({ can_write: false, can_read_attachments: false, can_write_attachments: false });
      await sql`DELETE FROM role_permissions WHERE role_code='Tech' AND permission_code IN ('customers.write','attachments.read')`.execute(db);
      try {
        expect((await techInject({ method: 'GET', url: `/api/v1/customers/${customerId}` })).json()).toMatchObject({ can_write: false, can_read_attachments: false, can_write_attachments: true });
        await sql`DELETE FROM role_permissions WHERE role_code='Tech' AND permission_code='customers.read'`.execute(db);
        expect((await techInject({ method: 'GET', url: locationsUrl })).statusCode).toBe(403);
      } finally {
        await sql`INSERT INTO role_permissions(role_code,permission_code) VALUES ('Tech','customers.write'),('Tech','attachments.read'),('Tech','customers.read') ON CONFLICT DO NOTHING`.execute(db);
      }
      const inactiveLocation = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Inactive customer home', code: 'INACTIVE-CUSTOMER', timezone: 'UTC' } });
      const archivedLocation = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Archived customer home', code: 'ARCHIVED-CUSTOMER', timezone: 'UTC' } });
      const emptyLocation = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Only archived customers', code: 'EMPTY-CUSTOMER', timezone: 'UTC' } });
      expect([inactiveLocation.statusCode, archivedLocation.statusCode, emptyLocation.statusCode]).toEqual([201,201,201]);
      const inactiveId: string = inactiveLocation.json().id, archivedId: string = archivedLocation.json().id, emptyId: string = emptyLocation.json().id;
      expect((await createCustomer(inactiveId, 'Inactivehome')).statusCode).toBe(201);
      expect((await createCustomer(archivedId, 'Archivedhome')).statusCode).toBe(201);
      const onlyArchived = await createCustomer(emptyId, 'Onlyarchived');
      expect(onlyArchived.statusCode).toBe(201);
      expect((await inject({ method: 'DELETE', url: `/api/v1/customers/${onlyArchived.json().id}` })).statusCode).toBe(200);
      expect((await inject({ method: 'PUT', url: `/api/v1/locations/${inactiveId}`, payload: { is_active: false } })).statusCode).toBe(200);
      expect((await inject({ method: 'DELETE', url: `/api/v1/locations/${archivedId}` })).statusCode).toBe(200);
      const historicalLocations = await techInject({ method: 'GET', url: locationsUrl });
      expect(historicalLocations.statusCode).toBe(200);
      expect(historicalLocations.json()).toEqual(expect.arrayContaining([{ id: inactiveId, name: 'Inactive customer home' }, { id: archivedId, name: 'Archived customer home' }]));
      expect(historicalLocations.json()).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: emptyId })]));
      const companySearch = await techInject({ method: 'GET', url: '/api/v1/customers?search=customer' });
      expect(companySearch.statusCode).toBe(200);
      expect(companySearch.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: customerId }), expect.objectContaining({ id: remoteCustomerId })]));
      const filteredSearch = await techInject({ method: 'GET', url: `/api/v1/customers?search=customer&location_id=${locationId}` });
      expect(filteredSearch.statusCode).toBe(200);
      expect(filteredSearch.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: remoteCustomerId })]));
      expect(filteredSearch.json()).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: customerId })]));
      expect((await techInject({ method: 'GET', url: `/api/v1/customers/${remoteCustomerId}` })).statusCode).toBe(200);
      expect((await techInject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: locationId, type: 'individual', display_name: 'Denied' } })).statusCode).toBe(403);
      expect((await techInject({ method: 'PUT', url: `/api/v1/customers/${remoteCustomerId}`, payload: { display_name: 'Denied' } })).statusCode).toBe(403);
      expect((await techInject({ method: 'DELETE', url: `/api/v1/customers/${remoteCustomerId}` })).statusCode).toBe(403);
      const customerEdit = await techInject({ method: 'PUT', url: `/api/v1/customers/${customerId}`, payload: { phone: '555-0199', notes: 'Updated note' } });
      expect(customerEdit.statusCode).toBe(200);
      expect(customerEdit.json()).toMatchObject({ id: customerId, phone: '555-0199', notes: 'Updated note' });

      // PostgreSQL date values must remain calendar dates in any server time zone.
      const previousTz = process.env.TZ;
      process.env.TZ = 'Asia/Tokyo';
      try {
        const datedCustomer = await inject({ method: 'POST', url: '/api/v1/customers', payload: {
          location_id: firstLocation, type: 'individual', display_name: 'Date regression', resale_cert_expires_at: '2026-12-23',
        } });
        expect(datedCustomer.statusCode).toBe(201);
        expect(datedCustomer.json().resale_cert_expires_at).toBe('2026-12-23');
        const datedId: string = datedCustomer.json().id;
        const updatedCustomer = await inject({ method: 'PUT', url: `/api/v1/customers/${datedId}`, payload: { resale_cert_expires_at: '2027-01-02' } });
        expect(updatedCustomer.statusCode).toBe(200);
        expect(updatedCustomer.json().resale_cert_expires_at).toBe('2027-01-02');
        const readCustomer = await inject({ method: 'GET', url: `/api/v1/customers/${datedId}` });
        expect(readCustomer.statusCode).toBe(200);
        expect(readCustomer.json().resale_cert_expires_at).toBe('2027-01-02');
        const listedCustomers = await inject({ method: 'GET', url: '/api/v1/customers?search=Date%20regression' });
        expect(listedCustomers.statusCode).toBe(200);
        expect(listedCustomers.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: datedId, resale_cert_expires_at: '2027-01-02' })]));
        const datedAsset = await inject({ method: 'POST', url: `/api/v1/customers/${datedId}/assets`, payload: { asset_type: 'date test', purchase_date: '2026-12-23' } });
        expect(datedAsset.statusCode).toBe(201);
        expect(datedAsset.json().purchase_date).toBe('2026-12-23');
        const datedAssetId: string = datedAsset.json().id;
        const updatedAsset = await inject({ method: 'PUT', url: `/api/v1/assets/${datedAssetId}`, payload: { purchase_date: '2027-01-02' } });
        expect(updatedAsset.statusCode).toBe(200);
        expect(updatedAsset.json().purchase_date).toBe('2027-01-02');
        const readAsset = await inject({ method: 'GET', url: `/api/v1/assets/${datedAssetId}` });
        expect(readAsset.statusCode).toBe(200);
        expect(readAsset.json().purchase_date).toBe('2027-01-02');
        const listedAssets = await inject({ method: 'GET', url: `/api/v1/customers/${datedId}/assets` });
        expect(listedAssets.statusCode).toBe(200);
        expect(listedAssets.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: datedAssetId, purchase_date: '2027-01-02' })]));
      } finally {
        if (previousTz === undefined) delete process.env.TZ;
        else process.env.TZ = previousTz;
      }

      const assetInput = { asset_type: 'tool', make: 'Acme', model: 'One', serial_number: 'SERIAL-1', notes: 'Asset note' };
      const asset = await techInject({ method: 'POST', url: `/api/v1/customers/${customerId}/assets`, payload: assetInput });
      expect(asset.statusCode).toBe(201);
      const assetId: string = asset.json().id;
      expect((await techInject({ method: 'GET', url: `/api/v1/customers/${customerId}/assets` })).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: assetId })]));
      expect((await techInject({ method: 'POST', url: `/api/v1/customers/${customerId}/assets`, payload: assetInput })).statusCode).toBe(409);
      expect((await techInject({ method: 'POST', url: `/api/v1/customers/${customerId}/assets`, payload: { ...assetInput, asset_type: 'vehicle' } })).statusCode).toBe(201);
      const remoteAsset = await inject({ method: 'POST', url: `/api/v1/customers/${remoteCustomerId}/assets`, payload: assetInput });
      expect(remoteAsset.statusCode).toBe(201);
      expect((await techInject({ method: 'GET', url: `/api/v1/assets/${remoteAsset.json().id}` })).statusCode).toBe(200);
      expect((await techInject({ method: 'PUT', url: `/api/v1/assets/${remoteAsset.json().id}`, payload: { model: 'Denied' } })).statusCode).toBe(403);
      expect((await techInject({ method: 'DELETE', url: `/api/v1/assets/${remoteAsset.json().id}` })).statusCode).toBe(403);
      expect((await techInject({ method: 'POST', url: `/api/v1/customers/${customerId}/assets`, payload: { ...assetInput, serial_number: null } })).statusCode).toBe(201);
      expect((await techInject({ method: 'POST', url: `/api/v1/customers/${customerId}/assets`, payload: { ...assetInput, serial_number: null } })).statusCode).toBe(201);
      expect((await techInject({ method: 'POST', url: `/api/v1/customers/${remoteCustomerId}/assets`, payload: assetInput })).statusCode).toBe(403);
      const editedAsset = await techInject({ method: 'PUT', url: `/api/v1/assets/${assetId}`, payload: { model: 'Two', vin: 'VIN-1' } });
      expect(editedAsset.statusCode).toBe(200);
      expect((await techInject({ method: 'GET', url: `/api/v1/assets/${assetId}` })).json()).toMatchObject({ id: assetId, model: 'Two', vin: 'VIN-1' });

      const image = { filename: 'photo.png', mime_type: 'image/png', data_base64: 'iVBORw0KGgo=', caption: 'Customer photo' };

      // Hold a move after it locks the customer, then start a delete and wait until
      // it is blocked by that move. The former attachment-first order deadlocks
      // when the move is released and tries to lock the attachment.
      await sql`
        CREATE FUNCTION test_pause_customer_move() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(918374621);
          RETURN NEW;
        END $$;
        CREATE TRIGGER test_pause_customer_move BEFORE UPDATE OF location_id ON customers
          FOR EACH ROW EXECUTE FUNCTION test_pause_customer_move();
      `.execute(db);
      try {
        for (const kind of ['customer', 'asset'] as const) {
          const created = await createCustomer(firstLocation, `Lock ${kind}`);
          expect(created.statusCode).toBe(201);
          const movingId: string = created.json().id;
          const createdAsset = await inject({ method: 'POST', url: `/api/v1/customers/${movingId}/assets`, payload: { asset_type: 'lock test' } });
          expect(createdAsset.statusCode).toBe(201);
          const movingAssetId: string = createdAsset.json().id;
          const endpoint = kind === 'customer' ? `/api/v1/customers/${movingId}/attachments` : `/api/v1/assets/${movingAssetId}/attachments`;
          const deleting = await inject({ method: 'POST', url: endpoint, payload: image });
          const retained = await inject({ method: 'POST', url: endpoint, payload: image });
          expect(deleting.statusCode).toBe(201);
          expect(retained.statusCode).toBe(201);
          const deletingId: string = deleting.json().id;
          const retainedId: string = retained.json().id;

          let releaseGate: () => void = () => {};
          let gateStarted: (pid: number) => void = () => {};
          const gateReady = new Promise<number>(resolve => { gateStarted = resolve; });
          const gateRelease = new Promise<void>(resolve => { releaseGate = resolve; });
          const gate = db.transaction().execute(async trx => {
            await sql`SELECT pg_advisory_xact_lock(918374621)`.execute(trx);
            const pid = (await sql<{pid:number}>`SELECT pg_backend_pid() AS pid`.execute(trx)).rows[0]?.pid;
            if (!pid) throw new Error('Missing gate backend');
            gateStarted(pid);
            await gateRelease;
          });
          const waitForBlocked = async (blocker: number, exclude: number[] = [], alternate: number | null = null): Promise<number> => {
            const deadline = Date.now() + 3000;
            while (Date.now() < deadline) {
              const row = (await sql<{pid:number}>`SELECT pid FROM pg_stat_activity
                WHERE datname = current_database()
                AND (${blocker} = ANY(pg_blocking_pids(pid)) OR ${alternate}::integer = ANY(pg_blocking_pids(pid)))
                AND NOT (pid = ANY(${exclude}::integer[])) LIMIT 1`.execute(db)).rows[0];
              if (row) return row.pid;
              await new Promise(resolve => setTimeout(resolve, 10));
            }
            throw new Error(`Expected a database operation to wait for backend ${blocker}`);
          };
          let move: ReturnType<typeof inject> | undefined;
          let remove: ReturnType<typeof inject> | undefined;
          let oldLocationRemove: ReturnType<typeof inject> | undefined;
          let oldLocationRead: ReturnType<typeof inject> | undefined;
          try {
            const gatePid = await gateReady;
            move = inject({ method: 'PUT', url: `/api/v1/customers/${movingId}`, payload: { location_id: locationId } });
            const movePid = await waitForBlocked(gatePid);
            remove = inject({ method: 'DELETE', url: `/api/v1/attachments/${deletingId}` });
            const removePid = await waitForBlocked(movePid);
            oldLocationRemove = techInject({ method: 'DELETE', url: `/api/v1/attachments/${retainedId}` });
            const oldRemovePid = await waitForBlocked(movePid, [removePid], removePid);
            oldLocationRead = techInject({ method: 'GET', url: `/api/v1/attachments/${retainedId}/content` });
            // The read must wait for the move, not return image data using the old location.
            await waitForBlocked(movePid, [removePid, oldRemovePid], oldRemovePid);
          } finally {
            releaseGate();
            await gate;
            await Promise.allSettled([move, remove, oldLocationRemove, oldLocationRead].filter(item => item !== undefined));
          }
          if (!move || !remove || !oldLocationRemove || !oldLocationRead) throw new Error('Concurrent requests did not start');
          const [moved, removed, oldLocationDenied, oldReadDenied] = await Promise.all([move, remove, oldLocationRemove, oldLocationRead]);
          expect(moved.statusCode).toBe(200);
          expect(removed.statusCode).toBe(200);
          expect(oldLocationDenied.statusCode).toBe(403);
          expect(oldReadDenied.statusCode).toBe(403);
          expect(moved.json().location_id).toBe(locationId);
          const deletionAudit = (await sql<{location_id:string}>`SELECT location_id FROM audit_logs
            WHERE entity_id=${deletingId} AND action='attachment.delete'`.execute(db)).rows;
          expect(deletionAudit).toEqual([{ location_id: locationId }]);
          const state = await sql<{customer_location:string;asset_location:string;attachment_location:string;media_location:string;deleted:boolean;id:string}>`
            SELECT c.location_id AS customer_location, ca.location_id AS asset_location,
              a.id, a.location_id AS attachment_location, m.location_id AS media_location,
              a.deleted_at IS NOT NULL AS deleted
            FROM customers c JOIN customer_assets ca ON ca.customer_id=c.id
            JOIN attachments a ON a.id IN (${deletingId}, ${retainedId})
            JOIN media_assets m ON m.id=a.media_asset_id WHERE c.id=${movingId} AND ca.id=${movingAssetId}
          `.execute(db);
          expect(state.rows).toHaveLength(2);
          for (const row of state.rows) expect(row).toMatchObject({
            customer_location: locationId, asset_location: locationId,
            attachment_location: locationId, media_location: locationId, deleted: row.id === deletingId,
          });
          // The old-location user must not delete an attachment after the move.
          expect((await techInject({ method: 'DELETE', url: `/api/v1/attachments/${retainedId}` })).statusCode).toBe(403);
        }
      } finally {
        await sql`DROP TRIGGER test_pause_customer_move ON customers; DROP FUNCTION test_pause_customer_move()`.execute(db);
      }

      const attachment = await techInject({ method: 'POST', url: `/api/v1/customers/${customerId}/attachments`, payload: image });
      expect(attachment.statusCode).toBe(201);
      const attachmentId: string = attachment.json().id;
      const privateMedia = (await sql<{media_asset_id:string}>`SELECT media_asset_id FROM attachments WHERE id=${attachmentId}`.execute(db)).rows[0];
      if (!privateMedia) throw new Error('Missing attachment media');
      const privateMediaUrl = `/api/v1/media/${privateMedia.media_asset_id}`;
      expect((await app.inject({ method: 'GET', url: privateMediaUrl })).statusCode).toBe(404);
      for (const field of ['logo_asset_id', 'favicon_asset_id', 'receipt_logo_asset_id']) {
        expect((await inject({ method: 'PUT', url: '/api/v1/settings/branding', payload: { location_id: firstLocation, [field]: privateMedia.media_asset_id } })).statusCode).toBe(400);
      }
      expect((await app.inject({ method: 'GET', url: privateMediaUrl })).statusCode).toBe(404);
      expect((await techInject({ method: 'GET', url: `/api/v1/customers/${customerId}/attachments` })).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: attachmentId })]));
      const contentUrl = `/api/v1/attachments/${attachmentId}/content`;
      const expiry = new Date(Date.now() + 3600000).toISOString();
      const createCrmKey = (name: string, scopes: string[]) => inject({ method: 'POST', url: '/api/v1/api-keys', payload: { name, location_id: firstLocation, scopes, expires_at: expiry } });
      const fullCrmKey = await createCrmKey('crm-full', ['customers.read', 'customers.write', 'attachments.read', 'attachments.write']);
      expect(fullCrmKey.statusCode).toBe(201);
      const crmToken: string = fullCrmKey.json().token;
      const crmInject = (options: InjectOptions) => app.inject({ ...options, headers: { ...options.headers, authorization: `Bearer ${crmToken}` } });
      expect((await crmInject({ method: 'GET', url: `/api/v1/customers/${customerId}` })).statusCode).toBe(200);
      const keyLocations = await crmInject({ method: 'GET', url: locationsUrl });
      expect(keyLocations.statusCode).toBe(200);
      expect(keyLocations.json()).toEqual([{ id: firstLocation, name: firstName }]);
      expect((await crmInject({ method: 'GET', url: `/api/v1/customers/${customerId}` })).json()).toMatchObject({ can_write: true, can_read_attachments: true, can_write_attachments: true });
      const locationsOnlyKey = await createCrmKey('locations-only', ['locations.read']);
      expect(locationsOnlyKey.statusCode).toBe(201);
      expect((await app.inject({ method: 'GET', url: locationsUrl, headers: { authorization: `Bearer ${locationsOnlyKey.json().token}` } })).statusCode).toBe(403);
      const keySearch = await crmInject({ method: 'GET', url: '/api/v1/customers?search=customer' });
      expect(keySearch.statusCode).toBe(200);
      expect(keySearch.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: customerId })]));
      expect(keySearch.json()).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: remoteCustomerId })]));
      const remoteFilteredSearch = await crmInject({ method: 'GET', url: `/api/v1/customers?search=customer&location_id=${locationId}` });
      if (remoteFilteredSearch.statusCode === 200) expect(remoteFilteredSearch.json()).toEqual([]);
      else expect(remoteFilteredSearch.statusCode).toBe(403);
      for (const url of [`/api/v1/customers/${remoteCustomerId}`, `/api/v1/customers/${remoteCustomerId}/assets`, `/api/v1/assets/${remoteAsset.json().id}`]) {
        expect([403, 404]).toContain((await crmInject({ method: 'GET', url })).statusCode);
      }
      // A staff session retains the approved company-wide lookup.
      expect((await techInject({ method: 'GET', url: `/api/v1/customers/${remoteCustomerId}` })).statusCode).toBe(200);
      expect((await techInject({ method: 'GET', url: `/api/v1/customers/${remoteCustomerId}/assets` })).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: remoteAsset.json().id })]));
      expect((await techInject({ method: 'GET', url: `/api/v1/assets/${remoteAsset.json().id}` })).statusCode).toBe(200);
      expect((await crmInject({ method: 'PUT', url: `/api/v1/customers/${customerId}`, payload: { phone: '555-0111' } })).statusCode).toBe(200);
      expect((await crmInject({ method: 'GET', url: contentUrl })).statusCode).toBe(200);
      const keyAttachment = await crmInject({ method: 'POST', url: `/api/v1/customers/${customerId}/attachments`, payload: image });
      expect(keyAttachment.statusCode).toBe(201);
      expect((await crmInject({ method: 'DELETE', url: `/api/v1/attachments/${keyAttachment.json().id}` })).statusCode).toBe(200);
      expect((await crmInject({ method: 'PUT', url: `/api/v1/customers/${remoteCustomerId}`, payload: { phone: 'denied' } })).statusCode).toBe(403);
      expect((await crmInject({ method: 'POST', url: `/api/v1/customers/${remoteCustomerId}/attachments`, payload: image })).statusCode).toBe(403);
      const readCrmKey = await createCrmKey('crm-read', ['customers.read']);
      expect(readCrmKey.statusCode).toBe(201);
      const readToken: string = readCrmKey.json().token;
      const readInject = (options: InjectOptions) => app.inject({ ...options, headers: { ...options.headers, authorization: `Bearer ${readToken}` } });
      const readKeyDetails = await readInject({ method: 'GET', url: `/api/v1/customers/${customerId}` });
      expect(readKeyDetails.statusCode).toBe(200);
      expect(readKeyDetails.json()).toMatchObject({ can_write: false, can_read_attachments: false, can_write_attachments: false });
      expect((await readInject({ method: 'PUT', url: `/api/v1/customers/${customerId}`, payload: { phone: 'denied' } })).statusCode).toBe(403);
      expect((await readInject({ method: 'GET', url: contentUrl })).statusCode).toBe(403);
      expect((await readInject({ method: 'POST', url: `/api/v1/customers/${customerId}/attachments`, payload: image })).statusCode).toBe(403);
      expect((await techInject({ method: 'POST', url: '/api/v1/api-keys', payload: { name: 'denied', location_id: firstLocation, scopes: ['customers.read'], expires_at: expiry } })).statusCode).toBe(403);
      const managerLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'manager@example.test', password: 'password-123456' } });
      expect(managerLogin.statusCode).toBe(200);
      const managerCookie = String(managerLogin.headers['set-cookie']).split(';')[0];
      await sql`DELETE FROM role_permissions WHERE role_code='Manager' AND permission_code='customers.write'`.execute(db);
      try {
        const managerKey = (scopes: string[]) => app.inject({ method: 'POST', url: '/api/v1/api-keys', headers: { cookie: managerCookie, origin: 'http://localhost:80' }, payload: { name: 'manager-key', location_id: firstLocation, scopes, expires_at: expiry } });
        expect((await managerKey(['customers.read'])).statusCode).toBe(201);
        expect((await managerKey(['customers.read', 'customers.write'])).statusCode).toBe(403);
      } finally {
        await sql`INSERT INTO role_permissions(role_code, permission_code) VALUES ('Manager', 'customers.write')`.execute(db);
      }
      expect((await app.inject({ method: 'GET', url: contentUrl })).statusCode).toBe(401);
      const content = await techInject({ method: 'GET', url: contentUrl });
      expect(content.statusCode).toBe(200);
      expect(content.headers['content-type']).toContain('image/png');
      expect(content.rawPayload).toEqual(Buffer.from(image.data_base64, 'base64'));
      expect((await techInject({ method: 'POST', url: `/api/v1/customers/${remoteCustomerId}/attachments`, payload: image })).statusCode).toBe(403);
      const remoteAttachment = await inject({ method: 'POST', url: `/api/v1/customers/${remoteCustomerId}/attachments`, payload: image });
      expect(remoteAttachment.statusCode).toBe(201);
      expect((await techInject({ method: 'GET', url: `/api/v1/attachments/${remoteAttachment.json().id}/content` })).statusCode).toBe(403);
      expect((await techInject({ method: 'DELETE', url: `/api/v1/attachments/${remoteAttachment.json().id}` })).statusCode).toBe(403);
      expect((await techInject({ method: 'POST', url: `/api/v1/assets/${remoteAsset.json().id}/attachments`, payload: image })).statusCode).toBe(403);
      const assetAttachment = await techInject({ method: 'POST', url: `/api/v1/assets/${assetId}/attachments`, payload: image });
      expect(assetAttachment.statusCode).toBe(201);
      expect((await techInject({ method: 'GET', url: `/api/v1/assets/${assetId}/attachments` })).json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: assetAttachment.json().id })]));
      expect((await techInject({ method: 'DELETE', url: `/api/v1/attachments/${attachmentId}` })).statusCode).toBe(200);
      expect((await techInject({ method: 'GET', url: contentUrl })).statusCode).toBe(404);

      expect((await techInject({ method: 'DELETE', url: `/api/v1/assets/${assetId}` })).statusCode).toBe(200);
      expect((await techInject({ method: 'GET', url: `/api/v1/assets/${assetId}` })).statusCode).toBe(404);
      expect((await techInject({ method: 'GET', url: `/api/v1/customers/${customerId}/assets` })).json()).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: assetId })]));
      expect((await sql<{count:string}>`SELECT count(*)::text AS count FROM customer_assets WHERE id=${assetId}`.execute(db)).rows[0]?.count).toBe('1');
      expect((await techInject({ method: 'DELETE', url: `/api/v1/customers/${customerId}` })).statusCode).toBe(200);
      expect((await techInject({ method: 'GET', url: `/api/v1/customers/${customerId}` })).statusCode).toBe(404);
      expect((await techInject({ method: 'GET', url: '/api/v1/customers?search=Localcustomer' })).json()).toEqual([]);
      expect((await sql<{count:string}>`SELECT count(*)::text AS count FROM customers WHERE id=${customerId}`.execute(db)).rows[0]?.count).toBe('1');

      const adminP=await authenticate(db,rawToken) as Principal;
      for (const permission of ['locations.read','locations.write','settings.branding.read','settings.branding.write','users.manage','api_keys.manage','view_all_locations']) expect(await can(db,adminP,permission,locationId)).toBe(true);
      const key = await inject({method:'POST',url:'/api/v1/api-keys',payload:{name:'reader',location_id:firstLocation,scopes:['locations.read'],expires_at:new Date(Date.now()+3600000).toISOString()}});
      expect(key.statusCode).toBe(201);
      const keyToken: string=key.json().token;
      const keyStored=(await sql<{key_hash:string}>`SELECT key_hash FROM api_keys WHERE id=${key.json().id}`.execute(db)).rows[0];
      expect(keyStored?.key_hash).not.toBe(keyToken);
      expect((await app.inject({method:'GET',url:`/api/v1/locations/${firstLocation}`,headers:{authorization:`Bearer ${keyToken}`}})).statusCode).toBe(200);
      expect((await app.inject({method:'GET',url:`/api/v1/locations/${locationId}`,headers:{authorization:`Bearer ${keyToken}`}})).statusCode).toBe(403);
      expect((await app.inject({method:'GET',url:`/api/v1/settings/branding?location_id=${firstLocation}`,headers:{authorization:`Bearer ${keyToken}`}})).statusCode).toBe(403);
      expect((await inject({method:'DELETE',url:`/api/v1/api-keys/${key.json().id}`})).statusCode).toBe(200);
      expect((await app.inject({method:'GET',url:`/api/v1/locations/${firstLocation}`,headers:{authorization:`Bearer ${keyToken}`}})).statusCode).toBe(401);
      const auditText=(await sql<{records:string}>`SELECT coalesce(string_agg(coalesce(before::text, '') || coalesce(after::text, '') || coalesce(metadata::text, ''), ''), '') AS records FROM audit_logs`.execute(db)).rows[0]?.records ?? '';
      for (const secret of ['secure-password-123','password-123456','badge-secret-987','5678','2468',rawToken,keyToken]) expect(auditText).not.toContain(secret);
      const userList=await inject({method:'GET',url:'/api/v1/users'});
      expect(userList.statusCode).toBe(200);
      expect(userList.json()).toEqual(expect.arrayContaining([expect.objectContaining({display_name:'Manager',is_active:true})]));
      const keyList=await inject({method:'GET',url:'/api/v1/api-keys'});
      expect(keyList.statusCode).toBe(200);
      expect(keyList.json()).toEqual(expect.arrayContaining([expect.objectContaining({name:'reader',scopes:['locations.read']})]));
      const update = await inject({ method: 'PUT', url: '/api/v1/settings/branding', payload: { location_id: locationId, brand_name: '', primary: '#ffffff', primary_foreground: '#ffffff' } });
      expect(update.statusCode).toBe(200);
      expect(update.json().brand_name).toBe('');
      expect(update.json().primary).toBe('#ffffff');
      expect(update.json().warnings).toContain('Low contrast: primary_foreground on primary');
      const localPublic = await inject({ method: 'GET', url: `/api/v1/branding?location_id=${locationId}` });
      expect(localPublic.statusCode).toBe(200);
      expect(Object.keys(localPublic.json()).sort()).toEqual(publicKeys);
      expect(localPublic.json()).toMatchObject({ brand_name: '', primary: '#ffffff', logo_url: initial.json().logo_url });
      const localSettings = await inject({ method: 'GET', url: `/api/v1/settings/branding?location_id=${locationId}` });
      expect(localSettings.statusCode).toBe(200);
      expect(localSettings.json()).toMatchObject({ ...privateFields, brand_name: '', primary: '#ffffff' });
      const inherited = await inject({ method: 'PUT', url: '/api/v1/settings/branding', payload: { location_id: locationId, brand_name: null, primary: null } });
      expect(inherited.json().brand_name).toBe('ShopBear');
      expect(inherited.json().primary).toBe(initial.json().primary);
      const uniqueness = await sql<{ org: string }>`SELECT id AS org FROM organizations`.execute(db);
      const org = uniqueness.rows[0]?.org;
      expect(org).toBeDefined();
      await expect(sql`INSERT INTO branding_config (organization_id) VALUES (${org})`.execute(db)).rejects.toThrow();
      await expect(sql`INSERT INTO branding_config (organization_id, location_id) VALUES (${org}, ${locationId})`.execute(db)).rejects.toThrow();
      const seq = await Promise.all(Array.from({ length: 8 }, () => allocateSequence(db, locationId, 'work_order', 'WO-')));
      expect(new Set(seq.map((row) => row.number)).size).toBe(8);
      expect(seq.every((row) => row.prefix === 'WO-')).toBe(true);
      const badMedia = await inject({ method: 'POST', url: '/api/v1/media', payload: { filename: 'bad.png', mime_type: 'image/png', data_base64: Buffer.from('wrong').toString('base64') } });
      expect(badMedia.statusCode).toBe(400);
      const media = await inject({ method: 'POST', url: '/api/v1/media', payload: { filename: 'test.png', mime_type: 'image/png', data_base64: 'iVBORw0KGgo=' } });
      expect(media.statusCode).toBe(201);
      expect((await inject({ method: 'GET', url: media.json().url })).statusCode).toBe(404);
      expect((await inject({ method: 'PUT', url: '/api/v1/settings/branding', payload: { location_id: null, logo_asset_id: media.json().id } })).statusCode).toBe(200);
      expect((await inject({ method: 'GET', url: media.json().url })).statusCode).toBe(200);
      const audit = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE entity_id = ${locationId} ORDER BY created_at`.execute(db);
      expect(audit.rows.map((row) => row.action)).toContain('location.create');
      await expect(sql`UPDATE audit_logs SET action = 'changed'`.execute(db)).rejects.toThrow();
      const archive = await inject({ method: 'DELETE', url: `/api/v1/locations/${locationId}` });
      expect(archive.statusCode).toBe(200);
      expect(archive.json().is_active).toBe(false);
      expect((await inject({ method: 'GET', url: `/api/v1/branding?location_id=${locationId}` })).statusCode).toBe(404);
      expect(openapi.json().paths).toHaveProperty('/api/v1/settings/branding');
      for (const path of ['/api/v1/admin/status', '/api/v1/admin/backups', '/api/v1/admin/backups/{id}/sync', '/api/v1/admin/backups/settings']) {
        expect(openapi.json().paths).toHaveProperty(path);
      }
      for (const path of ['/api/v1/customers', '/api/v1/customers/{id}', '/api/v1/customers/{id}/assets', '/api/v1/assets/{id}', '/api/v1/customers/{id}/attachments', '/api/v1/assets/{id}/attachments', '/api/v1/attachments/{id}/content', '/api/v1/attachments/{id}', '/api/v1/procurement/vendors', '/api/v1/procurement/vendors/{id}/products', '/api/v1/procurement/vendor-products/{id}', '/api/v1/procurement/reorder', '/api/v1/procurement/reorder/purchase-orders', '/api/v1/procurement/purchase-orders', '/api/v1/procurement/purchase-orders/{id}', '/api/v1/procurement/purchase-orders/{id}/order', '/api/v1/procurement/purchase-orders/{id}/cancel', '/api/v1/procurement/purchase-orders/{id}/receive', '/api/v1/procurement/receiving/lookup', '/api/v1/pos/sales/preview', '/api/v1/pos/sales/{id}/refunds/preview', '/api/v1/pos/store-credits', '/api/v1/pos/sessions/{id}/drawer-kick', '/api/v1/pos/sales/{id}/receipt', '/api/v1/pos/refunds', '/api/v1/pos/refunds/{id}/receipt', '/api/v1/pos/refunds/{id}/print', '/api/v1/pos/printers/discover', '/api/v1/fulfillment/orders/{id}/return', '/api/v1/tax/rules', '/api/v1/tax/taxability', '/api/v1/tax/customers/{id}/exempt', '/api/v1/invoices', '/api/v1/invoices/{id}', '/api/v1/invoices/{id}/payments', '/api/v1/invoices/{id}/deposits', '/api/v1/invoices/{id}/deposits/unapply', '/api/v1/invoice-deposits', '/api/v1/invoice-deposits/{id}/refunds', '/api/v1/invoices/{id}/void', '/api/v1/invoices/{id}/pdf', '/api/v1/invoices/{id}/print', '/api/v1/invoices/{id}/email', '/api/v1/invoices/{id}/deliveries', '/api/v1/expenses/{id}', '/api/v1/expenses/{id}/receipts', '/api/v1/expense-receipts/{id}/content', '/api/v1/recurring-expenses', '/api/v1/recurring-expenses/{id}', '/api/v1/recurring-expenses/post-due', '/api/v1/reports/tax-filings', '/api/v1/reports/tax-filings/print', '/api/v1/reports/pnl.csv', '/api/v1/reports/cash-flow.csv', '/api/v1/reports/ecommerce-revenue.csv', '/api/v1/reports/tax-liability.csv', '/api/v1/reports/pnl.pdf', '/api/v1/reports/cash-flow.pdf', '/api/v1/reports/ecommerce-revenue.pdf', '/api/v1/reports/tax-liability.pdf', '/api/v1/reports/inventory-valuation.pdf', '/api/v1/reports/tax-filings.pdf', '/api/v1/timeclock/shifts', '/api/v1/timeclock/shifts/current', '/api/v1/timeclock/shifts/clock-in', '/api/v1/timeclock/shifts/clock-out', '/api/v1/timeclock/shifts/{id}/breaks/start', '/api/v1/timeclock/shifts/{id}/breaks/end', '/api/v1/timeclock/shifts/{id}/adjustments', '/api/v1/timeclock/payroll.csv', '/api/v1/timeclock/efficiency', '/api/v1/timeclock/labor-rates', '/api/v1/timeclock/labor-rates/{id}', '/api/v1/timeclock/overtime-rule', '/api/v1/timeclock/schedules', '/api/v1/timeclock/schedules/{id}', '/api/v1/timeclock/timers', '/api/v1/timeclock/timers/current', '/api/v1/timeclock/timers/start', '/api/v1/timeclock/timers/{id}/stop']) {
        expect(openapi.json().paths).toHaveProperty(path);
      }
      for (const path of ['/api/v1/reports/accrual-pnl', '/api/v1/reports/accrual-pnl.csv', '/api/v1/reports/accrual-pnl.pdf',
        '/api/v1/reports/store-credit', '/api/v1/reports/store-credit.csv', '/api/v1/reports/store-credit.pdf',
        '/api/v1/reports/customer-deposits', '/api/v1/reports/customer-deposits.csv', '/api/v1/reports/customer-deposits.pdf',
        '/api/v1/reports/invoice-receivables', '/api/v1/reports/invoice-receivables.csv', '/api/v1/reports/invoice-receivables.pdf',
        '/api/v1/reports/tax-activity', '/api/v1/reports/tax-activity.csv', '/api/v1/reports/tax-activity.pdf',
        '/api/v1/reports/invoice-age', '/api/v1/reports/invoice-age.csv', '/api/v1/reports/invoice-age.pdf',
        '/api/v1/reports/liability-balances', '/api/v1/reports/liability-balances.csv', '/api/v1/reports/liability-balances.pdf',
        '/api/v1/reports/expense-history', '/api/v1/reports/expense-history.csv', '/api/v1/reports/expense-history.pdf',
        '/api/v1/reports/balance-sheet-openings']) {
        expect(openapi.json().paths).toHaveProperty(path);
      }
      for (const path of ['/api/v1/timeclock/payroll-runs']) {
        expect(openapi.json().paths).toHaveProperty(path);
      }
      const schemas = openapi.json().paths;
      const historicalExpenseSchema = schemas['/api/v1/reports/expense-history'].get.responses['200'].content['application/json'].schema;
      for (const field of ['location_id', 'from', 'to', 'as_of', 'rows', 'total_amount', 'expense_count', 'missing_baseline_count', 'order_uncertain_count', 'notes']) {
        expect(historicalExpenseSchema.properties).toHaveProperty(field);
        expect(historicalExpenseSchema.required).toContain(field);
      }
      for (const field of ['expense_id', 'expense_date', 'category', 'description', 'amount', 'tax_amount', 'event_type', 'recorded_at', 'order_uncertain']) {
        expect(historicalExpenseSchema.properties.rows.items.properties).toHaveProperty(field);
        expect(historicalExpenseSchema.properties.rows.items.required).toContain(field);
      }
      const historyPath = schemas['/api/v1/expenses/{id}/history'];
      expect(historyPath).toBeDefined();
      const historySchema = historyPath.get.responses['200'].content['application/json'].schema;
      expect(historySchema.type).toBe('array');
      for (const field of ['id', 'sequence', 'event_type', 'expense_date', 'vendor_id', 'category', 'description', 'amount', 'tax_amount', 'void_reason', 'recorded_at']) {
        expect(historySchema.items.properties).toHaveProperty(field);
        expect(historySchema.items.required).toContain(field);
      }
      expect(historySchema.items.properties.sequence.type).toBe('string');
      expect(historySchema.items.properties.event_type.enum).toEqual(['baseline', 'created', 'updated', 'voided']);
      const invoiceAgeSchema = schemas['/api/v1/reports/invoice-age'].get.responses['200'].content['application/json'].schema;
      for (const field of ['location_id', 'as_of', 'rows', 'buckets', 'positive_total', 'negative_total', 'net_total', 'notes']) {
        expect(invoiceAgeSchema.properties).toHaveProperty(field);
      }
      for (const field of ['invoice_id', 'number', 'customer_name', 'issued_date', 'age_days', 'bucket', 'balance_due']) {
        expect(invoiceAgeSchema.properties.rows.items.properties).toHaveProperty(field);
      }
      for (const field of ['bucket', 'amount', 'count']) {
        expect(invoiceAgeSchema.properties.buckets.items.properties).toHaveProperty(field);
      }
      const taxActivitySchema = schemas['/api/v1/reports/tax-activity'].get.responses['200'].content['application/json'].schema;
      for (const field of ['location_id', 'from', 'to', 'rows', 'total_net_tax', 'notes']) {
        expect(taxActivitySchema.properties).toHaveProperty(field);
      }
      for (const field of ['jurisdiction_level', 'jurisdiction_name', 'rate', 'invoice_tax', 'pos_tax', 'voided_invoice_tax', 'pos_refund_tax', 'net_tax']) {
        expect(taxActivitySchema.properties.rows.items.properties).toHaveProperty(field);
      }
      const valuationSchema = schemas['/api/v1/reports/inventory-valuation'].get.responses['200'].content['application/json'].schema;
      expect(valuationSchema.properties.rows.items.properties.cost_uncertain).toMatchObject({ type: 'boolean' });
      expect(valuationSchema.properties.rows.items.required).toContain('cost_uncertain');
      const receivableSchema = schemas['/api/v1/reports/invoice-receivables'].get.responses['200'].content['application/json'].schema;
      for (const field of ['location_id', 'as_of', 'rows', 'outstanding_balance', 'invoice_count', 'notes']) {
        expect(receivableSchema.properties).toHaveProperty(field);
      }
      for (const field of ['invoice_id', 'number', 'customer_name', 'issued_date', 'total', 'payments', 'applied', 'unapplied', 'balance_due']) {
        expect(receivableSchema.properties.rows.items.properties).toHaveProperty(field);
      }
      expect(schemas['/api/v1/branding'].get.responses['200'].content['application/json'].schema.properties).not.toHaveProperty('tax_id');
      expect(schemas['/api/v1/settings/branding'].get.responses['200'].content['application/json'].schema.properties).toHaveProperty('tax_id');
      for (const [path,method,status] of [['/api/v1/auth/login','post','200'],['/api/v1/auth/me','get','200'],['/api/v1/users','get','200'],['/api/v1/users','post','201'],['/api/v1/api-keys','get','200'],['/api/v1/api-keys','post','201']] as const) {
        expect(schemas[path][method].responses[status].content['application/json'].schema).toHaveProperty('type');
      }
    } finally {
      await app.close();
    }

    await migrate(db, 'down');
    await migrate(db, 'down');
    const journal = await sql<{ entries: string | null; lines: string | null }>`SELECT to_regclass('journal_entries')::text AS entries,
      to_regclass('journal_lines')::text AS lines`.execute(db);
    expect(journal.rows[0]).toEqual({ entries: null, lines: null });
    await migrate(db, 'down');
    const bankAccounts = await sql<{ accounts: string | null; account_voids: string | null; reconciliations: string | null; reconciliation_voids: string | null }>`SELECT to_regclass('bank_accounts')::text AS accounts,
      to_regclass('bank_account_voids')::text AS account_voids, to_regclass('bank_reconciliations')::text AS reconciliations,
      to_regclass('bank_reconciliation_voids')::text AS reconciliation_voids`.execute(db);
    expect(bankAccounts.rows[0]).toEqual({ accounts: null, account_voids: null, reconciliations: null, reconciliation_voids: null });
    await migrate(db, 'down');
    const fixedAssets = await sql<{ assets: string | null; voids: string | null }>`SELECT to_regclass('fixed_assets')::text AS assets, to_regclass('fixed_asset_voids')::text AS voids`.execute(db);
    expect(fixedAssets.rows[0]).toEqual({ assets: null, voids: null });
    await migrate(db, 'down');
    const vendorBills = await sql<{ bills: string | null; bill_voids: string | null; payments: string | null; payment_voids: string | null }>`SELECT to_regclass('vendor_bills')::text AS bills,
      to_regclass('vendor_bill_voids')::text AS bill_voids, to_regclass('vendor_bill_payments')::text AS payments,
      to_regclass('vendor_bill_payment_voids')::text AS payment_voids`.execute(db);
    expect(vendorBills.rows[0]).toEqual({ bills: null, bill_voids: null, payments: null, payment_voids: null });
    await migrate(db, 'down');
    const remittances = await sql<{ remittances: string | null; voids: string | null }>`SELECT to_regclass('sales_tax_remittances')::text AS remittances,
      to_regclass('sales_tax_remittance_voids')::text AS voids`.execute(db);
    expect(remittances.rows[0]).toEqual({ remittances: null, voids: null });
    await migrate(db, 'down');
    const movements = await sql<{ movements: string | null; voids: string | null }>`SELECT to_regclass('balance_sheet_owner_movements')::text AS movements,
      to_regclass('balance_sheet_owner_movement_voids')::text AS voids`.execute(db);
    expect(movements.rows[0]).toEqual({ movements: null, voids: null });
    await migrate(db, 'down');
    const permission = await sql<{ n: string }>`SELECT count(*)::text AS n FROM permissions WHERE code='reports.manage'`.execute(db);
    expect(permission.rows[0]).toEqual({ n: '0' });
    await migrate(db, 'down');
    const balanceSheetOpenings = await sql<{ openings: string | null }>`SELECT to_regclass('balance_sheet_openings')::text AS openings`.execute(db);
    expect(balanceSheetOpenings.rows[0]).toEqual({ openings: null });
    await migrate(db, 'down');
    const expenseHistory = await sql<{ history: string | null }>`SELECT to_regclass('expense_history')::text AS history`.execute(db);
    expect(expenseHistory.rows[0]).toEqual({ history: null });
    await migrate(db, 'down');
    const payrollRuns = await sql<{ runs: string | null; lines: string | null }>`SELECT to_regclass('payroll_runs')::text AS runs, to_regclass('payroll_run_lines')::text AS lines`.execute(db);
    expect(payrollRuns.rows[0]).toEqual({ runs: null, lines: null });
    await migrate(db, 'down');
    const overtimeMultiplier = await sql<{ column_name: string }>`SELECT column_name::text FROM information_schema.columns
      WHERE table_schema='public' AND table_name='overtime_rules' AND column_name='overtime_multiplier'`.execute(db);
    expect(overtimeMultiplier.rows).toEqual([]);
    const overtimeRuleKept = await sql<{ rules: string | null }>`SELECT to_regclass('overtime_rules')::text AS rules`.execute(db);
    expect(overtimeRuleKept.rows[0]).toEqual({ rules: 'overtime_rules' });
    await migrate(db, 'down');
    const laborRates = await sql<{ rates: string | null }>`SELECT to_regclass('labor_rates')::text AS rates`.execute(db);
    expect(laborRates.rows[0]).toEqual({ rates: null });
    await migrate(db, 'down');
    const shiftSchedules = await sql<{ schedules: string | null }>`SELECT to_regclass('shift_schedules')::text AS schedules`.execute(db);
    expect(shiftSchedules.rows[0]).toEqual({ schedules: null });
    await migrate(db, 'down');
    const onlineOrderReturns = await sql<{ returns: string | null }>`SELECT to_regclass('online_order_returns')::text AS returns`.execute(db);
    expect(onlineOrderReturns.rows[0]).toEqual({ returns: null });
    await migrate(db, 'down');
    const overtimeRules = await sql<{ rules: string | null }>`SELECT to_regclass('overtime_rules')::text AS rules`.execute(db);
    expect(overtimeRules.rows[0]).toEqual({ rules: null });
    await migrate(db, 'down');
    const posPrinterConnections = await sql<{ column_name: string }>`SELECT column_name::text FROM information_schema.columns
      WHERE table_schema='public' AND table_name='pos_printer_settings' AND column_name IN ('connection_type','device_path','code_page') ORDER BY column_name`.execute(db);
    expect(posPrinterConnections.rows).toEqual([]);
    await migrate(db, 'down');
    const expenseGuard = await sql<{ fn: string | null; trigger: string | null }>`SELECT to_regproc('guard_expense_updates')::text AS fn,
      (SELECT tgname::text FROM pg_trigger WHERE tgrelid='expenses'::regclass AND tgname='expense_editable') AS trigger`.execute(db);
    expect(expenseGuard.rows[0]).toEqual({ fn: null, trigger: null });
    await migrate(db, 'down');
    const recurringExpenseTables = await sql<{ schedules: string | null; postings: string | null }>`SELECT to_regclass('recurring_expenses')::text AS schedules, to_regclass('recurring_expense_postings')::text AS postings`.execute(db);
    expect(recurringExpenseTables.rows[0]).toEqual({ schedules: null, postings: null });
    await migrate(db, 'down');
    const invoiceDepositUnapplications = await sql<{ unapplications: string | null }>`SELECT to_regclass('invoice_deposit_unapplications')::text AS unapplications`.execute(db);
    expect(invoiceDepositUnapplications.rows[0]).toEqual({ unapplications: null });
    await migrate(db, 'down');
    const invoiceDepositRefunds = await sql<{ refunds: string | null }>`SELECT to_regclass('invoice_deposit_refunds')::text AS refunds`.execute(db);
    expect(invoiceDepositRefunds.rows[0]).toEqual({ refunds: null });
    await migrate(db, 'down');
    const invoiceDeposits = await sql<{ applications: string | null; deposits: string | null }>`SELECT to_regclass('invoice_deposit_applications')::text AS applications, to_regclass('invoice_deposits')::text AS deposits`.execute(db);
    expect(invoiceDeposits.rows[0]).toEqual({ applications: null, deposits: null });
    await migrate(db, 'down');
    const expenseReceipts = await sql<{ receipts: string | null }>`SELECT to_regclass('expense_receipts')::text AS receipts`.execute(db);
    expect(expenseReceipts.rows[0]).toEqual({ receipts: null });
    await migrate(db, 'down');
    const invoiceDeliveries = await sql<{ deliveries: string | null }>`SELECT to_regclass('invoice_deliveries')::text AS deliveries`.execute(db);
    expect(invoiceDeliveries.rows[0]).toEqual({ deliveries: null });
    await migrate(db, 'down');
    const posPrinter = await sql<{ printer: string | null }>`SELECT to_regclass('pos_printer_settings')::text AS printer`.execute(db);
    expect(posPrinter.rows[0]).toEqual({ printer: null });
    await migrate(db, 'down');
    const posCredit = await sql<{ drawer: string | null; credits: string | null; transactions: string | null }>`SELECT to_regclass('pos_drawer_kicks')::text AS drawer, to_regclass('store_credits')::text AS credits, to_regclass('store_credit_transactions')::text AS transactions`.execute(db);
    expect(posCredit.rows[0]).toEqual({ drawer: null, credits: null, transactions: null });
    await migrate(db, 'down');
    const posTax = await sql<{ sale_tax: string | null; refund_tax: string | null }>`SELECT to_regclass('pos_sale_tax_lines')::text AS sale_tax, to_regclass('pos_refund_tax_lines')::text AS refund_tax`.execute(db);
    expect(posTax.rows[0]).toEqual({ sale_tax: null, refund_tax: null });
    await migrate(db, 'down');
    const backups = await sql<{ runs: string | null; settings: string | null }>`SELECT to_regclass('backup_runs')::text AS runs, to_regclass('backup_settings')::text AS settings`.execute(db);
    expect(backups.rows[0]).toEqual({ runs: null, settings: null });
    await migrate(db, 'down');
    const fulfillment = await sql<{ orders: string | null; lines: string | null; events: string | null; receipts: string | null }>`SELECT to_regclass('online_orders')::text AS orders, to_regclass('online_order_lines')::text AS lines,
      to_regclass('online_order_events')::text AS events, to_regclass('webhook_receipts')::text AS receipts`.execute(db);
    expect(fulfillment.rows[0]).toEqual({ orders: null, lines: null, events: null, receipts: null });
    await migrate(db, 'down');
    const expenses = await sql<{ expenses: string | null; expense_voids: string | null }>`SELECT to_regclass('expenses')::text AS expenses, to_regclass('expense_voids')::text AS expense_voids`.execute(db);
    expect(expenses.rows[0]).toEqual({ expenses: null, expense_voids: null });
    await migrate(db, 'down');
    const timeclock = await sql<{ shifts: string | null; timers: string | null }>`SELECT to_regclass('shift_entries')::text AS shifts, to_regclass('job_timers')::text AS timers`.execute(db);
    expect(timeclock.rows[0]).toEqual({ shifts: null, timers: null });
    await migrate(db, 'down');
    const tax = await sql<{ invoices: string | null; tax_rules: string | null; invoice_payments: string | null }>`SELECT to_regclass('invoices')::text AS invoices, to_regclass('tax_rules')::text AS tax_rules, to_regclass('invoice_payments')::text AS invoice_payments`.execute(db);
    expect(tax.rows[0]).toEqual({ invoices: null, tax_rules: null, invoice_payments: null });
    await migrate(db, 'down');
    const pos = await sql<{ table: string | null }>`SELECT to_regclass('pos_sales')::text AS table`.execute(db);
    expect(pos.rows[0]?.table).toBeNull();
    await migrate(db, 'down');
    const procurement = await sql<{ table: string | null; vendors: string | null; receipts: string | null }>`SELECT to_regclass('purchase_orders')::text AS table, to_regclass('vendors')::text AS vendors, to_regclass('goods_receipts')::text AS receipts`.execute(db);
    expect(procurement.rows[0]).toEqual({ table: null, vendors: null, receipts: null });
    await migrate(db, 'down');
    const workOrders = await sql<{ table: string | null }>`SELECT to_regclass('work_orders')::text AS table`.execute(db);
    expect(workOrders.rows[0]?.table).toBeNull();
    await migrate(db, 'down');
    const inventory = await sql<{ table: string | null }>`SELECT to_regclass('products')::text AS table`.execute(db);
    expect(inventory.rows[0]?.table).toBeNull();
    await migrate(db, 'down');
    const crm = await sql<{ table: string | null }>`SELECT to_regclass('customers')::text AS table`.execute(db);
    expect(crm.rows[0]?.table).toBeNull();
    await migrate(db, 'down');
    await migrate(db, 'down');
    await migrate(db, 'down');
    await migrate(db, 'down');
    const platform = await sql<{ table: string | null }>`SELECT to_regclass('organizations')::text AS table`.execute(db);
    expect(platform.rows[0]?.table).toBeNull();
    await migrate(db, 'down');
    migrated = false;
    const after = await sql<{ extname: string }>`
      SELECT extname FROM pg_extension WHERE extname IN ('citext', 'pg_trgm')
    `.execute(db);
    expect(after.rows).toEqual([]);
  }, 60_000);
});
