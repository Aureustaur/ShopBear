import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE pin_failures (
      lock_key text NOT NULL REFERENCES login_attempts(key) ON DELETE CASCADE,
      failed_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX pin_failures_window ON pin_failures (lock_key, failed_at);

    -- Older counters do not contain individual timestamps. Preserve their remaining
    -- failures conservatively for 15 minutes rather than opening a bypass on upgrade.
    INSERT INTO pin_failures (lock_key, failed_at)
    SELECT a.key, clock_timestamp()
    FROM login_attempts a CROSS JOIN LATERAL generate_series(1, LEAST(a.failures, 5))
    WHERE (a.locked_until > clock_timestamp())
       OR (a.locked_until IS NULL AND a.updated_at > clock_timestamp() - interval '15 minutes');
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE pin_failures`.execute(db);
}
