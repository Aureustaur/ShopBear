import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { sql, type Kysely } from 'kysely';
import { createDatabase } from '../src/database.js';
import { migrate } from '../src/migrations.js';
import { seed } from '../src/seed.js';
import { postAllLedgerPostings, startLedgerPostingScheduler } from '../src/ledger.js';
import { processAllDueCommerceSync, startCommerceSyncScheduler } from '../src/commerce-sync.js';

// A new database on the dedicated test server keeps this file independent of other workers.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `schedulers_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let org = '';
let locA = '';
let locB = '';
let locArchived = '';
let locInactive = '';
let store: Server | undefined;
let storeUrl = '';
let storeMode: 'ok' | 'fail' | 'slow' = 'ok';
const received: string[] = [];
let activeStoreRequests = 0;
let maxActiveStoreRequests = 0;

async function waitFor(check: () => Promise<boolean> | boolean, label: string): Promise<void> {
  for (let index = 0; index < 120; index++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

type CapturedInterval = {
  fn: () => void; ms: number | undefined;
  timer: { unref: ReturnType<typeof vi.fn>; ref: ReturnType<typeof vi.fn> };
};

function captureIntervals(): {
  scheduled: CapturedInterval[];
  clearSpy: ReturnType<typeof vi.spyOn>;
  restore: () => void;
} {
  const scheduled: CapturedInterval[] = [];
  const setSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: (...args: unknown[]) => unknown, ms?: number) => {
    const timer = { unref: vi.fn(), ref: vi.fn() };
    scheduled.push({ fn: () => { void callback(); }, ms, timer });
    return timer as unknown as NodeJS.Timeout;
  }) as unknown as typeof setInterval);
  const clearSpy = vi.spyOn(globalThis, 'clearInterval').mockImplementation((() => undefined) as unknown as typeof clearInterval);
  return { scheduled, clearSpy, restore: () => { setSpy.mockRestore(); clearSpy.mockRestore(); } };
}

describe('automatic ledger and commerce sync schedulers', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: testUrl });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
    } finally { await admin.end(); }

    store = createServer((request: IncomingMessage, response: ServerResponse) => {
      activeStoreRequests += 1;
      maxActiveStoreRequests = Math.max(maxActiveStoreRequests, activeStoreRequests);
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'));
        const send = () => {
          try {
            response.writeHead(storeMode === 'fail' ? 500 : 200, { 'Content-Type': 'text/plain' });
            response.end(storeMode === 'fail' ? 'store down' : 'ok');
          } finally {
            activeStoreRequests -= 1;
          }
        };
        if (storeMode === 'slow') setTimeout(send, 150);
        else send();
      });
    });
    await new Promise<void>(resolve => { store?.listen(0, '127.0.0.1', () => resolve()); });
    const address = store.address() as AddressInfo;
    storeUrl = `http://127.0.0.1:${address.port}/shopbear/sync`;

    db = createDatabase(isolatedUrl.toString());
    const database = db;
    await migrate(database, 'up');
    await seed(database);
    const seeded = (await sql<{ id: string; organization_id: string }>`SELECT id, organization_id FROM locations ORDER BY created_at LIMIT 1`.execute(database)).rows[0];
    if (!seeded) throw new Error('Seeded location missing');
    org = seeded.organization_id;
    locA = seeded.id;
    const makeLocation = async (name: string, code: string, archived = false) => {
      const row = (await sql<{ id: string }>`INSERT INTO locations(organization_id, name, code, timezone, archived_at)
        VALUES (${org}, ${name}, ${code}, 'UTC', CASE WHEN ${archived} THEN now() ELSE NULL END) RETURNING id`.execute(database)).rows[0];
      if (!row) throw new Error(`Location ${code} missing`);
      return row.id;
    };
    locB = await makeLocation('Scheduler branch', 'SCH-B');
    locArchived = await makeLocation('Archived scheduler branch', 'SCH-C', true);
    locInactive = (await sql<{ id: string }>`INSERT INTO locations(organization_id, name, code, timezone, is_active)
      VALUES (${org}, 'Inactive scheduler branch', 'SCH-D', 'UTC', false) RETURNING id`.execute(database)).rows[0]?.id ?? '';
    await sql`INSERT INTO commerce_connectors(organization_id, location_id, platform, webhook_url, secret, enabled)
      VALUES (${org}, ${locA}, 'custom', ${storeUrl}, 'scheduler-secret', true),
        (${org}, ${locB}, 'custom', ${storeUrl}, 'scheduler-secret', true)`.execute(database);
  });

  afterAll(async () => {
    try {
      if (store) {
        store.closeAllConnections();
        await new Promise<void>(resolve => { store?.close(() => resolve()); });
      }
      if (db) await db.destroy();
    } finally {
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try {
          await admin.connect();
          await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${databaseName}' AND pid<>pg_backend_pid()`);
          await admin.query(`DROP DATABASE "${databaseName}"`);
        } finally { await admin.end(); }
      }
    }
  });

  it('posts automatic ledger entries through locked dates and isolates per-location failures', async () => {
    if (!db) throw new Error('Scheduler test setup failed');
    const database = db;
    const addExpense = async (location: string, date: string, description: string, amount: string) => {
      const row = (await sql<{ id: string }>`INSERT INTO expenses(organization_id, location_id, expense_date, category, description, amount)
        VALUES (${org}, ${location}, ${date}::date, 'supplies', ${description}, ${amount}::numeric) RETURNING id`.execute(database)).rows[0];
      if (!row) throw new Error('Expense insert failed');
      return row.id;
    };
    const sourceIds = async () => (await sql<{ source_id: string }>`SELECT source_id FROM journal_entries
      WHERE organization_id=${org} AND automatic=true`.execute(database)).rows.map(row => row.source_id);

    await sql`INSERT INTO manual_period_events(organization_id, location_id, event_type, closed_through)
      VALUES (${org}, ${locA}, 'close', '2026-03-31')`.execute(database);
    const lockedA = await addExpense(locA, '2026-03-10', 'Locked expense', '10.00');
    const openA = await addExpense(locA, '2026-04-05', 'Open expense A', '20.00');
    const openB = await addExpense(locB, '2026-04-06', 'Open expense B', '30.00');
    const archivedC = await addExpense(locArchived, '2026-04-07', 'Archived expense', '40.00');
    const inactiveD = await addExpense(locInactive, '2026-04-08', 'Inactive expense', '50.00');

    const first = await postAllLedgerPostings(database, '2026-04-30');
    expect(first).toEqual({ through_date: '2026-04-30', location_count: 2, posted_count: 2, skipped_locked: 1 });
    const firstSources = await sourceIds();
    expect(firstSources).toEqual(expect.arrayContaining([openA, openB]));
    expect(firstSources).toHaveLength(2);
    expect(firstSources).not.toContain(lockedA);
    expect(firstSources).not.toContain(archivedC);
    expect(firstSources).not.toContain(inactiveD);

    const runAudits = (await sql<{ location_id: string; actor_type: string; after: { automatic: boolean; posted_count: number; skipped_locked: number } }>`
      SELECT location_id, actor_type, after FROM audit_logs
      WHERE organization_id=${org} AND action='ledger.postings.run' AND entity_type='location'`.execute(database)).rows;
    expect(runAudits).toHaveLength(2);
    expect(runAudits.find(row => row.location_id === locA)).toMatchObject({
      actor_type: 'system', after: { automatic: true, posted_count: 1, skipped_locked: 1 },
    });
    expect(runAudits.find(row => row.location_id === locB)).toMatchObject({
      actor_type: 'system', after: { automatic: true, posted_count: 1, skipped_locked: 0 },
    });

    // A database failure at one location rolls back only that location; the other still posts.
    const newA = await addExpense(locA, '2026-04-10', 'Open after close', '15.00');
    const newB = await addExpense(locB, '2026-04-11', 'Failing location expense', '25.00');
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await sql.raw(`CREATE OR REPLACE FUNCTION test_fail_journal() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.location_id = '${locB}'::uuid THEN RAISE EXCEPTION 'Test journal posting failure'; END IF;
          RETURN NEW;
        END $$`).execute(database);
      await sql.raw('CREATE TRIGGER test_fail_journal_trigger BEFORE INSERT ON journal_entries FOR EACH ROW EXECUTE FUNCTION test_fail_journal()').execute(database);
      const isolated = await postAllLedgerPostings(database, '2026-04-30');
      expect(isolated).toEqual({ through_date: '2026-04-30', location_count: 1, posted_count: 1, skipped_locked: 1 });
      const afterFailure = await sourceIds();
      expect(afterFailure).toContain(newA);
      expect(afterFailure).not.toContain(newB);
      expect(errorSpy.mock.calls.some(call => String(call[0]).includes('Ledger posting failed') && call.includes(locB))).toBe(true);
    } finally {
      errorSpy.mockRestore();
      await sql`DROP TRIGGER IF EXISTS test_fail_journal_trigger ON journal_entries`.execute(database);
      await sql`DROP FUNCTION IF EXISTS test_fail_journal()`.execute(database);
    }

    // After the failure is gone, the next run posts the waiting location.
    const recovered = await postAllLedgerPostings(database, '2026-04-30');
    expect(recovered).toEqual({ through_date: '2026-04-30', location_count: 2, posted_count: 1, skipped_locked: 1 });
    expect(await sourceIds()).toContain(newB);
  });

  it('runs one ledger scheduler tick and stops cleanly', async () => {
    if (!db) throw new Error('Scheduler test setup failed');
    const database = db;
    const expense = (await sql<{ id: string }>`INSERT INTO expenses(organization_id, location_id, expense_date, category, description, amount)
      VALUES (${org}, ${locA}, CURRENT_DATE, 'supplies', 'Scheduler tick expense', 5.00) RETURNING id`.execute(database)).rows[0];
    if (!expense) throw new Error('Expense insert failed');
    const timers = captureIntervals();
    try {
      const stop = startLedgerPostingScheduler(database);
      expect(timers.scheduled).toHaveLength(1);
      expect(timers.scheduled[0]?.ms).toBe(60_000);
      expect(timers.scheduled[0]?.timer.unref).toHaveBeenCalledTimes(1);
      timers.scheduled[0]?.fn();
      await waitFor(async () => {
        const row = (await sql<{ id: string }>`SELECT id FROM journal_entries
          WHERE organization_id=${org} AND location_id=${locA} AND source_type='expense' AND source_id=${expense.id}`.execute(database)).rows[0];
        return Boolean(row);
      }, 'scheduler ledger posting');
      stop();
      expect(timers.clearSpy).toHaveBeenCalledWith(timers.scheduled[0]?.timer);
    } finally {
      timers.restore();
    }
  });

  it('retries due commerce sync jobs with growing delay and stops after five attempts', async () => {
    if (!db) throw new Error('Scheduler test setup failed');
    const database = db;
    const insertJob = async (location: string) => {
      const payload = { event: 'stock.update', location_id: location, marker: `retry-${Math.random()}` };
      const row = (await sql<{ id: string }>`INSERT INTO commerce_sync_jobs(organization_id, location_id, job_type, payload)
        VALUES (${org}, ${location}, 'stock_snapshot', ${JSON.stringify(payload)}::jsonb) RETURNING id`.execute(database)).rows[0];
      if (!row) throw new Error('Commerce sync job insert failed');
      return row.id;
    };
    const jobState = async (id: string) => (await sql<{ status: string; attempts: number; last_error: string | null; next_seconds: number | null; sent_at: string | null }>`
      SELECT status, attempts, last_error, sent_at,
        EXTRACT(EPOCH FROM (next_attempt_at - now()))::float AS next_seconds
      FROM commerce_sync_jobs WHERE id=${id}`.execute(database)).rows[0];

    storeMode = 'fail';
    received.length = 0;
    const retryJob = await insertJob(locA);
    const first = await processAllDueCommerceSync(database);
    expect(first).toEqual({ location_count: 1, processed: 1, sent: 0, failed: 0 });
    const firstState = await jobState(retryJob);
    expect(firstState).toMatchObject({ status: 'pending', attempts: 1, sent_at: null });
    expect(firstState?.last_error).toContain('500');
    expect(firstState?.next_seconds).toBeGreaterThan(45);
    expect(firstState?.next_seconds).toBeLessThan(75);

    // Not due yet: a second run sends nothing.
    const immediate = await processAllDueCommerceSync(database);
    expect(immediate).toEqual({ location_count: 0, processed: 0, sent: 0, failed: 0 });
    expect(received).toHaveLength(1);

    for (let attempt = 2; attempt <= 5; attempt++) {
      await sql`UPDATE commerce_sync_jobs SET next_attempt_at=now() - interval '1 second' WHERE id=${retryJob}`.execute(database);
      const retried = await processAllDueCommerceSync(database);
      const state = await jobState(retryJob);
      expect(state?.attempts).toBe(attempt);
      if (attempt < 5) {
        expect(retried).toEqual({ location_count: 1, processed: 1, sent: 0, failed: 0 });
        expect(state).toMatchObject({ status: 'pending' });
        expect(state?.last_error).toContain('500');
        expect(state?.next_seconds).toBeGreaterThan(attempt * 60 - 25);
        expect(state?.next_seconds).toBeLessThan(attempt * 60 + 25);
      } else {
        expect(retried).toEqual({ location_count: 1, processed: 1, sent: 0, failed: 1 });
        expect(state).toMatchObject({ status: 'failed', attempts: 5, next_seconds: null });
        expect(state?.last_error).toContain('500');
      }
    }
    expect(received).toHaveLength(5);

    // A failed job is not selected again, even with a past next attempt time.
    await sql`UPDATE commerce_sync_jobs SET next_attempt_at=now() - interval '1 second' WHERE id=${retryJob}`.execute(database);
    const exhausted = await processAllDueCommerceSync(database);
    expect(exhausted).toEqual({ location_count: 0, processed: 0, sent: 0, failed: 0 });
  });

  it('sends due jobs and isolates retries and failures between locations', async () => {
    if (!db) throw new Error('Scheduler test setup failed');
    const database = db;
    const insertJob = async (location: string) => {
      const payload = { event: 'stock.update', location_id: location };
      const row = (await sql<{ id: string }>`INSERT INTO commerce_sync_jobs(organization_id, location_id, job_type, payload)
        VALUES (${org}, ${location}, 'stock_snapshot', ${JSON.stringify(payload)}::jsonb) RETURNING id`.execute(database)).rows[0];
      if (!row) throw new Error('Commerce sync job insert failed');
      return row.id;
    };
    const jobState = async (id: string) => (await sql<{ status: string; attempts: number; last_error: string | null; next_attempt_at: string | null; sent_at: string | null }>`
      SELECT status, attempts, last_error, next_attempt_at::text AS next_attempt_at, sent_at::text AS sent_at
      FROM commerce_sync_jobs WHERE id=${id}`.execute(database)).rows[0];

    storeMode = 'ok';
    received.length = 0;
    const successJob = await insertJob(locA);
    const sent = await processAllDueCommerceSync(database);
    expect(sent).toEqual({ location_count: 1, processed: 1, sent: 1, failed: 0 });
    expect(await jobState(successJob)).toMatchObject({ status: 'sent', attempts: 1, last_error: null });
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0] ?? '{}')).toMatchObject({ event: 'stock.update', location_id: locA });
    const sendAudit = (await sql<{ actor_type: string; entity_id: string }>`SELECT actor_type, entity_id FROM audit_logs
      WHERE organization_id=${org} AND action='commerce_sync.send' AND entity_id=${successJob}`.execute(database)).rows[0];
    expect(sendAudit).toEqual({ actor_type: 'system', entity_id: successJob });

    // A location-level database failure is caught; the other location still sends.
    const jobA = await insertJob(locA);
    const jobB = await insertJob(locB);
    const jobArchived = await insertJob(locArchived);
    received.length = 0;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await sql.raw(`CREATE OR REPLACE FUNCTION test_fail_sync_job() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF OLD.location_id = '${locB}'::uuid THEN RAISE EXCEPTION 'Test commerce sync failure'; END IF;
          RETURN NEW;
        END $$`).execute(database);
      await sql.raw('CREATE TRIGGER test_fail_sync_job_trigger BEFORE UPDATE ON commerce_sync_jobs FOR EACH ROW EXECUTE FUNCTION test_fail_sync_job()').execute(database);
      const isolated = await processAllDueCommerceSync(database);
      expect(isolated).toEqual({ location_count: 2, processed: 1, sent: 1, failed: 0 });
      expect(await jobState(jobA)).toMatchObject({ status: 'sent', attempts: 1 });
      expect(await jobState(jobB)).toMatchObject({ status: 'pending', attempts: 0, next_attempt_at: null });
      expect(await jobState(jobArchived)).toMatchObject({ status: 'pending', attempts: 0, next_attempt_at: null });
      expect(received).toHaveLength(1);
      expect(JSON.parse(received[0] ?? '{}')).toMatchObject({ location_id: locA });
      expect(errorSpy.mock.calls.some(call => String(call[0]).includes('Commerce sync job processing failed') && call.includes(locB))).toBe(true);
    } finally {
      errorSpy.mockRestore();
      await sql`DROP TRIGGER IF EXISTS test_fail_sync_job_trigger ON commerce_sync_jobs`.execute(database);
      await sql`DROP FUNCTION IF EXISTS test_fail_sync_job()`.execute(database);
    }

    // After the failure is gone, the waiting location's job sends. Archived locations stay untouched.
    const recovered = await processAllDueCommerceSync(database);
    expect(recovered).toEqual({ location_count: 1, processed: 1, sent: 1, failed: 0 });
    expect(await jobState(jobB)).toMatchObject({ status: 'sent', attempts: 1 });
    expect(await jobState(jobArchived)).toMatchObject({ status: 'pending', attempts: 0 });

    // A disabled connector fails only its own job while another location still sends.
    await sql`UPDATE commerce_connectors SET enabled=false WHERE location_id=${locB}`.execute(database);
    const jobNextA = await insertJob(locA);
    const jobDisabledB = await insertJob(locB);
    received.length = 0;
    const mixed = await processAllDueCommerceSync(database);
    expect(mixed).toEqual({ location_count: 2, processed: 2, sent: 1, failed: 1 });
    expect(await jobState(jobNextA)).toMatchObject({ status: 'sent', attempts: 1 });
    expect(await jobState(jobDisabledB)).toMatchObject({ status: 'failed', attempts: 1, next_attempt_at: null });
    expect((await jobState(jobDisabledB))?.last_error).toContain('not configured or is disabled');
    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0] ?? '{}')).toMatchObject({ location_id: locA });
  });

  it('runs one commerce scheduler tick at a time and stops cleanly', async () => {
    if (!db) throw new Error('Scheduler test setup failed');
    const database = db;
    await sql`UPDATE commerce_connectors SET enabled=true WHERE location_id=${locB}`.execute(database);
    const insertJob = async (location: string) => {
      const payload = { event: 'stock.update', location_id: location };
      const row = (await sql<{ id: string }>`INSERT INTO commerce_sync_jobs(organization_id, location_id, job_type, payload)
        VALUES (${org}, ${location}, 'stock_snapshot', ${JSON.stringify(payload)}::jsonb) RETURNING id`.execute(database)).rows[0];
      if (!row) throw new Error('Commerce sync job insert failed');
      return row.id;
    };
    const tickA = await insertJob(locA);
    const tickB = await insertJob(locB);
    storeMode = 'slow';
    received.length = 0;
    activeStoreRequests = 0;
    maxActiveStoreRequests = 0;
    const timers = captureIntervals();
    try {
      const stop = startCommerceSyncScheduler(database);
      expect(timers.scheduled).toHaveLength(1);
      expect(timers.scheduled[0]?.ms).toBe(60_000);
      expect(timers.scheduled[0]?.timer.unref).toHaveBeenCalledTimes(1);
      // Start two ticks back to back while the first is still sending; the busy guard must skip the second.
      timers.scheduled[0]?.fn();
      timers.scheduled[0]?.fn();
      await waitFor(async () => {
        const rows = (await sql<{ id: string }>`SELECT id FROM commerce_sync_jobs
          WHERE id IN (${tickA}, ${tickB}) AND status='sent'`.execute(database)).rows;
        return rows.length === 2;
      }, 'scheduler commerce sync');
      expect(maxActiveStoreRequests).toBe(1);
      expect(received).toHaveLength(2);
      stop();
      expect(timers.clearSpy).toHaveBeenCalledWith(timers.scheduled[0]?.timer);
    } finally {
      timers.restore();
      storeMode = 'ok';
    }
  });
});
