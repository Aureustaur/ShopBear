import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, can, requirePermission, type Principal } from './auth.js';
import { PlatformError, uuid } from './platform.js';
import { addTimerLaborLine } from './work-orders.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;

const text = z.string().trim().max(4000);
const optionalText = text.nullable().optional();
const decimal = (scale: number) => z.union([z.string(), z.number().finite()]).transform(String)
  .refine(value => new RegExp(`^\\d{1,10}(?:\\.\\d{1,${scale}})?$`).test(value), `Use a decimal with at most ${scale} places`);
const isoDate = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date as YYYY-MM-DD')
  .refine(value => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, 'Use a valid date');

export const clockInInput = z.object({ location_id: uuid.optional(), note: optionalText }).strict();
export const clockOutInput = z.object({ user_id: uuid.optional(), reason: optionalText }).strict();
export const shiftAdjustmentInput = z.object({
  minutes: z.number().int().min(-1440).max(1440).refine(value => value !== 0, 'Adjustment minutes must not be zero'),
  reason: z.string().trim().min(1).max(400),
}).strict();
export const timerStartInput = z.object({ work_order_id: uuid, note: optionalText }).strict();
export const timerStopInput = z.object({ unit_price: decimal(2).optional() }).strict();
export const shiftListQuery = z.object({ location_id: uuid, from: isoDate.optional(), to: isoDate.optional(), user_id: uuid.optional() }).strict();
export const reportQuery = z.object({ location_id: uuid, from: isoDate.optional(), to: isoDate.optional() }).strict();
export const overtimeRuleQuery = z.object({ location_id: uuid }).strict();
export const overtimeRuleInput = z.object({
  location_id: uuid,
  weekly_threshold_minutes: z.number().int().min(0).max(10080),
  overtime_multiplier: decimal(2).refine(value => Number(value) >= 1 && Number(value) <= 10, 'Use a multiplier from 1 to 10').optional(),
}).strict();
export const laborRateInput = z.object({
  location_id: uuid,
  user_id: uuid.nullable().optional(),
  hourly_rate: decimal(2),
}).strict();
export const payrollRunInput = z.object({
  location_id: uuid, from: isoDate, to: isoDate, note: optionalText,
}).strict().refine(value => value.from <= value.to, { message: 'from must not be after to', path: ['from'] });
const timeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a 24-hour time as HH:MM');
export const scheduleInput = z.object({
  location_id: uuid, user_id: uuid,
  day_of_week: z.number().int().min(1).max(7),
  start_time: timeOfDay, end_time: timeOfDay,
  note: optionalText,
}).strict().refine(value => value.end_time > value.start_time, { message: 'End time must be after start time', path: ['end_time'] });

// Job timer rounding: elapsed minutes round to the nearest 6 minutes (0.1 hour), half-up.
// A timer that ran records at least 6 minutes. The result is always a positive multiple of 6.
export function roundTimerMinutes(elapsedMinutes: number): number {
  if (!Number.isFinite(elapsedMinutes)) throw new Error('Elapsed minutes must be a finite number');
  const whole = Math.max(0, Math.floor(elapsedMinutes));
  return Math.max(6, Math.round(whole / 6) * 6);
}
// Hours with 3 decimals for a work_order_lines quantity. Multiples of 6 minutes are exact tenths of an hour.
export function timerHours(roundedMinutes: number): string {
  return (roundedMinutes / 60).toFixed(3);
}
// Weekly overtime: splits one shift's minutes into regular and overtime minutes within its Monday-to-Sunday week.
// priorMinutes is the user's total minutes earlier in the same week; minutes above the threshold are overtime.
export function weeklyOvertimeSplit(priorMinutes: number, shiftMinutes: number, thresholdMinutes: number): { regular: number; overtime: number } {
  if (!Number.isFinite(priorMinutes) || !Number.isFinite(shiftMinutes) || !Number.isFinite(thresholdMinutes)) {
    throw new Error('Overtime minutes must be finite numbers');
  }
  const prior = Math.max(0, priorMinutes);
  const shift = Math.max(0, shiftMinutes);
  const threshold = Math.max(0, thresholdMinutes);
  const regular = Math.max(0, Math.min(prior + shift, threshold) - Math.min(prior, threshold));
  return { regular, overtime: shift - regular };
}

const csvCell = (value: string | number): string => {
  const cell = String(value);
  return /[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
};
const iso = (value: Date | string): string => (value instanceof Date ? value : new Date(value)).toISOString();

async function access(db: DB, p: Principal | null, permission: string, location: string | null): Promise<string> {
  if (!p) throw new PlatformError('Sign in required', 401);
  if (!location) throw new PlatformError('Choose an active location', 403);
  await requirePermission(db, p, permission, location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return location;
}
async function audit(db: DB, p: Principal, action: string, entity: string, id: string, location: string, after: unknown): Promise<void> {
  await auditAuth(db, p, action, entity, id, location, after);
}
// Lock the user row so one user cannot open two shifts or two timers at once.
async function lockUser(trx: Transaction<unknown>, p: Principal, userId: string): Promise<void> {
  const row = (await sql<{ id: string }>`SELECT id FROM users WHERE organization_id=${p.orgId} AND id=${userId} AND is_active FOR UPDATE`.execute(trx)).rows[0];
  if (!row) throw new PlatformError('User not found', 404);
}
const actorId = (p: Principal): string | null => (p.kind === 'session' ? p.userId : null);

// Shift clock
type ShiftRecord = { id: string; organization_id: string; location_id: string; user_id: string; clocked_in_at: Date; clocked_out_at: Date | null };
async function loadShift(db: DB, p: Principal, id: string, lock = false): Promise<ShiftRecord> {
  const row = (await sql<ShiftRecord>`SELECT id,organization_id,location_id,user_id,clocked_in_at,clocked_out_at
    FROM shift_entries WHERE organization_id=${p.orgId} AND id=${id} ${lock ? sql`FOR UPDATE` : sql``}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Shift not found', 404);
  return row;
}

export async function clockIn(db: Kysely<unknown>, p: Principal, input: z.infer<typeof clockInInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const location = await access(trx, p, 'timeclock.write', input.location_id ?? p.locationId);
    await lockUser(trx, p, p.userId);
    const open = (await sql<{ id: string }>`SELECT id FROM shift_entries
      WHERE organization_id=${p.orgId} AND user_id=${p.userId} AND clocked_out_at IS NULL`.execute(trx)).rows[0];
    if (open) throw new PlatformError('You already have an open shift', 409);
    const row = (await sql<Row>`INSERT INTO shift_entries(organization_id,location_id,user_id,note)
      VALUES (${p.orgId},${location},${p.userId},${input.note ?? null}) RETURNING *`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Shift creation failed');
    await audit(trx, p, 'timeclock.shift.clock_in', 'shift_entry', row.id, location, row);
    return row;
  });
}

export async function clockOut(db: Kysely<unknown>, p: Principal, input: z.infer<typeof clockOutInput>): Promise<Row> {
  const target = input.user_id ?? p.userId;
  const other = target !== p.userId;
  const reason = input.reason?.trim() || null;
  if (other && !reason) throw new PlatformError('Give a reason to clock out another user');
  return db.transaction().execute(async trx => {
    const shift = (await sql<ShiftRecord>`SELECT id,organization_id,location_id,user_id,clocked_in_at,clocked_out_at
      FROM shift_entries WHERE organization_id=${p.orgId} AND user_id=${target} AND clocked_out_at IS NULL FOR UPDATE`.execute(trx)).rows[0];
    if (!shift) throw new PlatformError('No open shift found', 404);
    await access(trx, p, other ? 'timeclock.manage' : 'timeclock.write', shift.location_id);
    const openBreak = (await sql<{ id: string }>`SELECT id FROM shift_breaks
      WHERE organization_id=${p.orgId} AND shift_entry_id=${shift.id} AND ended_at IS NULL FOR UPDATE`.execute(trx)).rows[0];
    if (openBreak) throw new PlatformError('End the open break before clocking out', 409);
    const row = (await sql<Row>`UPDATE shift_entries SET clocked_out_at=now(), clocked_out_by=${actorId(p)}, clocked_out_reason=${other ? reason : null}
      WHERE organization_id=${p.orgId} AND id=${shift.id} RETURNING *`.execute(trx)).rows[0];
    if (!row) throw new Error('Shift clock-out failed');
    await audit(trx, p, other ? 'timeclock.shift.clock_out_other' : 'timeclock.shift.clock_out', 'shift_entry', shift.id, shift.location_id, row);
    return row;
  });
}

export async function startBreak(db: Kysely<unknown>, p: Principal, shiftId: string): Promise<Row> {
  return db.transaction().execute(async trx => {
    const shift = await loadShift(trx, p, shiftId, true);
    if (shift.user_id !== p.userId) throw new PlatformError('You can only change your own shift', 403);
    const location = await access(trx, p, 'timeclock.write', shift.location_id);
    if (shift.clocked_out_at) throw new PlatformError('Shift is closed', 409);
    const open = (await sql<{ id: string }>`SELECT id FROM shift_breaks
      WHERE organization_id=${p.orgId} AND shift_entry_id=${shift.id} AND ended_at IS NULL`.execute(trx)).rows[0];
    if (open) throw new PlatformError('A break is already open', 409);
    const row = (await sql<Row>`INSERT INTO shift_breaks(organization_id,location_id,shift_entry_id)
      VALUES (${p.orgId},${location},${shift.id}) RETURNING *`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Break creation failed');
    await audit(trx, p, 'timeclock.break.start', 'shift_break', row.id, location, row);
    return row;
  });
}

export async function endBreak(db: Kysely<unknown>, p: Principal, shiftId: string): Promise<Row> {
  return db.transaction().execute(async trx => {
    const shift = await loadShift(trx, p, shiftId, true);
    if (shift.user_id !== p.userId) throw new PlatformError('You can only change your own shift', 403);
    const location = await access(trx, p, 'timeclock.write', shift.location_id);
    const open = (await sql<{ id: string }>`SELECT id FROM shift_breaks
      WHERE organization_id=${p.orgId} AND shift_entry_id=${shift.id} AND ended_at IS NULL FOR UPDATE`.execute(trx)).rows[0];
    if (!open) throw new PlatformError('No open break', 409);
    const row = (await sql<Row>`UPDATE shift_breaks SET ended_at=now()
      WHERE organization_id=${p.orgId} AND id=${open.id} RETURNING *`.execute(trx)).rows[0];
    if (!row) throw new Error('Break end failed');
    await audit(trx, p, 'timeclock.break.end', 'shift_break', open.id, location, row);
    return row;
  });
}

export async function currentShift(db: DB, p: Principal): Promise<Row> {
  const shift = (await sql<Row>`SELECT s.*, l.name AS location_name FROM shift_entries s JOIN locations l ON l.id=s.location_id
    WHERE s.organization_id=${p.orgId} AND s.user_id=${p.userId} AND s.clocked_out_at IS NULL`.execute(db)).rows[0] ?? null;
  if (!shift || typeof shift.id !== 'string') return { shift: null, open_break: null };
  const openBreak = (await sql<Row>`SELECT * FROM shift_breaks
    WHERE organization_id=${p.orgId} AND shift_entry_id=${shift.id} AND ended_at IS NULL`.execute(db)).rows[0] ?? null;
  return { shift, open_break: openBreak };
}

export async function listShifts(db: DB, p: Principal, q: z.infer<typeof shiftListQuery>): Promise<Row[]> {
  const location = await access(db, p, 'timeclock.read', q.location_id);
  const manage = await can(db, p, 'timeclock.manage', location);
  const userId = manage ? (q.user_id ?? null) : p.userId;
  return (await sql<Row>`SELECT s.*, u.display_name AS user_name,
      COALESCE((SELECT sum(FLOOR(EXTRACT(EPOCH FROM (b.ended_at - b.started_at)) / 60)) FROM shift_breaks b
        WHERE b.shift_entry_id=s.id AND b.ended_at IS NOT NULL), 0)::int AS break_minutes,
      COALESCE((SELECT sum(a.minutes) FROM shift_adjustments a WHERE a.shift_entry_id=s.id), 0)::int AS adjustment_minutes,
      FLOOR(EXTRACT(EPOCH FROM (s.clocked_out_at - s.clocked_in_at)) / 60)::int AS shift_minutes,
      (FLOOR(EXTRACT(EPOCH FROM (s.clocked_out_at - s.clocked_in_at)) / 60)
        - COALESCE((SELECT sum(FLOOR(EXTRACT(EPOCH FROM (b.ended_at - b.started_at)) / 60)) FROM shift_breaks b
          WHERE b.shift_entry_id=s.id AND b.ended_at IS NOT NULL), 0))::int AS worked_minutes
    FROM shift_entries s JOIN users u ON u.id=s.user_id
    WHERE s.organization_id=${p.orgId} AND s.location_id=${location}
      AND (${userId ?? null}::uuid IS NULL OR s.user_id=${userId ?? null}::uuid)
      AND (${q.from ?? null}::date IS NULL OR s.clocked_in_at >= ${q.from ?? null}::date)
      AND (${q.to ?? null}::date IS NULL OR s.clocked_in_at < (${q.to ?? null}::date + interval '1 day'))
    ORDER BY s.clocked_in_at DESC, s.id LIMIT 200`.execute(db)).rows;
}

export async function addShiftAdjustment(db: Kysely<unknown>, p: Principal, shiftId: string, input: z.infer<typeof shiftAdjustmentInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const shift = await loadShift(trx, p, shiftId, true);
    const location = await access(trx, p, 'timeclock.manage', shift.location_id);
    if (!shift.clocked_out_at) throw new PlatformError('Only closed shifts can take adjustments', 409);
    const row = (await sql<Row>`INSERT INTO shift_adjustments(organization_id,location_id,shift_entry_id,minutes,reason,created_by)
      VALUES (${p.orgId},${location},${shift.id},${input.minutes},${input.reason},${actorId(p)}) RETURNING *`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Adjustment creation failed');
    await audit(trx, p, 'timeclock.shift.adjust', 'shift_entry', shift.id, location, row);
    return row;
  });
}

export type OvertimeRule = { location_id: string; weekly_threshold_minutes: number; overtime_multiplier: string; updated_by: string | null; updated_at: string | null };
const defaultOvertimeMinutes = 2400;
const defaultOvertimeMultiplier = '1.50';

export async function getOvertimeRule(db: DB, p: Principal, location: string): Promise<OvertimeRule> {
  await access(db, p, 'timeclock.manage', location);
  const row = (await sql<OvertimeRule>`SELECT location_id, weekly_threshold_minutes, overtime_multiplier::text AS overtime_multiplier, updated_by, updated_at::text AS updated_at
    FROM overtime_rules WHERE organization_id=${p.orgId} AND location_id=${location}`.execute(db)).rows[0];
  return row ?? { location_id: location, weekly_threshold_minutes: defaultOvertimeMinutes, overtime_multiplier: defaultOvertimeMultiplier, updated_by: null, updated_at: null };
}

export async function updateOvertimeRule(db: Kysely<unknown>, p: Principal, input: z.infer<typeof overtimeRuleInput>): Promise<OvertimeRule> {
  return db.transaction().execute(async trx => {
    const location = await access(trx, p, 'timeclock.manage', input.location_id);
    const before = (await sql<OvertimeRule>`SELECT location_id, weekly_threshold_minutes, overtime_multiplier::text AS overtime_multiplier, updated_by, updated_at::text AS updated_at
      FROM overtime_rules WHERE organization_id=${p.orgId} AND location_id=${location}`.execute(trx)).rows[0] ?? null;
    // A missing multiplier keeps the saved value, or the 1.50 default for a new rule.
    const multiplier = input.overtime_multiplier ?? before?.overtime_multiplier ?? defaultOvertimeMultiplier;
    const row = (await sql<OvertimeRule>`INSERT INTO overtime_rules(organization_id, location_id, weekly_threshold_minutes, overtime_multiplier, updated_by)
      VALUES (${p.orgId}, ${location}, ${input.weekly_threshold_minutes}, ${multiplier}::numeric, ${actorId(p)})
      ON CONFLICT(location_id) DO UPDATE SET weekly_threshold_minutes=EXCLUDED.weekly_threshold_minutes, overtime_multiplier=EXCLUDED.overtime_multiplier, updated_by=EXCLUDED.updated_by, updated_at=now()
      RETURNING location_id, weekly_threshold_minutes, overtime_multiplier::text AS overtime_multiplier, updated_by, updated_at::text AS updated_at`.execute(trx)).rows[0];
    if (!row) throw new Error('Overtime rule update failed');
    await audit(trx, p, 'timeclock.overtime_rule.update', 'location', location, location, { before, after: row });
    return row;
  });
}
// A user can get a schedule or a labor rate only at a location where they hold a role (SuperAdmin counts everywhere).
async function ensureAssignedUser(trx: Transaction<unknown>, p: Principal, userId: string, location: string): Promise<void> {
  const user = (await sql<{ id: string }>`SELECT id FROM users WHERE organization_id=${p.orgId} AND id=${userId} AND is_active FOR UPDATE`.execute(trx)).rows[0];
  if (!user) throw new PlatformError('User not found', 404);
  const assigned = (await sql`SELECT 1 FROM user_roles WHERE user_id=${userId}
    AND (location_id=${location} OR role_code='SuperAdmin') LIMIT 1`.execute(trx)).rows[0];
  if (!assigned) throw new PlatformError('User is not assigned to this location', 400);
}

// Billable labor rates: a location default (user_id null) and optional per-user hourly rates.
// Timer stop uses the user rate first, then the location default, when no unit price is typed.
export async function listLaborRates(db: DB, p: Principal, location: string): Promise<Row[]> {
  const loc = await access(db, p, 'timeclock.manage', location);
  return (await sql<Row>`SELECT r.id, r.organization_id, r.location_id, r.user_id, u.display_name AS user_name, r.hourly_rate::text AS hourly_rate,
      r.updated_by, r.created_at, r.updated_at
    FROM labor_rates r LEFT JOIN users u ON u.id=r.user_id
    WHERE r.organization_id=${p.orgId} AND r.location_id=${loc}
    ORDER BY (r.user_id IS NOT NULL), u.display_name, r.id`.execute(db)).rows;
}

export async function setLaborRate(db: Kysely<unknown>, p: Principal, input: z.infer<typeof laborRateInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const location = await access(trx, p, 'timeclock.manage', input.location_id);
    const userId = input.user_id ?? null;
    if (userId) await ensureAssignedUser(trx, p, userId, location);
    const saved = (await sql<{ id: string }>`INSERT INTO labor_rates(organization_id, location_id, user_id, hourly_rate, updated_by)
      VALUES (${p.orgId}, ${location}, ${userId}, ${input.hourly_rate}::numeric, ${actorId(p)})
      ON CONFLICT (location_id, user_id) DO UPDATE SET hourly_rate=EXCLUDED.hourly_rate, updated_by=EXCLUDED.updated_by, updated_at=now()
      RETURNING id`.execute(trx)).rows[0];
    if (!saved?.id) throw new Error('Labor rate save failed');
    const row = (await sql<Row>`SELECT r.id, r.organization_id, r.location_id, r.user_id, u.display_name AS user_name, r.hourly_rate::text AS hourly_rate,
        r.updated_by, r.created_at, r.updated_at
      FROM labor_rates r LEFT JOIN users u ON u.id=r.user_id WHERE r.organization_id=${p.orgId} AND r.id=${saved.id}`.execute(trx)).rows[0];
    if (!row) throw new Error('Labor rate load failed');
    await audit(trx, p, 'timeclock.labor_rate.update', 'labor_rate', saved.id, location, row);
    return row;
  });
}

export async function deleteLaborRate(db: Kysely<unknown>, p: Principal, id: string): Promise<{ ok: boolean }> {
  return db.transaction().execute(async trx => {
    const current = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM labor_rates
      WHERE organization_id=${p.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!current) throw new PlatformError('Labor rate not found', 404);
    await access(trx, p, 'timeclock.manage', current.location_id);
    const row = (await sql<Row>`DELETE FROM labor_rates WHERE organization_id=${p.orgId} AND id=${id}
      RETURNING id, location_id, user_id, hourly_rate::text AS hourly_rate`.execute(trx)).rows[0];
    if (!row) throw new PlatformError('Labor rate not found', 404);
    await audit(trx, p, 'timeclock.labor_rate.delete', 'labor_rate', id, current.location_id, row);
    return { ok: true };
  });
}

// Weekly shift schedules: a plan only. Schedules do not create shifts or affect payroll until a user clocks in.
export async function listSchedules(db: DB, p: Principal, location: string): Promise<Row[]> {
  await access(db, p, 'timeclock.read', location);
  return (await sql<Row>`SELECT sc.id, sc.organization_id, sc.location_id, sc.user_id, u.display_name AS user_name, sc.day_of_week,
      to_char(sc.start_time, 'HH24:MI') AS start_time, to_char(sc.end_time, 'HH24:MI') AS end_time, sc.note, sc.created_at, sc.updated_at
    FROM shift_schedules sc JOIN users u ON u.id=sc.user_id
    WHERE sc.organization_id=${p.orgId} AND sc.location_id=${location}
    ORDER BY sc.day_of_week, sc.start_time, u.display_name, sc.id`.execute(db)).rows;
}

export async function createSchedule(db: Kysely<unknown>, p: Principal, input: z.infer<typeof scheduleInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const location = await access(trx, p, 'timeclock.manage', input.location_id);
    await ensureAssignedUser(trx, p, input.user_id, location);
    const overlap = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM shift_schedules
      WHERE organization_id=${p.orgId} AND location_id=${location} AND user_id=${input.user_id} AND day_of_week=${input.day_of_week}
        AND start_time < ${input.end_time}::time AND end_time > ${input.start_time}::time) AS ok`.execute(trx)).rows[0]?.ok;
    if (overlap) throw new PlatformError('Schedule overlaps another shift for this user', 409);
    const row = (await sql<Row>`INSERT INTO shift_schedules(organization_id, location_id, user_id, day_of_week, start_time, end_time, note, created_by)
      VALUES (${p.orgId}, ${location}, ${input.user_id}, ${input.day_of_week}, ${input.start_time}::time, ${input.end_time}::time, ${input.note ?? null}, ${actorId(p)})
      RETURNING id, organization_id, location_id, user_id, day_of_week, to_char(start_time, 'HH24:MI') AS start_time,
        to_char(end_time, 'HH24:MI') AS end_time, note, created_at, updated_at`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Schedule creation failed');
    const named = (await sql<Row>`SELECT sc.id, sc.organization_id, sc.location_id, sc.user_id, u.display_name AS user_name, sc.day_of_week,
        to_char(sc.start_time, 'HH24:MI') AS start_time, to_char(sc.end_time, 'HH24:MI') AS end_time, sc.note, sc.created_at, sc.updated_at
      FROM shift_schedules sc JOIN users u ON u.id=sc.user_id WHERE sc.organization_id=${p.orgId} AND sc.id=${row.id}`.execute(trx)).rows[0] ?? row;
    await audit(trx, p, 'timeclock.schedule.create', 'shift_schedule', row.id, location, named);
    return named;
  });
}

export async function deleteSchedule(db: Kysely<unknown>, p: Principal, id: string): Promise<{ ok: boolean }> {
  return db.transaction().execute(async trx => {
    const current = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM shift_schedules
      WHERE organization_id=${p.orgId} AND id=${id} FOR UPDATE`.execute(trx)).rows[0];
    if (!current) throw new PlatformError('Schedule not found', 404);
    await access(trx, p, 'timeclock.manage', current.location_id);
    const row = (await sql<Row>`DELETE FROM shift_schedules WHERE organization_id=${p.orgId} AND id=${id}
      RETURNING id, location_id, user_id, day_of_week, to_char(start_time, 'HH24:MI') AS start_time, to_char(end_time, 'HH24:MI') AS end_time, note`.
      execute(trx)).rows[0];
    if (!row) throw new PlatformError('Schedule not found', 404);
    await audit(trx, p, 'timeclock.schedule.delete', 'shift_schedule', id, current.location_id, row);
    return { ok: true };
  });
}
// Pay hours for a payroll week: regular minutes count once; overtime minutes count times the multiplier.
// The multiplier has at most two decimals; the result is hours with two decimals, rounded half-up.
export function overtimePayHours(regularMinutes: number, overtimeMinutes: number, multiplier: string): string {
  if (!Number.isFinite(regularMinutes) || !Number.isFinite(overtimeMinutes)) throw new Error('Pay minutes must be finite numbers');
  if (!/^\d{1,2}(?:\.\d{1,2})?$/.test(multiplier)) throw new Error('Multiplier must be a decimal with at most two places');
  const hundredths = Math.round(Number(multiplier) * 100);
  const regular = Math.max(0, Math.round(regularMinutes));
  const overtime = Math.max(0, Math.round(overtimeMinutes));
  const payCents = Math.round((regular * 100 + overtime * hundredths) / 60);
  return `${Math.floor(payCents / 100)}.${String(payCents % 100).padStart(2, '0')}`;
}
type PayrollShiftRow = {
  user_id: string; user_name: string; clocked_in_at: Date; clocked_out_at: Date; week_start: string;
  shift_minutes: number; break_minutes: number; adjustment_minutes: number;
};
type PayrollComputedRow = PayrollShiftRow & {
  worked_minutes: number; total_minutes: number; regular_minutes: number; overtime_minutes: number; pay_hours: string;
};

async function loadOvertimeRule(db: DB, org: string, location: string): Promise<{ threshold: number; multiplier: string }> {
  const rule = (await sql<{ weekly_threshold_minutes: number; overtime_multiplier: string }>`SELECT weekly_threshold_minutes, overtime_multiplier::text AS overtime_multiplier FROM overtime_rules
    WHERE organization_id=${org} AND location_id=${location}`.execute(db)).rows[0];
  return { threshold: rule?.weekly_threshold_minutes ?? defaultOvertimeMinutes, multiplier: rule?.overtime_multiplier ?? defaultOvertimeMultiplier };
}
// Closed shifts in the date range by clock-in date. Worked minutes are shift minutes minus break minutes.
// Total minutes add the shift adjustments; a negative total becomes zero.
// Minutes are grouped per user by Monday-to-Sunday week in the location timezone; minutes above the
// location overtime threshold are overtime.
async function payrollShiftRows(db: DB, org: string, location: string, from: string | null, to: string | null): Promise<PayrollShiftRow[]> {
  return (await sql<PayrollShiftRow>`SELECT
      s.user_id, u.display_name AS user_name, s.clocked_in_at, s.clocked_out_at,
      to_char(date_trunc('week', s.clocked_in_at AT TIME ZONE l.timezone), 'YYYY-MM-DD') AS week_start,
      FLOOR(EXTRACT(EPOCH FROM (s.clocked_out_at - s.clocked_in_at)) / 60)::int AS shift_minutes,
      COALESCE((SELECT sum(FLOOR(EXTRACT(EPOCH FROM (b.ended_at - b.started_at)) / 60)) FROM shift_breaks b
        WHERE b.shift_entry_id=s.id AND b.ended_at IS NOT NULL), 0)::int AS break_minutes,
      COALESCE((SELECT sum(a.minutes) FROM shift_adjustments a WHERE a.shift_entry_id=s.id), 0)::int AS adjustment_minutes
    FROM shift_entries s JOIN users u ON u.id=s.user_id
    JOIN locations l ON l.id=s.location_id AND l.organization_id=s.organization_id
    WHERE s.organization_id=${org} AND s.location_id=${location} AND s.clocked_out_at IS NOT NULL
      AND (${from}::date IS NULL OR s.clocked_in_at >= ${from}::date)
      AND (${to}::date IS NULL OR s.clocked_in_at < (${to}::date + interval '1 day'))
    ORDER BY u.display_name, s.clocked_in_at, s.id`.execute(db)).rows;
}

function computePayrollRows(rows: PayrollShiftRow[], threshold: number, multiplier: string): PayrollComputedRow[] {
  const usedByWeek = new Map<string, number>();
  return rows.map(row => {
    const worked = Math.max(0, row.shift_minutes - row.break_minutes);
    const total = Math.max(0, worked + row.adjustment_minutes);
    const weekKey = `${row.user_id}:${row.week_start}`;
    const prior = usedByWeek.get(weekKey) ?? 0;
    const split = weeklyOvertimeSplit(prior, total, threshold);
    usedByWeek.set(weekKey, prior + total);
    return {
      ...row, worked_minutes: worked, total_minutes: total, regular_minutes: split.regular, overtime_minutes: split.overtime,
      pay_hours: overtimePayHours(split.regular, split.overtime, multiplier),
    };
  });
}

// Payroll CSV: one row per closed shift; pay hours use the same per-shift split as a payroll run.
export async function payrollCsv(db: DB, p: Principal, q: z.infer<typeof reportQuery>): Promise<string> {
  const location = await access(db, p, 'timeclock.manage', q.location_id);
  const rule = await loadOvertimeRule(db, p.orgId, location);
  const rows = computePayrollRows(await payrollShiftRows(db, p.orgId, location, q.from ?? null, q.to ?? null), rule.threshold, rule.multiplier);
  const lines = ['user,clocked_in,clocked_out,week_start,break_minutes,worked_minutes,adjustment_minutes,total_minutes,regular_minutes,overtime_minutes,overtime_multiplier,pay_hours'];
  for (const row of rows) {
    lines.push([row.user_name, iso(row.clocked_in_at), iso(row.clocked_out_at), row.week_start, row.break_minutes, row.worked_minutes,
      row.adjustment_minutes, row.total_minutes, row.regular_minutes, row.overtime_minutes, rule.multiplier, row.pay_hours].map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

// Payroll processing: a processed run snapshots per-user minutes and pay hours for a closed date range.
// Open shifts at the location and date ranges that overlap an existing run are rejected.
const hoursToCents = (value: string): number => {
  const [whole = '0', fraction = ''] = value.split('.');
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0').slice(0, 2));
};
const centsToHours = (cents: number): string => `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
const payrollRunColumns = sql`r.id, r.organization_id, r.location_id, to_char(r.from_date, 'YYYY-MM-DD') AS from_date,
  to_char(r.to_date, 'YYYY-MM-DD') AS to_date, r.weekly_threshold_minutes, r.overtime_multiplier::text AS overtime_multiplier,
  r.shift_count, r.employee_count, r.regular_minutes, r.overtime_minutes, r.pay_hours::text AS pay_hours, r.note, r.processed_by,
  u.display_name AS processed_by_name, r.processed_at`;

async function loadPayrollLines(db: DB, org: string, runId: string): Promise<Row[]> {
  return (await sql<Row>`SELECT id, payroll_run_id, user_id, user_name, shift_count, regular_minutes, overtime_minutes, pay_hours::text AS pay_hours
    FROM payroll_run_lines WHERE organization_id=${org} AND payroll_run_id=${runId} ORDER BY user_name, id`.execute(db)).rows;
}

async function loadPayrollRun(db: DB, org: string, id: string): Promise<Row> {
  const run = (await sql<Row>`SELECT ${payrollRunColumns} FROM payroll_runs r LEFT JOIN users u ON u.id=r.processed_by
    WHERE r.organization_id=${org} AND r.id=${id}`.execute(db)).rows[0];
  if (!run) throw new PlatformError('Payroll run not found', 404);
  return { ...run, lines: await loadPayrollLines(db, org, id) };
}

export async function listPayrollRuns(db: DB, p: Principal, location: string): Promise<Row[]> {
  const loc = await access(db, p, 'timeclock.manage', location);
  const runs = (await sql<Row>`SELECT ${payrollRunColumns} FROM payroll_runs r LEFT JOIN users u ON u.id=r.processed_by
    WHERE r.organization_id=${p.orgId} AND r.location_id=${loc} ORDER BY r.processed_at DESC, r.id DESC LIMIT 100`.execute(db)).rows;
  if (!runs.length) return [];
  const lines = (await sql<Row>`SELECT id, payroll_run_id, user_id, user_name, shift_count, regular_minutes, overtime_minutes, pay_hours::text AS pay_hours
    FROM payroll_run_lines WHERE organization_id=${p.orgId}
      AND payroll_run_id IN (SELECT id FROM payroll_runs WHERE organization_id=${p.orgId} AND location_id=${loc})
    ORDER BY user_name, id`.execute(db)).rows;
  const byRun = new Map<string, Row[]>();
  for (const line of lines) {
    const key = String(line.payroll_run_id);
    byRun.set(key, [...(byRun.get(key) ?? []), line]);
  }
  return runs.map(run => ({ ...run, lines: byRun.get(String(run.id)) ?? [] }));
}

export async function createPayrollRun(db: Kysely<unknown>, p: Principal, input: z.infer<typeof payrollRunInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const location = await access(trx, p, 'timeclock.manage', input.location_id);
    // Lock the location so two requests cannot process overlapping runs at the same time.
    const locked = (await sql<{ id: string }>`SELECT id FROM locations WHERE organization_id=${p.orgId} AND id=${location} FOR UPDATE`.execute(trx)).rows[0];
    if (!locked) throw new PlatformError('Location not found', 404);
    const open = (await sql<{ n: number }>`SELECT count(*)::int AS n FROM shift_entries
      WHERE organization_id=${p.orgId} AND location_id=${location} AND clocked_out_at IS NULL`.execute(trx)).rows[0]?.n ?? 0;
    if (open > 0) throw new PlatformError('Clock out open shifts before processing payroll', 409);
    const overlap = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM payroll_runs
      WHERE organization_id=${p.orgId} AND location_id=${location} AND from_date <= ${input.to}::date AND to_date >= ${input.from}::date) AS ok`.execute(trx)).rows[0]?.ok;
    if (overlap) throw new PlatformError('This date range overlaps a processed payroll run', 409);
    const rule = await loadOvertimeRule(trx, p.orgId, location);
    const rows = computePayrollRows(await payrollShiftRows(trx, p.orgId, location, input.from, input.to), rule.threshold, rule.multiplier);
    if (!rows.length) throw new PlatformError('No closed shifts in this date range', 409);
    type Totals = { user_id: string; user_name: string; shift_count: number; regular_minutes: number; overtime_minutes: number; pay_cents: number };
    const byUser = new Map<string, Totals>();
    for (const row of rows) {
      const current = byUser.get(row.user_id) ?? { user_id: row.user_id, user_name: row.user_name, shift_count: 0, regular_minutes: 0, overtime_minutes: 0, pay_cents: 0 };
      current.shift_count += 1;
      current.regular_minutes += row.regular_minutes;
      current.overtime_minutes += row.overtime_minutes;
      current.pay_cents += hoursToCents(row.pay_hours);
      byUser.set(row.user_id, current);
    }
    const totals = [...byUser.values()];
    const regularTotal = totals.reduce((sum, total) => sum + total.regular_minutes, 0);
    const overtimeTotal = totals.reduce((sum, total) => sum + total.overtime_minutes, 0);
    const payTotal = totals.reduce((sum, total) => sum + total.pay_cents, 0);
    const saved = (await sql<{ id: string }>`INSERT INTO payroll_runs(organization_id, location_id, from_date, to_date,
        weekly_threshold_minutes, overtime_multiplier, shift_count, employee_count, regular_minutes, overtime_minutes, pay_hours, note, processed_by)
      VALUES (${p.orgId}, ${location}, ${input.from}::date, ${input.to}::date, ${rule.threshold}, ${rule.multiplier}::numeric,
        ${rows.length}, ${totals.length}, ${regularTotal}, ${overtimeTotal}, ${centsToHours(payTotal)}::numeric, ${input.note ?? null}, ${actorId(p)})
      RETURNING id`.execute(trx)).rows[0];
    if (!saved?.id) throw new Error('Payroll run creation failed');
    for (const total of totals) {
      await sql`INSERT INTO payroll_run_lines(organization_id, location_id, payroll_run_id, user_id, user_name, shift_count, regular_minutes, overtime_minutes, pay_hours)
        VALUES (${p.orgId}, ${location}, ${saved.id}, ${total.user_id}, ${total.user_name}, ${total.shift_count}, ${total.regular_minutes}, ${total.overtime_minutes}, ${centsToHours(total.pay_cents)}::numeric)`.execute(trx);
    }
    const row = await loadPayrollRun(trx, p.orgId, saved.id);
    await audit(trx, p, 'timeclock.payroll.process', 'payroll_run', saved.id, location, row);
    return row;
  });
}

// Tech efficiency: per user, rounded timer minutes and the labor lines those timers created.
export async function efficiencySummary(db: DB, p: Principal, q: z.infer<typeof reportQuery>): Promise<Row[]> {
  const location = await access(db, p, 'timeclock.manage', q.location_id);
  return (await sql<Row>`SELECT u.id AS user_id, u.display_name AS user_name,
      COALESCE(sum(t.rounded_minutes), 0)::int AS timer_minutes,
      round(COALESCE(sum(t.rounded_minutes), 0)::numeric / 60, 2)::numeric(12,2)::text AS timer_hours,
      count(t.id)::int AS timer_count,
      count(DISTINCT t.work_order_line_id)::int AS labor_line_count
    FROM job_timers t JOIN users u ON u.id=t.user_id
    WHERE t.organization_id=${p.orgId} AND t.location_id=${location} AND t.stopped_at IS NOT NULL
      AND (${q.from ?? null}::date IS NULL OR t.started_at >= ${q.from ?? null}::date)
      AND (${q.to ?? null}::date IS NULL OR t.started_at < (${q.to ?? null}::date + interval '1 day'))
    GROUP BY u.id, u.display_name ORDER BY u.display_name`.execute(db)).rows;
}

// Job timers
type TimerRecord = {
  id: string; organization_id: string; location_id: string; work_order_id: string; user_id: string;
  started_at: Date; stopped_at: Date | null; note: string | null; elapsed_minutes: number | null;
  rounded_minutes: number | null; work_order_line_id: string | null; elapsed_now: number;
};

export async function startTimer(db: Kysely<unknown>, p: Principal, input: z.infer<typeof timerStartInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const order = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM work_orders
      WHERE organization_id=${p.orgId} AND id=${input.work_order_id} FOR SHARE`.execute(trx)).rows[0];
    if (!order) throw new PlatformError('Work order not found', 404);
    if (!p.locationId) throw new PlatformError('Choose an active location', 403);
    if (order.location_id !== p.locationId) throw new PlatformError('Work order is at another location', 409);
    const location = await access(trx, p, 'timeclock.write', order.location_id);
    await lockUser(trx, p, p.userId);
    const running = (await sql<{ id: string }>`SELECT id FROM job_timers
      WHERE organization_id=${p.orgId} AND user_id=${p.userId} AND stopped_at IS NULL`.execute(trx)).rows[0];
    if (running) throw new PlatformError('You already have a running timer', 409);
    const row = (await sql<Row>`INSERT INTO job_timers(organization_id,location_id,work_order_id,user_id,note)
      VALUES (${p.orgId},${location},${order.id},${p.userId},${input.note ?? null}) RETURNING *`.execute(trx)).rows[0];
    if (!row || typeof row.id !== 'string') throw new Error('Timer start failed');
    await audit(trx, p, 'timeclock.timer.start', 'job_timer', row.id, location, row);
    return row;
  });
}

export async function stopTimer(db: Kysely<unknown>, p: Principal, timerId: string, input: z.infer<typeof timerStopInput>): Promise<Row> {
  return db.transaction().execute(async trx => {
    const timer = (await sql<TimerRecord>`SELECT id,organization_id,location_id,work_order_id,user_id,started_at,stopped_at,note,
        elapsed_minutes,rounded_minutes,work_order_line_id,
        GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - started_at)) / 60))::int AS elapsed_now
      FROM job_timers WHERE organization_id=${p.orgId} AND id=${timerId} FOR UPDATE`.execute(trx)).rows[0];
    if (!timer) throw new PlatformError('Timer not found', 404);
    if (timer.user_id !== p.userId) throw new PlatformError('You can only stop your own timer', 403);
    const location = await access(trx, p, 'timeclock.write', timer.location_id);
    if (timer.stopped_at) throw new PlatformError('Timer is already stopped', 409);
    // Compute elapsed minutes from the locked row using database time, then round and convert to hours.
    const elapsed = Math.max(0, timer.elapsed_now);
    const rounded = roundTimerMinutes(elapsed);
    const user = (await sql<{ display_name: string }>`SELECT display_name FROM users WHERE organization_id=${p.orgId} AND id=${p.userId}`.execute(trx)).rows[0];
    const description = `Labor - ${user?.display_name ?? 'Technician'}${timer.note ? ` (${timer.note})` : ''}`.slice(0, 200);
    // No typed unit price: use the user's hourly rate, then the location default, then zero.
    const rate = (await sql<{ hourly_rate: string }>`SELECT hourly_rate::text AS hourly_rate FROM labor_rates
      WHERE organization_id=${p.orgId} AND location_id=${location} AND (user_id=${p.userId} OR user_id IS NULL)
      ORDER BY (user_id IS NULL) LIMIT 1`.execute(trx)).rows[0]?.hourly_rate;
    const line = await addTimerLaborLine(trx, p, timer.work_order_id, location, {
      description, quantity: timerHours(rounded), unit_price: input.unit_price ?? rate ?? '0',
    });
    if (typeof line.id !== 'string') throw new Error('Labor line creation failed');
    const row = (await sql<Row>`UPDATE job_timers SET stopped_at=now(), elapsed_minutes=${elapsed}, rounded_minutes=${rounded}, work_order_line_id=${line.id}
      WHERE organization_id=${p.orgId} AND id=${timer.id} RETURNING *`.execute(trx)).rows[0];
    if (!row) throw new Error('Timer stop failed');
    await audit(trx, p, 'timeclock.timer.stop', 'job_timer', timer.id, location, { timer: row, work_order_line_id: line.id });
    return row;
  });
}

export async function currentTimer(db: DB, p: Principal): Promise<Row> {
  const timer = (await sql<Row>`SELECT t.*, 'WO-' || lpad(w.number::text, 6, '0') AS work_order_number
    FROM job_timers t JOIN work_orders w ON w.organization_id=t.organization_id AND w.id=t.work_order_id
    WHERE t.organization_id=${p.orgId} AND t.user_id=${p.userId} AND t.stopped_at IS NULL`.execute(db)).rows[0] ?? null;
  return { timer };
}

export async function listTimers(db: DB, p: Principal, workOrderId: string): Promise<Row[]> {
  const order = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM work_orders
    WHERE organization_id=${p.orgId} AND id=${workOrderId}`.execute(db)).rows[0];
  if (!order) throw new PlatformError('Work order not found', 404);
  await access(db, p, 'timeclock.read', order.location_id);
  return (await sql<Row>`SELECT t.*, u.display_name AS user_name, 'WO-' || lpad(w.number::text, 6, '0') AS work_order_number
    FROM job_timers t JOIN users u ON u.id=t.user_id
    JOIN work_orders w ON w.organization_id=t.organization_id AND w.id=t.work_order_id
    WHERE t.organization_id=${p.orgId} AND t.work_order_id=${order.id} ORDER BY t.started_at, t.id`.execute(db)).rows;
}
