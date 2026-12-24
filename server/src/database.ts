import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

export function createDatabase(connectionString: string): Kysely<unknown> {
  // Test files run in parallel, each on its own database; a capped pool keeps them under Postgres max_connections.
  // Six connections covers the lock-wait test in integration.test.ts, which holds one connection per waiting request.
  let testDatabase = false;
  try { testDatabase = decodeURIComponent(new URL(connectionString).pathname.slice(1)).endsWith('_test'); } catch { testDatabase = false; }
  return new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString, ...(testDatabase ? { max: 6 } : {}) }) }),
  });
}
