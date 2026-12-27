import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';

// Routes for the first-run setup wizard.
export async function registerSetupRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  void app;
  void db;
}
