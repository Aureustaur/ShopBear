import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { InjectOptions } from 'light-my-request';
import pg from 'pg';
import { sql, type Kysely } from 'kysely';
import { buildApp } from '../src/app.js';
import { createDatabase } from '../src/database.js';
import { migrate } from '../src/migrations.js';
import { seed } from '../src/seed.js';
import { createFirstAdmin } from '../src/first-admin.js';
import { overtimePayHours, roundTimerMinutes, timerHours, weeklyOvertimeSplit } from '../src/timeclock.js';

// A new database on the dedicated test server keeps this file independent of other workers.
const testUrl = process.env.TEST_DATABASE_URL;
if (!testUrl) throw new Error('TEST_DATABASE_URL must point to a dedicated test database ending in _test');
const base = new URL(testUrl);
if (!decodeURIComponent(base.pathname.slice(1)).endsWith('_test') || process.env.DATABASE_URL === testUrl) {
  throw new Error('TEST_DATABASE_URL must be a separate database ending in _test');
}
const databaseName = `timeclock_${randomBytes(8).toString('hex')}_test`;
const isolatedUrl = new URL(testUrl);
isolatedUrl.pathname = `/${databaseName}`;
let created = false;
let db: Kysely<unknown> | undefined;
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
const password = 'timeclock-test-password';

describe('time clock and job timers integration', () => {
  beforeAll(async () => {
    const admin = new pg.Client({ connectionString: testUrl });
    try {
      await admin.connect();
      await admin.query(`CREATE DATABASE "${databaseName}"`);
      created = true;
    } finally { await admin.end(); }
    process.env.AUTH_SECRET = 'test-only-auth-secret-at-least-32-bytes-long';
    db = createDatabase(isolatedUrl.toString());
    await migrate(db, 'up');
    await seed(db);
    await createFirstAdmin(db, 'Time Admin', 'time-admin@example.test', password);
    app = await buildApp(db);
  });
  afterAll(async () => {
    try {
      if (app) await app.close();
      if (db) {
        try {
          // A failed setup can leave fewer migrations applied; each down is safe when none remain.
          for (let i = 0; i < 13; i++) await migrate(db, 'down');
        } finally { await db.destroy(); }
      }
    } finally {
      if (created) {
        const admin = new pg.Client({ connectionString: testUrl });
        try { await admin.connect(); await admin.query(`DROP DATABASE "${databaseName}"`); }
        finally { await admin.end(); }
      }
    }
  });

  it('runs shifts, breaks, payroll, job timers, efficiency, and access rules', async () => {
    if (!app || !db) throw new Error('Time clock test setup failed');
    const server = app;
    const login = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email: 'time-admin@example.test', password } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0];
    const inject = (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie, origin: 'http://localhost:80' } });
    const loginAs = async (email: string) => {
      const response = await server.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://localhost:80' }, payload: { email, password } });
      expect(response.statusCode).toBe(200);
      const sessionCookie = String(response.headers['set-cookie']).split(';')[0];
      return (options: InjectOptions) => server.inject({ ...options, headers: { ...options.headers, cookie: sessionCookie, origin: 'http://localhost:80' } });
    };
    const location: string = login.json().active_location_id;
    for (const [name, email, role] of [['Time Manager', 'time-manager@example.test', 'Manager'], ['Time Tech', 'time-tech@example.test', 'Tech'], ['Time Counter', 'time-counter@example.test', 'Counter']] as const) {
      expect((await inject({ method: 'POST', url: '/api/v1/users', payload: { display_name: name, email, password, role, location_id: location } })).statusCode).toBe(201);
    }
    const managerInject = await loginAs('time-manager@example.test');
    const techInject = await loginAs('time-tech@example.test');
    const counterInject = await loginAs('time-counter@example.test');

    const database = db;
    const orgId = (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(database)).rows[0]?.id;
    const userId = async (email: string) => (await sql<{ id: string }>`SELECT id FROM users WHERE email=${email}`.execute(database)).rows[0]?.id ?? '';
    const techUserId = await userId('time-tech@example.test');
    const counterUserId = await userId('time-counter@example.test');
    const managerUserId = await userId('time-manager@example.test');
    expect(orgId).toBeTruthy();
    expect(techUserId && counterUserId && managerUserId).toBeTruthy();

    // Work orders: one at the active location and one at another location.
    const customer = await inject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: location, type: 'individual', display_name: 'Timer Customer' } });
    expect(customer.statusCode).toBe(201);
    const workOrder = await inject({ method: 'POST', url: '/api/v1/work-orders', payload: { location_id: location, customer_id: customer.json().id } });
    expect(workOrder.statusCode).toBe(201);
    const workOrderId: string = workOrder.json().id;
    const otherLocation = await inject({ method: 'POST', url: '/api/v1/locations', payload: { name: 'Time Other', code: 'TIME-OTH', timezone: 'UTC' } });
    expect(otherLocation.statusCode).toBe(201);
    const otherCustomer = await inject({ method: 'POST', url: '/api/v1/customers', payload: { location_id: otherLocation.json().id, type: 'individual', display_name: 'Other Timer Customer' } });
    expect(otherCustomer.statusCode).toBe(201);
    const otherOrder = await inject({ method: 'POST', url: '/api/v1/work-orders', payload: { location_id: otherLocation.json().id, customer_id: otherCustomer.json().id } });
    expect(otherOrder.statusCode).toBe(201);
    const otherOrderId: string = otherOrder.json().id;

    // Shift clock: counter clocks in; a second open shift is rejected.
    const clockIn = await counterInject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-in', payload: { location_id: location, note: 'Morning' } });
    expect(clockIn.statusCode).toBe(201);
    expect(clockIn.json()).toMatchObject({ location_id: location, note: 'Morning', clocked_out_at: null });
    const shiftId: string = clockIn.json().id;
    expect((await counterInject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-in', payload: { location_id: location } })).statusCode).toBe(409);

    const current = await counterInject({ method: 'GET', url: '/api/v1/timeclock/shifts/current' });
    expect(current.statusCode).toBe(200);
    expect(current.json().shift.id).toBe(shiftId);
    expect(current.json().open_break).toBeNull();

    // Tech cannot start a break on another user's shift.
    expect((await techInject({ method: 'POST', url: `/api/v1/timeclock/shifts/${shiftId}/breaks/start` })).statusCode).toBe(403);
    const breakStart = await counterInject({ method: 'POST', url: `/api/v1/timeclock/shifts/${shiftId}/breaks/start` });
    expect(breakStart.statusCode).toBe(201);
    expect(breakStart.json().ended_at).toBeNull();
    const breakId: string = breakStart.json().id;
    expect((await counterInject({ method: 'POST', url: `/api/v1/timeclock/shifts/${shiftId}/breaks/start` })).statusCode).toBe(409);
    const currentBreak = await counterInject({ method: 'GET', url: '/api/v1/timeclock/shifts/current' });
    expect(currentBreak.json().open_break.id).toBe(breakId);

    // Clock out while a break is open is rejected.
    const blocked = await counterInject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-out', payload: {} });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error).toContain('break');
    const breakEnd = await counterInject({ method: 'POST', url: `/api/v1/timeclock/shifts/${shiftId}/breaks/end` });
    expect(breakEnd.statusCode).toBe(200);
    expect(breakEnd.json().ended_at).toBeTruthy();
    expect((await counterInject({ method: 'POST', url: `/api/v1/timeclock/shifts/${shiftId}/breaks/end` })).statusCode).toBe(409);

    // Tech clocks in and forgets to clock out. A manager with timeclock.manage clocks the shift out with a reason.
    const techShift = await techInject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-in', payload: { location_id: location } });
    expect(techShift.statusCode).toBe(201);
    const techShiftId: string = techShift.json().id;
    expect((await counterInject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-out', payload: { user_id: techUserId, reason: 'Not mine' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-out', payload: { user_id: techUserId } })).statusCode).toBe(400);
    const managerClose = await managerInject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-out', payload: { user_id: techUserId, reason: 'Forgot to clock out' } });
    expect(managerClose.statusCode).toBe(200);
    expect(managerClose.json()).toMatchObject({ clocked_out_reason: 'Forgot to clock out', clocked_out_by: managerUserId });
    expect(managerClose.json().clocked_out_at).toBeTruthy();

    // Counter clocks out. A second clock-out finds no open shift.
    const selfClose = await counterInject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-out', payload: {} });
    expect(selfClose.statusCode).toBe(200);
    expect(selfClose.json().clocked_out_by).toBe(counterUserId);
    expect((await counterInject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-out', payload: {} })).statusCode).toBe(404);

    // Shift list: a manager sees all shifts at the location; a counter sees only their own.
    const allShifts = await managerInject({ method: 'GET', url: `/api/v1/timeclock/shifts?location_id=${location}` });
    expect(allShifts.statusCode).toBe(200);
    expect(allShifts.json()).toHaveLength(2);
    expect(allShifts.json().map((row: { id: string }) => row.id)).toEqual(expect.arrayContaining([shiftId, techShiftId]));
    const ownShifts = await counterInject({ method: 'GET', url: `/api/v1/timeclock/shifts?location_id=${location}` });
    expect(ownShifts.json()).toHaveLength(1);
    expect(ownShifts.json()[0]).toMatchObject({ user_id: counterUserId, user_name: 'Time Counter', break_minutes: 0, adjustment_minutes: 0 });

    // Adjustments are manager-only and reject zero minutes.
    expect((await counterInject({ method: 'POST', url: `/api/v1/timeclock/shifts/${shiftId}/adjustments`, payload: { minutes: 15, reason: 'Denied' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: `/api/v1/timeclock/shifts/${shiftId}/adjustments`, payload: { minutes: 0, reason: 'None' } })).statusCode).toBe(400);
    const adjustment = await managerInject({ method: 'POST', url: `/api/v1/timeclock/shifts/${shiftId}/adjustments`, payload: { minutes: 15, reason: 'Missed break' } });
    expect(adjustment.statusCode).toBe(201);
    expect(adjustment.json()).toMatchObject({ shift_entry_id: shiftId, minutes: 15, reason: 'Missed break' });
    expect((await counterInject({ method: 'POST', url: `/api/v1/timeclock/shifts/${shiftId}/adjustments`, payload: { minutes: -5, reason: 'Too long' } })).statusCode).toBe(403);

    // A fixed closed shift with a 30-minute break and a +10-minute adjustment gives exact payroll totals.
    // 09:00 to 17:00 = 480 minutes, minus 30 break = 450 worked, plus 10 adjustment = 460 total.
    const fixedShift = (await sql<{ id: string }>`INSERT INTO shift_entries(organization_id, location_id, user_id, clocked_in_at, clocked_out_at, note)
      VALUES (${orgId}, ${location}, ${techUserId}, '2026-01-10T09:00:00Z', '2026-01-10T17:00:00Z', 'Fixed test shift') RETURNING id`.execute(db)).rows[0];
    expect(fixedShift?.id).toBeTruthy();
    const fixedShiftId = String(fixedShift?.id);
    await sql`INSERT INTO shift_breaks(organization_id, location_id, shift_entry_id, started_at, ended_at)
      VALUES (${orgId}, ${location}, ${fixedShiftId}, '2026-01-10T12:00:00Z', '2026-01-10T12:30:00Z')`.execute(db);
    await sql`INSERT INTO shift_adjustments(organization_id, location_id, shift_entry_id, minutes, reason)
      VALUES (${orgId}, ${location}, ${fixedShiftId}, 10, 'Fixed test adjustment')`.execute(db);
    const day = await managerInject({ method: 'GET', url: `/api/v1/timeclock/shifts?location_id=${location}&from=2026-01-10&to=2026-01-10` });
    expect(day.statusCode).toBe(200);
    expect(day.json()).toHaveLength(1);
    expect(day.json()[0]).toMatchObject({ id: fixedShiftId, user_name: 'Time Tech', shift_minutes: 480, break_minutes: 30, worked_minutes: 450, adjustment_minutes: 10 });

    // Payroll CSV is manager-only and returns one row per closed shift.
    expect((await techInject({ method: 'GET', url: `/api/v1/timeclock/payroll.csv?location_id=${location}&from=2026-01-10&to=2026-01-10` })).statusCode).toBe(403);
    expect((await counterInject({ method: 'GET', url: `/api/v1/timeclock/payroll.csv?location_id=${location}&from=2026-01-10&to=2026-01-10` })).statusCode).toBe(403);
    const csv = await managerInject({ method: 'GET', url: `/api/v1/timeclock/payroll.csv?location_id=${location}&from=2026-01-10&to=2026-01-10` });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    const csvLines = csv.body.trim().split('\n');
    expect(csvLines[0]).toBe('user,clocked_in,clocked_out,week_start,break_minutes,worked_minutes,adjustment_minutes,total_minutes,regular_minutes,overtime_minutes,overtime_multiplier,pay_hours');
    expect(csvLines).toHaveLength(2);
    const cells = (csvLines[1] ?? '').split(',');
    expect(cells[0]).toBe('Time Tech');
    expect(cells[1]).toBe('2026-01-10T09:00:00.000Z');
    expect(cells[2]).toBe('2026-01-10T17:00:00.000Z');
    expect(cells[3]).toBe('2026-01-05');
    expect(cells.slice(4)).toEqual(['30', '450', '10', '460', '460', '0', '1.50', '7.67']);
    expect((await managerInject({ method: 'GET', url: `/api/v1/timeclock/payroll.csv?location_id=${location}&from=2026-13-40` })).statusCode).toBe(400);

    // Overtime rule: manager-only, defaults to 40 hours (2400 minutes), and validates the threshold.
    expect((await techInject({ method: 'GET', url: `/api/v1/timeclock/overtime-rule?location_id=${location}` })).statusCode).toBe(403);
    expect((await counterInject({ method: 'PUT', url: '/api/v1/timeclock/overtime-rule', payload: { location_id: location, weekly_threshold_minutes: 480 } })).statusCode).toBe(403);
    const defaultRule = await managerInject({ method: 'GET', url: `/api/v1/timeclock/overtime-rule?location_id=${location}` });
    expect(defaultRule.statusCode).toBe(200);
    expect(defaultRule.json()).toMatchObject({ location_id: location, weekly_threshold_minutes: 2400, overtime_multiplier: '1.50', updated_by: null, updated_at: null });
    for (const bad of [-1, 10081, 480.5]) {
      expect((await managerInject({ method: 'PUT', url: '/api/v1/timeclock/overtime-rule', payload: { location_id: location, weekly_threshold_minutes: bad } })).statusCode).toBe(400);
    }
    for (const bad of [0.5, 10.01, 11, '1.555', 'abc']) {
      expect((await managerInject({ method: 'PUT', url: '/api/v1/timeclock/overtime-rule', payload: { location_id: location, weekly_threshold_minutes: 480, overtime_multiplier: bad } })).statusCode).toBe(400);
    }
    const savedRule = await managerInject({ method: 'PUT', url: '/api/v1/timeclock/overtime-rule', payload: { location_id: location, weekly_threshold_minutes: 480, overtime_multiplier: '2.00' } });
    expect(savedRule.statusCode).toBe(200);
    expect(savedRule.json()).toMatchObject({ location_id: location, weekly_threshold_minutes: 480, overtime_multiplier: '2.00', updated_by: managerUserId });
    expect(savedRule.json().updated_at).toBeTruthy();
    const rereadRule = await managerInject({ method: 'GET', url: `/api/v1/timeclock/overtime-rule?location_id=${location}` });
    expect(rereadRule.json()).toMatchObject({ weekly_threshold_minutes: 480, overtime_multiplier: '2.00', updated_by: managerUserId });
    // A save without a multiplier keeps the saved multiplier.
    const keptMultiplier = await managerInject({ method: 'PUT', url: '/api/v1/timeclock/overtime-rule', payload: { location_id: location, weekly_threshold_minutes: 480 } });
    expect(keptMultiplier.statusCode).toBe(200);
    expect(keptMultiplier.json()).toMatchObject({ weekly_threshold_minutes: 480, overtime_multiplier: '2.00' });

    // Weekly split with a 480-minute threshold: 8h on Monday, then 3.5h on Tuesday with a 30-minute break,
    // then 4h on Monday 2026-02-09 in a new week.
    const overtimeShifts: { clockedIn: string; clockedOut: string; break?: [string, string] }[] = [
      { clockedIn: '2026-02-02T08:00:00Z', clockedOut: '2026-02-02T16:00:00Z' },
      { clockedIn: '2026-02-03T08:00:00Z', clockedOut: '2026-02-03T12:00:00Z', break: ['2026-02-03T10:00:00Z', '2026-02-03T10:30:00Z'] },
      { clockedIn: '2026-02-09T08:00:00Z', clockedOut: '2026-02-09T12:00:00Z' },
    ];
    for (const shift of overtimeShifts) {
      const inserted = (await sql<{ id: string }>`INSERT INTO shift_entries(organization_id, location_id, user_id, clocked_in_at, clocked_out_at, note)
        VALUES (${orgId}, ${location}, ${techUserId}, ${shift.clockedIn}, ${shift.clockedOut}, 'Overtime test shift') RETURNING id`.execute(db)).rows[0];
      if (!inserted) throw new Error('Overtime shift insert failed');
      if (shift.break) await sql`INSERT INTO shift_breaks(organization_id, location_id, shift_entry_id, started_at, ended_at)
        VALUES (${orgId}, ${location}, ${inserted.id}, ${shift.break[0]}, ${shift.break[1]})`.execute(db);
    }
    const overtimeCsv = await managerInject({ method: 'GET', url: `/api/v1/timeclock/payroll.csv?location_id=${location}&from=2026-02-02&to=2026-02-09` });
    expect(overtimeCsv.statusCode).toBe(200);
    const overtimeRows = overtimeCsv.body.trim().split('\n').map(line => line.split(','));
    // Pay hours at a 2.00 multiplier: 8.00 regular hours, 3.50 overtime hours = 7.00 pay hours, 4.00 regular hours.
    expect(overtimeRows.slice(1)).toEqual([
      ['Time Tech', '2026-02-02T08:00:00.000Z', '2026-02-02T16:00:00.000Z', '2026-02-02', '0', '480', '0', '480', '480', '0', '2.00', '8.00'],
      ['Time Tech', '2026-02-03T08:00:00.000Z', '2026-02-03T12:00:00.000Z', '2026-02-02', '30', '210', '0', '210', '0', '210', '2.00', '7.00'],
      ['Time Tech', '2026-02-09T08:00:00.000Z', '2026-02-09T12:00:00.000Z', '2026-02-09', '0', '240', '0', '240', '240', '0', '2.00', '4.00'],
    ]);

    // Payroll processing: manager-only; snapshots per-user minutes and pay hours for the date range.
    expect((await techInject({ method: 'GET', url: `/api/v1/timeclock/payroll-runs?location_id=${location}` })).statusCode).toBe(403);
    expect((await counterInject({ method: 'POST', url: '/api/v1/timeclock/payroll-runs', payload: { location_id: location, from: '2026-02-02', to: '2026-02-09' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/payroll-runs', payload: { location_id: location, from: '2026-02-09', to: '2026-02-02' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/payroll-runs', payload: { location_id: location, from: '2026-02-30', to: '2026-03-02' } })).statusCode).toBe(400);
    const emptyRun = await managerInject({ method: 'POST', url: '/api/v1/timeclock/payroll-runs', payload: { location_id: location, from: '2026-01-01', to: '2026-01-02' } });
    expect(emptyRun.statusCode).toBe(409);
    expect(emptyRun.json().error).toContain('No closed shifts');
    // An open shift blocks payroll processing until it is clocked out.
    expect((await counterInject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-in', payload: { location_id: location } })).statusCode).toBe(201);
    const openBlocked = await managerInject({ method: 'POST', url: '/api/v1/timeclock/payroll-runs', payload: { location_id: location, from: '2026-02-02', to: '2026-02-09' } });
    expect(openBlocked.statusCode).toBe(409);
    expect(openBlocked.json().error).toContain('open shifts');
    expect((await counterInject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-out', payload: {} })).statusCode).toBe(200);

    const payrollRun = await managerInject({ method: 'POST', url: '/api/v1/timeclock/payroll-runs', payload: { location_id: location, from: '2026-02-02', to: '2026-02-09', note: 'Weekly test' } });
    expect(payrollRun.statusCode).toBe(201);
    expect(payrollRun.json()).toMatchObject({
      location_id: location, from_date: '2026-02-02', to_date: '2026-02-09', weekly_threshold_minutes: 480, overtime_multiplier: '2.00',
      shift_count: 3, employee_count: 1, regular_minutes: 720, overtime_minutes: 210, pay_hours: '19.00',
      note: 'Weekly test', processed_by: managerUserId, processed_by_name: 'Time Manager',
    });
    expect(payrollRun.json().processed_at).toBeTruthy();
    expect(payrollRun.json().lines).toEqual([expect.objectContaining({
      payroll_run_id: payrollRun.json().id, user_id: techUserId, user_name: 'Time Tech', shift_count: 3,
      regular_minutes: 720, overtime_minutes: 210, pay_hours: '19.00',
    })]);
    // The same range or an overlapping range is rejected, so each shift is paid once.
    for (const [from, to] of [['2026-02-02', '2026-02-09'], ['2026-02-09', '2026-02-10'], ['2026-02-01', '2026-02-02']]) {
      const overlap = await managerInject({ method: 'POST', url: '/api/v1/timeclock/payroll-runs', payload: { location_id: location, from, to } });
      expect(overlap.statusCode).toBe(409);
      expect(overlap.json().error).toBe('This date range overlaps a processed payroll run');
    }
    // An adjacent range can be processed after a shift exists there; the earlier snapshot does not change.
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/payroll-runs', payload: { location_id: location, from: '2026-02-10', to: '2026-02-10' } })).statusCode).toBe(409);
    const adjacentShift = (await sql<{ id: string }>`INSERT INTO shift_entries(organization_id, location_id, user_id, clocked_in_at, clocked_out_at, note)
      VALUES (${orgId}, ${location}, ${techUserId}, '2026-02-10T08:00:00Z', '2026-02-10T12:00:00Z', 'Adjacent test shift') RETURNING id`.execute(db)).rows[0];
    expect(adjacentShift?.id).toBeTruthy();
    const adjacentRun = await managerInject({ method: 'POST', url: '/api/v1/timeclock/payroll-runs', payload: { location_id: location, from: '2026-02-10', to: '2026-02-10' } });
    expect(adjacentRun.statusCode).toBe(201);
    expect(adjacentRun.json()).toMatchObject({ shift_count: 1, employee_count: 1, regular_minutes: 240, overtime_minutes: 0, pay_hours: '4.00' });
    const runList = await managerInject({ method: 'GET', url: `/api/v1/timeclock/payroll-runs?location_id=${location}` });
    expect(runList.statusCode).toBe(200);
    expect(runList.json()).toHaveLength(2);
    expect(runList.json()[1]).toMatchObject({ id: payrollRun.json().id, pay_hours: '19.00', shift_count: 3 });
    expect(runList.json()[1].lines).toHaveLength(1);

    // Weekly schedules: managers add and remove shifts; overlaps, bad days, and bad times are rejected.
    expect((await techInject({ method: 'POST', url: '/api/v1/timeclock/schedules', payload: { location_id: location, user_id: counterUserId, day_of_week: 1, start_time: '08:00', end_time: '12:00' } })).statusCode).toBe(403);
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/schedules', payload: { location_id: location, user_id: techUserId, day_of_week: 8, start_time: '08:00', end_time: '12:00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/schedules', payload: { location_id: location, user_id: techUserId, day_of_week: 1, start_time: '12:00', end_time: '08:00' } })).statusCode).toBe(400);
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/schedules', payload: { location_id: location, user_id: techUserId, day_of_week: 1, start_time: '8:00', end_time: '12:00' } })).statusCode).toBe(400);
    // A user assigned to another location cannot be scheduled here.
    const elsewhere = (await sql<{ id: string }>`INSERT INTO users(organization_id, display_name, email) VALUES (${orgId}, 'Elsewhere User', 'time-elsewhere@example.test') RETURNING id`.execute(db)).rows[0];
    expect(elsewhere?.id).toBeTruthy();
    await sql`INSERT INTO user_roles(user_id, role_code, location_id) VALUES (${String(elsewhere?.id)}, 'Tech', ${otherLocation.json().id})`.execute(db);
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/schedules', payload: { location_id: location, user_id: String(elsewhere?.id), day_of_week: 1, start_time: '08:00', end_time: '12:00' } })).statusCode).toBe(400);
    const schedule = await managerInject({ method: 'POST', url: '/api/v1/timeclock/schedules', payload: { location_id: location, user_id: techUserId, day_of_week: 1, start_time: '08:00', end_time: '12:00', note: 'Morning bench' } });
    expect(schedule.statusCode).toBe(201);
    expect(schedule.json()).toMatchObject({ location_id: location, user_id: techUserId, user_name: 'Time Tech', day_of_week: 1, start_time: '08:00', end_time: '12:00', note: 'Morning bench' });
    const scheduleId: string = schedule.json().id;
    // Overlapping or identical times for the same user and day are rejected.
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/schedules', payload: { location_id: location, user_id: techUserId, day_of_week: 1, start_time: '11:00', end_time: '13:00' } })).statusCode).toBe(409);
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/schedules', payload: { location_id: location, user_id: techUserId, day_of_week: 1, start_time: '08:00', end_time: '12:00' } })).statusCode).toBe(409);
    // Back-to-back and other-day schedules are allowed.
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/schedules', payload: { location_id: location, user_id: techUserId, day_of_week: 1, start_time: '12:00', end_time: '16:00' } })).statusCode).toBe(201);
    expect((await managerInject({ method: 'POST', url: '/api/v1/timeclock/schedules', payload: { location_id: location, user_id: techUserId, day_of_week: 2, start_time: '08:00', end_time: '12:00' } })).statusCode).toBe(201);
    // Staff with timeclock.read can see the schedule in weekday and start-time order.
    const scheduleList = await counterInject({ method: 'GET', url: `/api/v1/timeclock/schedules?location_id=${location}` });
    expect(scheduleList.statusCode).toBe(200);
    expect(scheduleList.json().map((row: { user_id: string; day_of_week: number; start_time: string }) => [row.user_id, row.day_of_week, row.start_time])).toEqual([
      [techUserId, 1, '08:00'], [techUserId, 1, '12:00'], [techUserId, 2, '08:00'],
    ]);
    // Staff cannot delete schedules; managers can, once.
    expect((await techInject({ method: 'DELETE', url: `/api/v1/timeclock/schedules/${scheduleId}` })).statusCode).toBe(403);
    const removed = await managerInject({ method: 'DELETE', url: `/api/v1/timeclock/schedules/${scheduleId}` });
    expect(removed.statusCode).toBe(200);
    expect(removed.json()).toEqual({ ok: true });
    expect((await managerInject({ method: 'DELETE', url: `/api/v1/timeclock/schedules/${scheduleId}` })).statusCode).toBe(404);
    expect((await managerInject({ method: 'GET', url: `/api/v1/timeclock/schedules?location_id=${location}` })).json()).toHaveLength(2);

    // Job timers: start, duplicate rejection, wrong location, stop, rounding, and labor lines.
    const timer1 = await techInject({ method: 'POST', url: '/api/v1/timeclock/timers/start', payload: { work_order_id: workOrderId, note: 'First' } });
    expect(timer1.statusCode).toBe(201);
    expect(timer1.json()).toMatchObject({ work_order_id: workOrderId, location_id: location, stopped_at: null, note: 'First' });
    const timer1Id: string = timer1.json().id;
    expect((await techInject({ method: 'POST', url: '/api/v1/timeclock/timers/start', payload: { work_order_id: workOrderId } })).statusCode).toBe(409);
    const currentTimer = await techInject({ method: 'GET', url: '/api/v1/timeclock/timers/current' });
    expect(currentTimer.statusCode).toBe(200);
    expect(currentTimer.json().timer.id).toBe(timer1Id);
    expect(currentTimer.json().timer.work_order_number).toMatch(/^WO-\d{6}$/);
    expect((await managerInject({ method: 'POST', url: `/api/v1/timeclock/timers/${timer1Id}/stop`, payload: {} })).statusCode).toBe(403);
    const stop1 = await techInject({ method: 'POST', url: `/api/v1/timeclock/timers/${timer1Id}/stop`, payload: {} });
    expect(stop1.statusCode).toBe(200);
    expect(stop1.json()).toMatchObject({ rounded_minutes: 6 });
    expect(stop1.json().stopped_at).toBeTruthy();
    expect(stop1.json().work_order_line_id).toBeTruthy();
    expect((await techInject({ method: 'POST', url: `/api/v1/timeclock/timers/${timer1Id}/stop`, payload: {} })).statusCode).toBe(409);

    // A work order at another location is rejected.
    expect((await techInject({ method: 'POST', url: '/api/v1/timeclock/timers/start', payload: { work_order_id: otherOrderId } })).statusCode).toBe(409);

    // A timer that started 20 minutes ago rounds to 18 minutes (0.300 hours).
    const timer2 = (await sql<{ id: string }>`INSERT INTO job_timers(organization_id, location_id, work_order_id, user_id, started_at, note)
      VALUES (${orgId}, ${location}, ${workOrderId}, ${techUserId}, now() - interval '20 minutes', 'Belt swap') RETURNING id`.execute(db)).rows[0];
    expect(timer2?.id).toBeTruthy();
    const timer2Id = String(timer2?.id);
    expect((await techInject({ method: 'POST', url: '/api/v1/timeclock/timers/start', payload: { work_order_id: workOrderId } })).statusCode).toBe(409);
    const stop2 = await techInject({ method: 'POST', url: `/api/v1/timeclock/timers/${timer2Id}/stop`, payload: { unit_price: '85.50' } });
    expect(stop2.statusCode).toBe(200);
    expect(stop2.json()).toMatchObject({ elapsed_minutes: 20, rounded_minutes: 18, note: 'Belt swap' });

    // The stopped timers added labor lines to the work order.
    const order = await techInject({ method: 'GET', url: `/api/v1/work-orders/${workOrderId}` });
    expect(order.statusCode).toBe(200);
    const lines = order.json().lines as { description: string; quantity: string; unit_price: string }[];
    expect(lines.find(line => line.description === 'Labor - Time Tech (First)')).toMatchObject({ quantity: '0.100', unit_price: '0.00' });
    expect(lines.find(line => line.description === 'Labor - Time Tech (Belt swap)')).toMatchObject({ quantity: '0.300', unit_price: '85.50' });

    // Timer list for a work order is readable with timeclock.read.
    const timers = await counterInject({ method: 'GET', url: `/api/v1/timeclock/timers?work_order_id=${workOrderId}` });
    expect(timers.statusCode).toBe(200);
    expect(timers.json()).toHaveLength(2);
    expect(timers.json().every((row: { user_name: string }) => row.user_name === 'Time Tech')).toBe(true);

    // Efficiency summary: 6 + 18 = 24 rounded minutes (0.40 hours) and two labor lines.
    expect((await techInject({ method: 'GET', url: `/api/v1/timeclock/efficiency?location_id=${location}` })).statusCode).toBe(403);
    const efficiency = await managerInject({ method: 'GET', url: `/api/v1/timeclock/efficiency?location_id=${location}` });
    expect(efficiency.statusCode).toBe(200);
    expect(efficiency.json()).toEqual([expect.objectContaining({ user_id: techUserId, user_name: 'Time Tech', timer_minutes: 24, timer_hours: '0.40', timer_count: 2, labor_line_count: 2 })]);

    // Billable labor rates: manager-only; PUT upserts the location default and per-user rates.
    expect((await techInject({ method: 'GET', url: `/api/v1/timeclock/labor-rates?location_id=${location}` })).statusCode).toBe(403);
    expect((await techInject({ method: 'PUT', url: '/api/v1/timeclock/labor-rates', payload: { location_id: location, hourly_rate: '60.00' } })).statusCode).toBe(403);
    for (const bad of ['-1', '60.123', 'abc']) {
      expect((await managerInject({ method: 'PUT', url: '/api/v1/timeclock/labor-rates', payload: { location_id: location, hourly_rate: bad } })).statusCode).toBe(400);
    }
    expect((await managerInject({ method: 'PUT', url: '/api/v1/timeclock/labor-rates', payload: { location_id: location, user_id: String(elsewhere?.id), hourly_rate: '90.00' } })).statusCode).toBe(400);
    const defaultRate = await managerInject({ method: 'PUT', url: '/api/v1/timeclock/labor-rates', payload: { location_id: location, hourly_rate: '60.00' } });
    expect(defaultRate.statusCode).toBe(200);
    expect(defaultRate.json()).toMatchObject({ location_id: location, user_id: null, user_name: null, hourly_rate: '60.00', updated_by: managerUserId });
    const defaultRateId: string = defaultRate.json().id;
    // A second save updates the same default row instead of adding another.
    const raisedDefault = await managerInject({ method: 'PUT', url: '/api/v1/timeclock/labor-rates', payload: { location_id: location, hourly_rate: 65.5 } });
    expect(raisedDefault.statusCode).toBe(200);
    expect(raisedDefault.json()).toMatchObject({ id: defaultRateId, hourly_rate: '65.50' });
    const techRate = await managerInject({ method: 'PUT', url: '/api/v1/timeclock/labor-rates', payload: { location_id: location, user_id: techUserId, hourly_rate: '95.50' } });
    expect(techRate.statusCode).toBe(200);
    expect(techRate.json()).toMatchObject({ location_id: location, user_id: techUserId, user_name: 'Time Tech', hourly_rate: '95.50' });
    const techRateId: string = techRate.json().id;
    const rateList = await managerInject({ method: 'GET', url: `/api/v1/timeclock/labor-rates?location_id=${location}` });
    expect(rateList.statusCode).toBe(200);
    expect(rateList.json().map((row: { user_id: string | null; user_name: string | null; hourly_rate: string }) => [row.user_id, row.user_name, row.hourly_rate])).toEqual([
      [null, null, '65.50'], [techUserId, 'Time Tech', '95.50'],
    ]);
    // Timer stop with no unit price uses the user's rate; after removal it uses the location default.
    const timer3 = (await sql<{ id: string }>`INSERT INTO job_timers(organization_id, location_id, work_order_id, user_id, started_at, note)
      VALUES (${orgId}, ${location}, ${workOrderId}, ${techUserId}, now() - interval '20 minutes', 'Rate test') RETURNING id`.execute(db)).rows[0];
    expect(timer3?.id).toBeTruthy();
    expect((await techInject({ method: 'POST', url: `/api/v1/timeclock/timers/${String(timer3?.id)}/stop`, payload: {} })).statusCode).toBe(200);
    expect((await techInject({ method: 'DELETE', url: `/api/v1/timeclock/labor-rates/${techRateId}` })).statusCode).toBe(403);
    const removedTechRate = await managerInject({ method: 'DELETE', url: `/api/v1/timeclock/labor-rates/${techRateId}` });
    expect(removedTechRate.statusCode).toBe(200);
    expect(removedTechRate.json()).toEqual({ ok: true });
    expect((await managerInject({ method: 'DELETE', url: `/api/v1/timeclock/labor-rates/${techRateId}` })).statusCode).toBe(404);
    const timer4 = (await sql<{ id: string }>`INSERT INTO job_timers(organization_id, location_id, work_order_id, user_id, started_at, note)
      VALUES (${orgId}, ${location}, ${workOrderId}, ${techUserId}, now() - interval '20 minutes', 'Default rate test') RETURNING id`.execute(db)).rows[0];
    expect(timer4?.id).toBeTruthy();
    expect((await techInject({ method: 'POST', url: `/api/v1/timeclock/timers/${String(timer4?.id)}/stop`, payload: {} })).statusCode).toBe(200);
    // A typed unit price still overrides any rate.
    const timer5 = (await sql<{ id: string }>`INSERT INTO job_timers(organization_id, location_id, work_order_id, user_id, started_at, note)
      VALUES (${orgId}, ${location}, ${workOrderId}, ${techUserId}, now() - interval '20 minutes', 'Override test') RETURNING id`.execute(db)).rows[0];
    expect(timer5?.id).toBeTruthy();
    expect((await techInject({ method: 'POST', url: `/api/v1/timeclock/timers/${String(timer5?.id)}/stop`, payload: { unit_price: '12.00' } })).statusCode).toBe(200);
    const ratedOrder = await techInject({ method: 'GET', url: `/api/v1/work-orders/${workOrderId}` });
    const ratedLines = ratedOrder.json().lines as { description: string; quantity: string; unit_price: string }[];
    expect(ratedLines.find(line => line.description === 'Labor - Time Tech (Rate test)')).toMatchObject({ quantity: '0.300', unit_price: '95.50' });
    expect(ratedLines.find(line => line.description === 'Labor - Time Tech (Default rate test)')).toMatchObject({ quantity: '0.300', unit_price: '65.50' });
    expect(ratedLines.find(line => line.description === 'Labor - Time Tech (Override test)')).toMatchObject({ quantity: '0.300', unit_price: '12.00' });

    // An API key without timeclock scopes cannot clock in.
    const key = await inject({ method: 'POST', url: '/api/v1/api-keys', payload: { name: 'Time reader', location_id: location, scopes: ['locations.read'], expires_at: new Date(Date.now() + 3600000).toISOString() } });
    expect(key.statusCode).toBe(201);
    const noWrite = await server.inject({ method: 'POST', url: '/api/v1/timeclock/shifts/clock-in', headers: { authorization: `Bearer ${key.json().token}`, origin: 'http://localhost:80' }, payload: { location_id: location } });
    expect(noWrite.statusCode).toBe(403);

    // Audit rows exist for time clock writes.
    const actions = (await sql<{ action: string }>`SELECT action FROM audit_logs`.execute(db)).rows.map(row => row.action);
    for (const action of ['timeclock.shift.clock_in', 'timeclock.break.start', 'timeclock.break.end', 'timeclock.shift.clock_out', 'timeclock.shift.clock_out_other', 'timeclock.shift.adjust', 'timeclock.timer.start', 'timeclock.timer.stop', 'timeclock.overtime_rule.update', 'timeclock.schedule.create', 'timeclock.schedule.delete', 'timeclock.labor_rate.update', 'timeclock.labor_rate.delete', 'timeclock.payroll.process']) {
      expect(actions).toContain(action);
    }
  }, 30_000);

  it('rounds timer minutes to 6-minute steps with a 6-minute minimum', () => {
    expect(roundTimerMinutes(0)).toBe(6);
    expect(roundTimerMinutes(-5)).toBe(6);
    expect(roundTimerMinutes(5)).toBe(6);
    expect(roundTimerMinutes(8)).toBe(6);
    expect(roundTimerMinutes(9)).toBe(12);
    expect(roundTimerMinutes(15)).toBe(18);
    expect(roundTimerMinutes(20)).toBe(18);
    expect(roundTimerMinutes(21)).toBe(24);
    expect(timerHours(6)).toBe('0.100');
    expect(timerHours(18)).toBe('0.300');
    expect(timerHours(60)).toBe('1.000');
  });

  it('computes pay hours from regular minutes and overtime minutes times the multiplier', () => {
    expect(overtimePayHours(480, 0, '1.50')).toBe('8.00');
    expect(overtimePayHours(0, 60, '1.50')).toBe('1.50');
    expect(overtimePayHours(30, 30, '2.00')).toBe('1.50');
    expect(overtimePayHours(460, 0, '1.50')).toBe('7.67');
    expect(overtimePayHours(0, 210, '2.00')).toBe('7.00');
    expect(overtimePayHours(0, 0, '1.50')).toBe('0.00');
    expect(overtimePayHours(-30, -10, '1.50')).toBe('0.00');
    expect(() => overtimePayHours(0, 60, '1.555')).toThrow('two places');
  });

  it('splits weekly minutes into regular and overtime at the threshold', () => {
    expect(weeklyOvertimeSplit(0, 480, 2400)).toEqual({ regular: 480, overtime: 0 });
    expect(weeklyOvertimeSplit(2300, 200, 2400)).toEqual({ regular: 100, overtime: 100 });
    expect(weeklyOvertimeSplit(2400, 60, 2400)).toEqual({ regular: 0, overtime: 60 });
    expect(weeklyOvertimeSplit(0, 300, 0)).toEqual({ regular: 0, overtime: 300 });
    expect(weeklyOvertimeSplit(100, -20, 2400)).toEqual({ regular: 0, overtime: 0 });
  });
});
