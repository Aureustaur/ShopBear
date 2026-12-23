import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

export function createDatabase(connectionString: string): Kysely<unknown> {
  return new Kysely<unknown>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString }) }),
  });
}
