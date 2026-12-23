import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { can, requirePermission, authenticate } from './auth.js';
import { brandingInput, createLocationInput, updateLocationInput, getBranding, setBranding, listLocations,
  createLocation, updateLocation, saveMedia, getMedia, PlatformError, uuid, type AuditContext } from './platform.js';

const nullableString = { type: ['string', 'null'] };
const brandingProperties = Object.fromEntries([
  'brand_name', 'legal_name', 'logo_asset_id', 'favicon_asset_id', 'receipt_logo_asset_id', 'primary', 'primary_foreground',
  'accent', 'background', 'surface', 'text', 'muted', 'success', 'warning', 'danger', 'receipt_header', 'receipt_footer',
  'invoice_header', 'invoice_footer', 'email_footer', 'support_email', 'support_phone', 'website', 'tax_id',
].map((key) => [key, nullableString]));
const publicBrandingFields = [
  'brand_name', 'favicon_asset_id', 'primary', 'primary_foreground', 'accent', 'background',
  'surface', 'text', 'muted', 'success', 'warning', 'danger',
] as const;
const publicBrandingResponse = { type: 'object', additionalProperties: false, properties: {
  ...Object.fromEntries(publicBrandingFields.map((key) => [key, nullableString])), logo_url: nullableString,
} };
const brandingResponse = { type: 'object', additionalProperties: false, properties: {
  ...brandingProperties, logo_url: nullableString, warnings: { type: 'array', items: { type: 'string' } },
} };
const brandingQuery = { type: 'object', properties: { location_id: { type: 'string', format: 'uuid' } }, additionalProperties: false };
const locationProperties = {
  name: { type: 'string', minLength: 1, maxLength: 200 }, code: { type: 'string', minLength: 1, maxLength: 40 },
  timezone: { type: 'string', minLength: 1, maxLength: 100 }, is_active: { type: 'boolean' },
  ...Object.fromEntries(['address_line1', 'address_line2', 'city', 'region', 'county', 'postal_code', 'country', 'phone', 'email'].map((key) => [key, nullableString])),
};
const locationResponse = { type: 'object', additionalProperties: true, properties: { id: { type: 'string', format: 'uuid' }, ...locationProperties } };
const idParams = { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } };
const responseError = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] };
const responses = { 400: responseError, 404: responseError, 409: responseError, 503: responseError };
const context = (request: FastifyRequest): AuditContext => {
  const p = principal(request);
  return { requestId: request.id, ip: request.ip, actorUserId: p?.kind === 'session' ? p.userId : undefined, actorType: p?.kind === 'api_key' ? 'api_key' : p ? 'user' : 'system' };
};

export async function registerPlatformRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const listeners = new Set<(locationId: string | null) => void>();
  app.addHook('onClose', async () => { listeners.clear(); });
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: error.issues.map((issue) => issue.message).join('; ') });
    if (error instanceof PlatformError) return reply.code(error.status).send({ error: error.message });
    if (error instanceof Error && 'code' in error && error.code === '23505') return reply.code(409).send({ error: 'A record with that value already exists' });
    if (error instanceof Error && 'validation' in error && error.validation) return reply.code(400).send({ error: error.message });
    if (error instanceof Error && 'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    request.log.error(error);
    return reply.code(500).send({ error: 'Internal server error' });
  });

  app.get('/api/v1/branding', { schema: {
    summary: 'Get public effective branding', querystring: brandingQuery,
    response: { 200: publicBrandingResponse, ...responses },
  } }, async (request) => {
    const query = z.object({ location_id: uuid.optional() }).strict().parse(request.query);
    const branding = await getBranding(db, query.location_id ?? null);
    return { ...Object.fromEntries(publicBrandingFields.map((key) => [key, branding[key]])), logo_url: branding.logo_url };
  });
  app.get('/api/v1/settings/branding', { schema: {
    summary: 'Get branding settings',
    querystring: brandingQuery, response: { 200: brandingResponse, ...responses },
  } }, async (request) => {
    const query = z.object({ location_id: uuid.optional() }).strict().parse(request.query);
    await requirePermission(db, principal(request), 'settings.branding.read', query.location_id ?? null);
    return getBranding(db, query.location_id ?? null);
  });
  app.put('/api/v1/settings/branding', { schema: {
    summary: 'Update branding',
    body: { type: 'object', required: ['location_id'], additionalProperties: false, properties: { location_id: nullableString, ...brandingProperties } },
    response: { 200: brandingResponse, ...responses },
  } }, async (request) => {
    const input = brandingInput.parse(request.body);
    await requirePermission(db, principal(request), 'settings.branding.write', input.location_id);
    const result = await setBranding(db, input, context(request));
    for (const notify of listeners) notify(input.location_id);
    return result;
  });
  app.get('/api/v1/branding/events', { schema: { summary: 'Stream branding.updated events', response: { 200: { type: 'string' } } } }, async (request, reply) => {
    const p = principal(request);
    if (!p || p.kind !== 'session') throw new PlatformError('Sign in required', 401);
    await requirePermission(db, p, 'locations.read', p.locationId);
    const token = request.headers.cookie?.split(';').map(v => v.trim()).find(v => v.startsWith('shopbear_session='))?.slice('shopbear_session='.length);
    if (!token) throw new PlatformError('Session cookie required', 401);
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    reply.raw.write(': connected\n\n');
    const listener = (locationId: string | null) => { void (async () => {
      const current = await authenticate(db, token);
      if (!current || current.kind !== 'session') { reply.raw.end(); return; }
      if (locationId === null || await can(db, current, 'locations.read', locationId)) reply.raw.write(`event: branding.updated\ndata: ${JSON.stringify({ location_id: locationId })}\n\n`);
    })().catch(() => reply.raw.end()); };
    listeners.add(listener);
    const keepAlive = setInterval(() => { void authenticate(db, token).then(current => { if (!current) reply.raw.end(); else reply.raw.write(': keepalive\n\n'); }).catch(() => reply.raw.end()); }, 25000);
    reply.raw.on('close', () => { clearInterval(keepAlive); listeners.delete(listener); });
  });
  app.get('/api/v1/locations', { schema: { summary: 'List non-archived locations', response: { 200: { type: 'array', items: locationResponse }, ...responses } } }, async (request) => {
    const p = principal(request); if (!p) throw new PlatformError('Sign in required', 401);
    const locations = await listLocations(db);
    const allowed = await Promise.all(locations.map(async location => typeof location.id === 'string' && await can(db, p, 'locations.read', location.id) ? location : null));
    return allowed.filter(location => location !== null);
  });
  app.get('/api/v1/locations/:id', { schema: { summary: 'Get a non-archived location', params: idParams, response: { 200: locationResponse, ...responses } } }, async (request) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    await requirePermission(db, principal(request), 'locations.read', id);
    const location = (await listLocations(db)).find((row) => row.id === id);
    if (!location) throw new PlatformError('Location not found', 404);
    return location;
  });
  app.post('/api/v1/locations', { schema: {
    summary: 'Create location', body: { type: 'object', additionalProperties: false, required: ['name', 'code'], properties: locationProperties },
    response: { 201: locationResponse, ...responses },
  } }, async (request, reply) => {
    await requirePermission(db, principal(request), 'locations.write', null);
    return reply.code(201).send(await createLocation(db, createLocationInput.parse(request.body), context(request)));
  });
  app.put('/api/v1/locations/:id', { schema: {
    summary: 'Update location', params: idParams, body: { type: 'object', additionalProperties: false, properties: locationProperties },
    response: { 200: locationResponse, ...responses },
  } }, async (request) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    await requirePermission(db, principal(request), 'locations.write', id);
    return updateLocation(db, id, updateLocationInput.parse(request.body), context(request));
  });
  app.delete('/api/v1/locations/:id', { schema: { summary: 'Archive location', params: idParams, response: { 200: locationResponse, ...responses } } }, async (request) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    await requirePermission(db, principal(request), 'locations.write', id);
    return updateLocation(db, id, {}, context(request), true);
  });
  const uploadSchema = z.object({ filename: z.string().min(1).max(255), mime_type: z.enum(['image/png', 'image/jpeg', 'image/webp']),
    data_base64: z.string().min(1).max(2796204).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/), location_id: uuid.nullable().optional() }).strict();
  app.post('/api/v1/media', { bodyLimit: 2800000, schema: {
    summary: 'Upload an image, maximum 2 MiB', body: { type: 'object', additionalProperties: false,
      required: ['filename', 'mime_type', 'data_base64'], properties: { filename: { type: 'string', minLength: 1, maxLength: 255 },
        mime_type: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp'] }, data_base64: { type: 'string', maxLength: 2796204 }, location_id: nullableString } },
    response: { 201: { type: 'object', additionalProperties: true, properties: { id: { type: 'string' }, url: { type: 'string' } } }, ...responses },
  } }, async (request, reply) => {
    const input = uploadSchema.parse(request.body);
    await requirePermission(db, principal(request), 'settings.branding.write', input.location_id ?? null);
    const row = await saveMedia(db, Buffer.from(input.data_base64, 'base64'), input.mime_type, input.filename, input.location_id ?? null, context(request));
    return reply.code(201).send(row);
  });
  app.get('/api/v1/media/:id', { schema: { summary: 'Get a branding image', params: idParams, response: { 200: { type: 'string', format: 'binary' }, ...responses } } }, async (request, reply) => {
    const { id } = z.object({ id: uuid }).parse(request.params);
    const asset = await getMedia(db, id);
    if (!asset) throw new PlatformError('Media not found', 404);
    return reply.type(asset.mime_type).header('X-Content-Type-Options', 'nosniff').header('Content-Security-Policy', "default-src 'none'; sandbox").send(asset.content);
  });
}
