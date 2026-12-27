import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/database.js';
import { migrate } from '../src/migrations.js';
import { seed } from '../src/seed.js';

const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}

type SetupContext = {
  name: string; databaseName: string; isolatedUrl: URL; db: Kysely<unknown>;
  app: Awaited<ReturnType<typeof buildApp>>;
};

async function startContext(name: string, withSeed: boolean): Promise<SetupContext> {
  const databaseName = `setup_${name}_${randomBytes(8).toString('hex')}_test`;
  const isolatedUrl = new URL(testUrl as string);
  isolatedUrl.pathname = `/${databaseName}`;
  const admin = new pg.Client({ connectionString: testUrl });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${databaseName}"`);
  } finally { await admin.end(); }
  process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
  const db = createDatabase(isolatedUrl.toString());
  await migrate(db, 'up');
  if (withSeed) await seed(db);
  const app = await buildApp(db);
  return { name, databaseName, isolatedUrl, db, app };
}

async function stopContext(context: SetupContext): Promise<void> {
  await context.app.close();
  await context.db.destroy();
  const admin = new pg.Client({ connectionString: testUrl });
  try {
    await admin.connect();
    await admin.query(`DROP DATABASE "${context.databaseName}"`);
  } finally { await admin.end(); }
}

describe('first-run setup wizard on an empty database', () => {
  let context: SetupContext | undefined;
  beforeAll(async () => { context = await startContext('empty', false); });
  afterAll(async () => { if (context) await stopContext(context); });

  it('serves setup status, creates the first admin and shop, then blocks setup', async () => {
    const { app, db } = context as SetupContext;
    const status = await app.inject({ method: 'GET', url: '/api/v1/setup/status' });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({ needs_setup: true, has_organization: false, has_location: false, has_branding: false, has_admin: false });

    const payload = {
      organization_name: 'Test Shop', location_name: 'Counter', location_code: 'CNT', location_timezone: 'America/New_York',
      display_name: 'First Owner', email: 'owner@example.test', password: 'setup-test-password',
    };
    expect((await app.inject({ method: 'POST', url: '/api/v1/setup', payload })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/v1/setup', headers: { origin: 'http://localhost:80' }, payload: { ...payload, password: 'short' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/v1/setup', headers: { origin: 'http://localhost:80' }, payload: { ...payload, email: 'not-an-email' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'POST', url: '/api/v1/setup', headers: { origin: 'http://localhost:80' }, payload: { ...payload, location_timezone: 'Not/AZone' } })).statusCode).toBe(400);

    const created = await app.inject({ method: 'POST', url: '/api/v1/setup', headers: { origin: 'http://localhost:80' }, payload });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ ok: true });
    expect(created.json().organization_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.json().location_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.json().user_id).toMatch(/^[0-9a-f-]{36}$/);
    const orgId: string = created.json().organization_id;
    const locationId: string = created.json().location_id;

    const after = await app.inject({ method: 'GET', url: '/api/v1/setup/status' });
    expect(after.json()).toEqual({ needs_setup: false, has_organization: true, has_location: true, has_branding: true, has_admin: true });
    expect((await app.inject({ method: 'POST', url: '/api/v1/setup', headers: { origin: 'http://localhost:80' }, payload })).statusCode).toBe(409);

    const rows = await sql<{ org_name: string; location_name: string; location_code: string; location_timezone: string; brand_name: string; email: string; role: string }>`
      SELECT o.name AS org_name, l.name AS location_name, l.code AS location_code, l.timezone AS location_timezone,
        b.brand_name, u.email, r.role_code AS role
      FROM organizations o JOIN locations l ON l.organization_id=o.id
      JOIN branding_config b ON b.organization_id=o.id AND b.location_id IS NULL
      JOIN users u ON u.organization_id=o.id JOIN user_roles r ON r.user_id=u.id`.execute(db);
    expect(rows.rows).toEqual([{
      org_name: 'Test Shop', location_name: 'Counter', location_code: 'CNT', location_timezone: 'America/New_York',
      brand_name: 'Test Shop', email: 'owner@example.test', role: 'SuperAdmin',
    }]);
    const audits = await sql<{ action: string }>`SELECT action FROM audit_logs WHERE organization_id=${orgId} ORDER BY created_at`.execute(db);
    expect(audits.rows.map(row => row.action)).toEqual(['organization.setup', 'user.bootstrap']);

    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: payload.email, password: payload.password } });
    expect(login.statusCode).toBe(200);
    expect(login.json()).toMatchObject({ active_location_id: locationId, roles: ['SuperAdmin'] });
    expect(login.json().permissions).toContain('backups.manage');
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const adminStatus = await app.inject({ method: 'GET', url: '/api/v1/admin/status', headers: { cookie, origin: 'http://localhost:80' } });
    expect(adminStatus.statusCode).toBe(200);
    expect(adminStatus.json().migration_count).toBe(52);
    const branding = await app.inject({ method: 'GET', url: `/api/v1/branding?location_id=${locationId}`, headers: { cookie, origin: 'http://localhost:80' } });
    expect(branding.statusCode).toBe(200);
    expect(branding.json().brand_name).toBe('Test Shop');
  });
});

describe('first-run setup wizard on a seeded database', () => {
  let context: SetupContext | undefined;
  beforeAll(async () => { context = await startContext('seeded', true); });
  afterAll(async () => { if (context) await stopContext(context); });

  it('adds only the first admin when the shop and location already exist', async () => {
    const { app, db } = context as SetupContext;
    const status = await app.inject({ method: 'GET', url: '/api/v1/setup/status' });
    expect(status.json()).toEqual({ needs_setup: true, has_organization: true, has_location: true, has_branding: true, has_admin: false });
    const existingOrg = (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(db)).rows[0]?.id;
    const existingLocation = (await sql<{ id: string }>`SELECT id FROM locations LIMIT 1`.execute(db)).rows[0]?.id;
    const created = await app.inject({ method: 'POST', url: '/api/v1/setup', headers: { origin: 'http://localhost:80' }, payload: {
      display_name: 'Seeded Admin', email: 'seeded-admin@example.test', password: 'setup-test-password',
    } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ ok: true, organization_id: existingOrg, location_id: existingLocation });
    const counts = (await sql<{ organizations: number; locations: number; users: number }>`SELECT
      (SELECT count(*)::int FROM organizations) AS organizations,
      (SELECT count(*)::int FROM locations) AS locations,
      (SELECT count(*)::int FROM users) AS users`.execute(db)).rows[0];
    expect(counts).toEqual({ organizations: 1, locations: 1, users: 1 });
    const after = await app.inject({ method: 'GET', url: '/api/v1/setup/status' });
    expect(after.json().needs_setup).toBe(false);
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'seeded-admin@example.test', password: 'setup-test-password' } });
    expect(login.statusCode).toBe(200);
    expect(login.json().active_location_id).toBe(existingLocation);
  });
});
