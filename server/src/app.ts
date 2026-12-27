import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { registerPlatformRoutes } from './platform-routes.js';
import { registerAuth } from './auth-routes.js';
import { registerCrmRoutes } from './crm-routes.js';
import { registerInventoryRoutes } from './inventory-routes.js';
import { registerWorkOrderRoutes } from './work-orders-routes.js';
import { registerProcurementRoutes } from './procurement-routes.js';
import { registerPosRoutes } from './pos-routes.js';
import { registerTaxRoutes } from './tax-routes.js';
import { registerInvoiceRoutes } from './invoices-routes.js';
import { registerInvoiceDeliveryRoutes } from './invoice-delivery-routes.js';
import { registerTimeclockRoutes } from './timeclock-routes.js';
import { registerExpenseRoutes } from './expenses-routes.js';
import { registerReportRoutes } from './reports-routes.js';
import { registerFulfillmentRoutes } from './fulfillment-routes.js';
import { registerBackupRoutes } from './backups-routes.js';
import { registerCommerceSyncRoutes } from './commerce-sync-routes.js';
import { registerSetupRoutes } from './setup-routes.js';
import { registerTransferRoutes } from './transfers-routes.js';

const healthResponse = z.object({
  status: z.enum(['ok', 'unavailable']),
  database: z.enum(['connected', 'unavailable']),
});

const healthResponseJsonSchema = {
  type: 'object',
  required: ['status', 'database'],
  properties: {
    status: { type: 'string', enum: ['ok', 'unavailable'] },
    database: { type: 'string', enum: ['connected', 'unavailable'] },
  },
} as const;

export async function buildApp(db: Kysely<unknown>) {
  const app = Fastify({ logger: true });
  await app.register(swagger, {
    openapi: {
      info: { title: 'ShopBear API', version: '0.1.0' },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/api/v1/docs' });

  app.get('/api/v1/openapi.json', { schema: { hide: true } }, async () => app.swagger());
  app.get('/api/v1/health', {
    schema: {
      summary: 'Check API and database health',
      response: { 200: healthResponseJsonSchema, 503: healthResponseJsonSchema },
    },
  }, async (_request, reply) => {
    try {
      await sql`SELECT 1`.execute(db);
      return healthResponse.parse({ status: 'ok', database: 'connected' });
    } catch (error) {
      app.log.error(error, 'Database health check failed');
      return reply.code(503).send(healthResponse.parse({ status: 'unavailable', database: 'unavailable' }));
    }
  });
  await registerAuth(app, db);
  await registerPlatformRoutes(app, db);
  await registerCrmRoutes(app, db);
  await registerInventoryRoutes(app, db);
  await registerWorkOrderRoutes(app, db);
  await registerProcurementRoutes(app, db);
  await registerPosRoutes(app, db);
  await registerTaxRoutes(app, db);
  await registerInvoiceRoutes(app, db);
  await registerInvoiceDeliveryRoutes(app, db);
  await registerTimeclockRoutes(app, db);
  await registerExpenseRoutes(app, db);
  await registerReportRoutes(app, db);
  await registerFulfillmentRoutes(app, db);
  await registerBackupRoutes(app, db);
  await registerCommerceSyncRoutes(app, db);
  await registerSetupRoutes(app, db);
  await registerTransferRoutes(app, db);
  return app;
}
