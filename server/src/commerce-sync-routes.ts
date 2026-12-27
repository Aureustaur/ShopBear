import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';

// Routes for outbound commerce sync and store connector settings.
export async function registerCommerceSyncRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  void app;
  void db;
}
