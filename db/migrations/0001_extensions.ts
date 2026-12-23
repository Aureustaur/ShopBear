import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE EXTENSION citext`.execute(db);
  await sql`CREATE EXTENSION pg_trgm`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP EXTENSION pg_trgm`.execute(db);
  await sql`DROP EXTENSION citext`.execute(db);
}
