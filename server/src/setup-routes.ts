import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { z } from 'zod';
import { hashPassword, secret } from './auth.js';
import { PlatformError } from './platform.js';

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const str = { type: 'string' };
const boolean = { type: 'boolean' };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 409: error, 503: error };

const timezone = z.string().min(1).max(100).refine(value => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
}, 'Invalid time zone');

const setupInput = z.object({
  organization_name: z.string().trim().min(1).max(200).optional(),
  location_name: z.string().trim().min(1).max(200).optional(),
  location_code: z.string().trim().min(1).max(40).optional(),
  location_timezone: timezone.optional(),
  display_name: z.string().trim().min(1).max(200),
  email: z.email().max(254),
  password: z.string().min(12).max(1024),
}).strict();

const statusResponse = obj({
  needs_setup: boolean, has_organization: boolean, has_location: boolean, has_branding: boolean, has_admin: boolean,
}, ['needs_setup', 'has_organization', 'has_location', 'has_branding', 'has_admin']);

const setupBody = obj({
  organization_name: { type: 'string', minLength: 1, maxLength: 200 },
  location_name: { type: 'string', minLength: 1, maxLength: 200 },
  location_code: { type: 'string', minLength: 1, maxLength: 40 },
  location_timezone: { type: 'string', minLength: 1, maxLength: 100 },
  display_name: { type: 'string', minLength: 1, maxLength: 200 },
  email: { type: 'string', format: 'email', maxLength: 254 },
  password: { type: 'string', minLength: 12, maxLength: 1024 },
}, ['display_name', 'email', 'password']);

const setupResponse = obj({
  ok: boolean, organization_id: { type: 'string', format: 'uuid' }, location_id: { type: 'string', format: 'uuid' },
  user_id: { type: 'string', format: 'uuid' },
}, ['ok', 'organization_id', 'location_id', 'user_id']);

async function setupStatus(db: Kysely<unknown>): Promise<z.infer<typeof statusResponse>> {
  const row = (await sql<{ has_organization: boolean; has_location: boolean; has_branding: boolean; has_admin: boolean }>`SELECT
    EXISTS(SELECT 1 FROM organizations) AS has_organization,
    EXISTS(SELECT 1 FROM locations WHERE is_active AND archived_at IS NULL) AS has_location,
    EXISTS(SELECT 1 FROM branding_config WHERE location_id IS NULL) AS has_branding,
    EXISTS(SELECT 1 FROM users) AS has_admin`.execute(db)).rows[0];
  const hasOrganization = row?.has_organization ?? false;
  const hasLocation = row?.has_location ?? false;
  const hasBranding = row?.has_branding ?? false;
  const hasAdmin = row?.has_admin ?? false;
  return { needs_setup: !hasAdmin, has_organization: hasOrganization, has_location: hasLocation, has_branding: hasBranding, has_admin: hasAdmin };
}

export async function registerSetupRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  app.get('/api/v1/setup/status', {
    schema: { summary: 'Check whether first-run setup is needed (no sign-in required)', response: { 200: statusResponse, ...errors } },
  }, async request => {
    try {
      return await setupStatus(db);
    } catch (error) {
      request.log.error(error, 'Setup status check failed');
      throw new PlatformError('Setup status unavailable', 503);
    }
  });

  app.post('/api/v1/setup', {
    schema: { summary: 'Create the first administrator and default shop setup (only while no users exist)', body: setupBody, response: { 201: setupResponse, ...errors } },
  }, async (request, reply) => {
    secret();
    const input = setupInput.parse(request.body);
    const passwordHash = await hashPassword(input.password);
    const created = await db.transaction().execute(async trx => {
      await sql`SELECT pg_advisory_xact_lock(73421723)`.execute(trx);
      const existingUsers = (await sql`SELECT 1 FROM users LIMIT 1`.execute(trx)).rows.length;
      if (existingUsers) throw new PlatformError('Setup is already complete. Sign in with an existing account.', 409);
      const existingOrg = (await sql<{ id: string; name: string }>`SELECT id, name FROM organizations LIMIT 1`.execute(trx)).rows[0];
      let orgId: string;
      let organizationName: string;
      if (existingOrg) {
        orgId = existingOrg.id;
        organizationName = existingOrg.name;
      } else {
        organizationName = input.organization_name ?? 'ShopBear';
        const insertedOrg = (await sql<{ id: string }>`INSERT INTO organizations(name) VALUES (${organizationName}) RETURNING id`.execute(trx)).rows[0];
        if (!insertedOrg) throw new Error('Could not create the organization');
        orgId = insertedOrg.id;
      }
      let locationId: string;
      const existingLocation = (await sql<{ id: string }>`SELECT id FROM locations
        WHERE organization_id=${orgId} AND is_active AND archived_at IS NULL ORDER BY created_at LIMIT 1`.execute(trx)).rows[0];
      if (existingLocation) {
        locationId = existingLocation.id;
      } else {
        const locationCode = input.location_code ?? 'MAIN';
        const codeTaken = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations
          WHERE organization_id=${orgId} AND code=${locationCode}) AS ok`.execute(trx)).rows[0]?.ok;
        if (codeTaken) throw new PlatformError('Location code is already in use. Choose another code.', 409);
        const insertedLocation = (await sql<{ id: string }>`INSERT INTO locations(organization_id, name, code, timezone)
          VALUES (${orgId}, ${input.location_name ?? 'Main location'}, ${locationCode}, ${input.location_timezone ?? 'UTC'})
          RETURNING id`.execute(trx)).rows[0];
        if (!insertedLocation) throw new Error('Could not create the first location');
        locationId = insertedLocation.id;
      }
      const existingBranding = (await sql<{ id: string }>`SELECT id FROM branding_config
        WHERE organization_id=${orgId} AND location_id IS NULL`.execute(trx)).rows[0];
      if (!existingBranding) {
        await sql`INSERT INTO branding_config
          (organization_id, brand_name, primary_color, primary_foreground, accent, background, surface, text_color, muted, success, warning, danger,
           receipt_header, receipt_footer, invoice_header, invoice_footer, email_footer)
          VALUES (${orgId}, ${organizationName}, '#f59e0b', '#111318', '#fbbf24', '#16181d', '#1e2129',
            '#e2e8f0', '#94a3b8', '#22c55e', '#f59e0b', '#ef4444', '', '', '', '', '')`.execute(trx);
      }
      const user = (await sql<{ id: string }>`INSERT INTO users(organization_id, display_name, email, password_hash, default_location_id)
        VALUES (${orgId}, ${input.display_name}, ${input.email.trim()}, ${passwordHash}, ${locationId}) RETURNING id`.execute(trx)).rows[0];
      if (!user) throw new Error('Could not create the first administrator');
      await sql`INSERT INTO user_roles(user_id, role_code, location_id) VALUES (${user.id}, 'SuperAdmin', NULL)`.execute(trx);
      await sql`INSERT INTO audit_logs(organization_id, location_id, actor_type, action, entity_type, entity_id, after)
        VALUES (${orgId}, ${locationId}, 'system', 'organization.setup', 'organization', ${orgId},
          ${JSON.stringify({ name: organizationName, location_id: locationId })}::jsonb)`.execute(trx);
      await sql`INSERT INTO audit_logs(organization_id, location_id, actor_type, action, entity_type, entity_id, after)
        VALUES (${orgId}, ${locationId}, 'system', 'user.bootstrap', 'user', ${user.id},
          ${JSON.stringify({ display_name: input.display_name, email: input.email.trim(), role: 'SuperAdmin' })}::jsonb)`.execute(trx);
      return { ok: true, organization_id: orgId, location_id: locationId, user_id: user.id };
    });
    return reply.code(201).send(created);
  });
}
