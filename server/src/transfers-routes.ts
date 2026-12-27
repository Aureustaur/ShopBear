import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';

// Routes for inter-location stock transfers.
export async function registerTransferRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  void app;
  void db;
}
