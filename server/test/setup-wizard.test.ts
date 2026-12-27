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
    const afterRejected = (await sql<{ organizations: number; locations: number; users: number }>`SELECT
      (SELECT count(*)::int FROM organizations) AS organizations,
      (SELECT count(*)::int FROM locations) AS locations,
      (SELECT count(*)::int FROM users) AS users`.execute(db)).rows[0];
    expect(afterRejected).toEqual({ organizations: 1, locations: 1, users: 1 });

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
    expect(adminStatus.json().migration_count).toBe(54);
    const branding = await app.inject({ method: 'GET', url: `/api/v1/branding?location_id=${locationId}`, headers: { cookie, origin: 'http://localhost:80' } });
    expect(branding.statusCode).toBe(200);
    expect(branding.json().brand_name).toBe('Test Shop');
  });
});

describe('concurrent first-run setup requests', () => {
  let context: SetupContext | undefined;
  beforeAll(async () => { context = await startContext('race', false); });
  afterAll(async () => { if (context) await stopContext(context); });

  it('creates one administrator and rejects the other request with 409', async () => {
    const { app, db } = context as SetupContext;
    const payload = (name: string, email: string) => ({
      display_name: name, email, password: 'setup-test-password', organization_name: 'Race Shop', location_name: 'Counter', location_code: 'RACE',
    });
    const responses = await Promise.all([
      app.inject({ method: 'POST', url: '/api/v1/setup', headers: { origin: 'http://localhost:80' }, payload: payload('Race One', 'race-one@example.test') }),
      app.inject({ method: 'POST', url: '/api/v1/setup', headers: { origin: 'http://localhost:80' }, payload: payload('Race Two', 'race-two@example.test') }),
    ]);
    expect(responses.map(response => response.statusCode).sort()).toEqual([201, 409]);
    const rejected = responses.find(response => response.statusCode === 409);
    expect(rejected?.json().error).toContain('Setup is already complete');
    const counts = (await sql<{ organizations: number; locations: number; users: number; admins: number }>`SELECT
      (SELECT count(*)::int FROM organizations) AS organizations,
      (SELECT count(*)::int FROM locations) AS locations,
      (SELECT count(*)::int FROM users) AS users,
      (SELECT count(*)::int FROM user_roles WHERE role_code='SuperAdmin') AS admins`.execute(db)).rows[0];
    expect(counts).toEqual({ organizations: 1, locations: 1, users: 1, admins: 1 });
    const status = await app.inject({ method: 'GET', url: '/api/v1/setup/status' });
    expect(status.json()).toEqual({ needs_setup: false, has_organization: true, has_location: true, has_branding: true, has_admin: true });
  });
});

describe('first-run setup wizard when a location code is already taken by an archived location', () => {
  let context: SetupContext | undefined;
  let orgId = '';
  let archivedLocationId = '';
  beforeAll(async () => {
    context = await startContext('archived', false);
    const { db } = context;
    const org = await sql<{ id: string }>`INSERT INTO organizations(name) VALUES ('Existing Shop') RETURNING id`.execute(db);
    orgId = org.rows[0]?.id ?? '';
    const location = await sql<{ id: string }>`INSERT INTO locations(organization_id, name, code, timezone, is_active, archived_at)
      VALUES (${orgId}, 'Old counter', 'MAIN', 'UTC', false, now()) RETURNING id`.execute(db);
    archivedLocationId = location.rows[0]?.id ?? '';
  });
  afterAll(async () => { if (context) await stopContext(context); });

  it('returns a clear 409 without partial rows, then accepts a different code', async () => {
    const { app, db } = context as SetupContext;
    const status = await app.inject({ method: 'GET', url: '/api/v1/setup/status' });
    expect(status.json()).toEqual({ needs_setup: true, has_organization: true, has_location: false, has_branding: false, has_admin: false });
    const payload = { display_name: 'Archived Admin', email: 'archived-admin@example.test', password: 'setup-test-password' };
    const taken = await app.inject({ method: 'POST', url: '/api/v1/setup', headers: { origin: 'http://localhost:80' }, payload });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toContain('Location code is already in use');
    const afterTaken = (await sql<{ users: number; branding: number; locations: number; setupAudits: number }>`SELECT
      (SELECT count(*)::int FROM users) AS users,
      (SELECT count(*)::int FROM branding_config) AS branding,
      (SELECT count(*)::int FROM locations) AS locations,
      (SELECT count(*)::int FROM audit_logs WHERE action IN ('organization.setup','user.bootstrap')) AS "setupAudits"`.execute(db)).rows[0];
    expect(afterTaken).toEqual({ users: 0, branding: 0, locations: 1, setupAudits: 0 });

    const created = await app.inject({ method: 'POST', url: '/api/v1/setup', headers: { origin: 'http://localhost:80' },
      payload: { ...payload, location_name: 'New counter', location_code: 'CNT' } });
    expect(created.statusCode).toBe(201);
    expect(created.json().organization_id).toBe(orgId);
    expect(created.json().location_id).not.toBe(archivedLocationId);
    const location = (await sql<{ name: string; code: string; is_active: boolean }>`SELECT name, code, is_active FROM locations
      WHERE id=${created.json().location_id}`.execute(db)).rows[0];
    expect(location).toEqual({ name: 'New counter', code: 'CNT', is_active: true });
    const orgRow = (await sql<{ name: string }>`SELECT name FROM organizations WHERE id=${orgId}`.execute(db)).rows[0];
    expect(orgRow).toEqual({ name: 'Existing Shop' });
    const branding = (await sql<{ brand_name: string }>`SELECT brand_name FROM branding_config WHERE organization_id=${orgId} AND location_id IS NULL`.execute(db)).rows[0];
    expect(branding).toEqual({ brand_name: 'Existing Shop' });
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
