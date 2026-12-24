import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import { z } from 'zod';
import { principal } from './auth-routes.js';
import { PlatformError, uuid } from './platform.js';
import {
  clockInInput, clockOutInput, shiftAdjustmentInput, timerStartInput, timerStopInput, shiftListQuery, reportQuery,
  overtimeRuleQuery, overtimeRuleInput, scheduleInput, laborRateInput,
  clockIn, clockOut, startBreak, endBreak, currentShift, listShifts, addShiftAdjustment, payrollCsv, efficiencySummary,
  startTimer, stopTimer, currentTimer, listTimers, getOvertimeRule, updateOvertimeRule,
  listSchedules, createSchedule, deleteSchedule, listLaborRates, setLaborRate, deleteLaborRate,
  payrollRunInput, createPayrollRun, listPayrollRuns,
} from './timeclock.js';

const obj = (properties: Record<string, unknown>, required: string[] = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
const str = { type: 'string' };
const id = { type: 'string', format: 'uuid' };
const nullableId = { type: ['string', 'null'], format: 'uuid' };
const nullableString = { type: ['string', 'null'] };
const nullableTimestamp = { type: ['string', 'null'], format: 'date-time' };
const timestamp = { type: 'string', format: 'date-time' };
const nullableInteger = { type: ['integer', 'null'] };
const numericString = { type: 'string', description: 'Decimal value returned as a string' };
const nullableNote = { type: ['string', 'null'], maxLength: 4000 };
const priceSchema = { anyOf: [{ type: 'string', pattern: '^\\d{1,10}(\\.\\d{1,2})?$' }, { type: 'number', minimum: 0 }], description: 'Unit price, up to two decimal places' };
const dateString = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$', description: 'Date as YYYY-MM-DD' };
const error = obj({ error: str }, ['error']);
const errors = { 400: error, 401: error, 403: error, 404: error, 409: error, 503: error };
const result = (schema: object, status = 200): Record<number, object> => ({ ...errors, [status]: schema });
const arrayOf = (items: object) => ({ type: 'array', items });
const params = obj({ id }, ['id']);
const parsedId = (request: FastifyRequest) => z.object({ id: uuid }).parse(request.params).id;

const shiftResponse = obj({
  id, organization_id: id, location_id: id, user_id: id, clocked_in_at: timestamp, clocked_out_at: nullableTimestamp,
  clocked_out_by: nullableId, clocked_out_reason: nullableString, note: nullableString, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'user_id', 'clocked_in_at', 'clocked_out_at', 'clocked_out_by', 'clocked_out_reason', 'note', 'created_at'], true);
const shiftListResponse = obj({
  id, organization_id: id, location_id: id, user_id: id, clocked_in_at: timestamp, clocked_out_at: nullableTimestamp,
  clocked_out_by: nullableId, clocked_out_reason: nullableString, note: nullableString, created_at: timestamp,
  user_name: str, break_minutes: { type: 'integer' }, adjustment_minutes: { type: 'integer' },
  shift_minutes: nullableInteger, worked_minutes: nullableInteger,
}, ['id', 'organization_id', 'location_id', 'user_id', 'clocked_in_at', 'clocked_out_at', 'clocked_out_by', 'clocked_out_reason', 'note', 'created_at',
  'user_name', 'break_minutes', 'adjustment_minutes', 'shift_minutes', 'worked_minutes'], true);
const breakResponse = obj({
  id, organization_id: id, location_id: id, shift_entry_id: id, started_at: timestamp, ended_at: nullableTimestamp, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'shift_entry_id', 'started_at', 'ended_at', 'created_at'], true);
const adjustmentResponse = obj({
  id, organization_id: id, location_id: id, shift_entry_id: id, minutes: { type: 'integer' }, reason: str, created_by: nullableId, created_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'shift_entry_id', 'minutes', 'reason', 'created_by', 'created_at'], true);
const timerResponse = obj({
  id, organization_id: id, location_id: id, work_order_id: id, user_id: id, started_at: timestamp, stopped_at: nullableTimestamp,
  elapsed_minutes: nullableInteger, rounded_minutes: nullableInteger, work_order_line_id: nullableId, note: nullableString, created_at: timestamp,
  work_order_number: str, user_name: str,
}, ['id', 'organization_id', 'location_id', 'work_order_id', 'user_id', 'started_at', 'stopped_at', 'elapsed_minutes', 'rounded_minutes',
  'work_order_line_id', 'note', 'created_at'], true);
const currentShiftResponse = obj({
  shift: { anyOf: [shiftResponse, { type: 'null' }] }, open_break: { anyOf: [breakResponse, { type: 'null' }] },
}, ['shift', 'open_break']);
const currentTimerResponse = obj({ timer: { anyOf: [timerResponse, { type: 'null' }] } }, ['timer']);
const efficiencyResponse = obj({
  user_id: id, user_name: str, timer_minutes: { type: 'integer' }, timer_hours: numericString,
  timer_count: { type: 'integer' }, labor_line_count: { type: 'integer' },
}, ['user_id', 'user_name', 'timer_minutes', 'timer_hours', 'timer_count', 'labor_line_count'], true);

const overtimeRuleResponse = obj({
  location_id: id, weekly_threshold_minutes: { type: 'integer' }, overtime_multiplier: numericString, updated_by: nullableId, updated_at: nullableTimestamp,
}, ['location_id', 'weekly_threshold_minutes', 'overtime_multiplier', 'updated_by', 'updated_at'], true);
const overtimeRuleQuerySchema = obj({ location_id: id }, ['location_id']);
const overtimeRuleBody = obj({
  location_id: id, weekly_threshold_minutes: { type: 'integer', minimum: 0, maximum: 10080 }, overtime_multiplier: priceSchema,
}, ['location_id', 'weekly_threshold_minutes']);
const timePattern = '^([01]\\d|2[0-3]):[0-5]\\d$';
const scheduleResponse = obj({
  id, organization_id: id, location_id: id, user_id: id, user_name: str, day_of_week: { type: 'integer', minimum: 1, maximum: 7 },
  start_time: { type: 'string', pattern: timePattern }, end_time: { type: 'string', pattern: timePattern }, note: nullableString,
  created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'user_id', 'user_name', 'day_of_week', 'start_time', 'end_time', 'note', 'created_at', 'updated_at'], true);
const scheduleQuerySchema = obj({ location_id: id }, ['location_id']);
const scheduleBody = obj({
  location_id: id, user_id: id, day_of_week: { type: 'integer', minimum: 1, maximum: 7 },
  start_time: { type: 'string', pattern: timePattern }, end_time: { type: 'string', pattern: timePattern }, note: nullableNote,
}, ['location_id', 'user_id', 'day_of_week', 'start_time', 'end_time']);
const okResponse = obj({ ok: { type: 'boolean' } }, ['ok']);
const laborRateResponse = obj({
  id, organization_id: id, location_id: id, user_id: nullableId, user_name: nullableString, hourly_rate: numericString,
  updated_by: nullableId, created_at: timestamp, updated_at: timestamp,
}, ['id', 'organization_id', 'location_id', 'user_id', 'user_name', 'hourly_rate', 'updated_by', 'created_at', 'updated_at'], true);
const laborRateQuerySchema = obj({ location_id: id }, ['location_id']);
const laborRateBody = obj({
  location_id: id, user_id: { type: ['string', 'null'], format: 'uuid' }, hourly_rate: priceSchema,
}, ['location_id', 'hourly_rate']);
const shiftListQuerySchema = obj({ location_id: id, from: dateString, to: dateString, user_id: id }, ['location_id']);
const payrollRunLineResponse = obj({
  id, payroll_run_id: id, user_id: id, user_name: str, shift_count: { type: 'integer' }, regular_minutes: { type: 'integer' },
  overtime_minutes: { type: 'integer' }, pay_hours: numericString,
}, ['id', 'payroll_run_id', 'user_id', 'user_name', 'shift_count', 'regular_minutes', 'overtime_minutes', 'pay_hours'], true);
const payrollRunProperties: Record<string, unknown> = {
  id, organization_id: id, location_id: id, from_date: dateString, to_date: dateString,
  weekly_threshold_minutes: { type: 'integer' }, overtime_multiplier: numericString,
  shift_count: { type: 'integer' }, employee_count: { type: 'integer' },
  regular_minutes: { type: 'integer' }, overtime_minutes: { type: 'integer' }, pay_hours: numericString,
  note: nullableString, processed_by: nullableId, processed_by_name: nullableString, processed_at: timestamp,
};
const payrollRunRequired = ['id', 'organization_id', 'location_id', 'from_date', 'to_date', 'weekly_threshold_minutes', 'overtime_multiplier',
  'shift_count', 'employee_count', 'regular_minutes', 'overtime_minutes', 'pay_hours', 'note', 'processed_by', 'processed_by_name', 'processed_at'];
const payrollRunResponse = obj({ ...payrollRunProperties, lines: arrayOf(payrollRunLineResponse) }, [...payrollRunRequired, 'lines'], true);
const payrollRunBody = obj({
  location_id: id, from: dateString, to: dateString, note: nullableNote,
}, ['location_id', 'from', 'to']);
const reportQuerySchema = obj({ location_id: id, from: dateString, to: dateString }, ['location_id']);
const timerListQuerySchema = obj({ work_order_id: id }, ['work_order_id']);
const clockInBody = obj({ location_id: id, note: nullableNote }, []);
const clockOutBody = obj({ user_id: id, reason: nullableNote }, []);
const adjustmentBody = obj({
  minutes: { type: 'integer', minimum: -1440, maximum: 1440 },
  reason: { type: 'string', minLength: 1, maxLength: 400 },
}, ['minutes', 'reason']);
const timerStartBody = obj({ work_order_id: id, note: nullableNote }, ['work_order_id']);
const timerStopBody = obj({ unit_price: priceSchema }, []);

export async function registerTimeclockRoutes(app: FastifyInstance, db: Kysely<unknown>): Promise<void> {
  const actorOf = (request: FastifyRequest) => {
    const p = principal(request);
    if (!p) throw new PlatformError('Sign in required', 401);
    return p;
  };

  app.post('/api/v1/timeclock/shifts/clock-in', { schema: { summary: 'Clock in at the active location', body: clockInBody, response: result(shiftResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await clockIn(db, actorOf(request), clockInInput.parse(request.body ?? {})));
  });
  app.post('/api/v1/timeclock/shifts/clock-out', { schema: { summary: 'Clock out your open shift; a manager may clock out another user with a reason', body: clockOutBody, response: result(shiftResponse) } }, async request =>
    clockOut(db, actorOf(request), clockOutInput.parse(request.body ?? {})));
  app.post('/api/v1/timeclock/shifts/:id/breaks/start', { schema: { summary: 'Start a break on your open shift', params, response: result(breakResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await startBreak(db, actorOf(request), parsedId(request)));
  });
  app.post('/api/v1/timeclock/shifts/:id/breaks/end', { schema: { summary: 'End the open break on your shift', params, response: result(breakResponse) } }, async request =>
    endBreak(db, actorOf(request), parsedId(request)));
  app.get('/api/v1/timeclock/shifts/current', { schema: { summary: 'Get your open shift and open break', response: result(currentShiftResponse) } }, async request =>
    currentShift(db, actorOf(request)));
  app.get('/api/v1/timeclock/shifts', { schema: { summary: 'List shifts for a location and date range; non-managers see only their own', querystring: shiftListQuerySchema, response: result(arrayOf(shiftListResponse)) } }, async request =>
    listShifts(db, actorOf(request), shiftListQuery.parse(request.query)));
  app.post('/api/v1/timeclock/shifts/:id/adjustments', { schema: { summary: 'Add an immutable minute adjustment to a closed shift', params, body: adjustmentBody, response: result(adjustmentResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await addShiftAdjustment(db, actorOf(request), parsedId(request), shiftAdjustmentInput.parse(request.body)));
  });
  app.get('/api/v1/timeclock/schedules', { schema: { summary: 'List weekly shift schedules for a location; ISO weekday 1 Monday to 7 Sunday', querystring: scheduleQuerySchema, response: result(arrayOf(scheduleResponse)) } }, async request =>
    listSchedules(db, actorOf(request), z.object({ location_id: uuid }).strict().parse(request.query).location_id));
  app.post('/api/v1/timeclock/schedules', { schema: { summary: 'Add a weekly shift schedule for an assigned user; overlaps are rejected', body: scheduleBody, response: result(scheduleResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await createSchedule(db, actorOf(request), scheduleInput.parse(request.body)));
  });
  app.delete('/api/v1/timeclock/schedules/:id', { schema: { summary: 'Delete a weekly shift schedule without changing shifts', params, response: result(okResponse) } }, async request =>
    deleteSchedule(db, actorOf(request), parsedId(request)));
  app.get('/api/v1/timeclock/labor-rates', { schema: { summary: 'List billable labor rates for a location; the default rate has a null user_id', querystring: laborRateQuerySchema, response: result(arrayOf(laborRateResponse)) } }, async request =>
    listLaborRates(db, actorOf(request), z.object({ location_id: uuid }).strict().parse(request.query).location_id));
  app.put('/api/v1/timeclock/labor-rates', { schema: { summary: 'Set a location default or per-user hourly billable rate; an existing rate is updated', body: laborRateBody, response: result(laborRateResponse) } }, async request =>
    setLaborRate(db, actorOf(request), laborRateInput.parse(request.body)));
  app.delete('/api/v1/timeclock/labor-rates/:id', { schema: { summary: 'Delete a billable labor rate', params, response: result(okResponse) } }, async request =>
    deleteLaborRate(db, actorOf(request), parsedId(request)));
  app.get('/api/v1/timeclock/overtime-rule', {
    schema: { summary: 'Get the weekly overtime threshold (default 2400 minutes) and pay multiplier (default 1.50) for a location', querystring: overtimeRuleQuerySchema, response: result(overtimeRuleResponse) },
  }, async request => getOvertimeRule(db, actorOf(request), overtimeRuleQuery.parse(request.query).location_id));
  app.put('/api/v1/timeclock/overtime-rule', {
    schema: { summary: 'Set the weekly overtime threshold (0 to 10080 minutes) and optional pay multiplier (1 to 10) for a location', body: overtimeRuleBody, response: result(overtimeRuleResponse) },
  }, async request => updateOvertimeRule(db, actorOf(request), overtimeRuleInput.parse(request.body)));
  app.get('/api/v1/timeclock/payroll.csv', {
    schema: { summary: 'Download a payroll CSV of closed shifts for a date range with regular and overtime minutes', querystring: reportQuerySchema, response: { ...errors, 200: { type: 'string', description: 'Payroll CSV export with columns user, clocked_in, clocked_out, week_start, break_minutes, worked_minutes, adjustment_minutes, total_minutes, regular_minutes, overtime_minutes, overtime_multiplier, pay_hours' } } },
  }, async (request, reply) => {
    const csv = await payrollCsv(db, actorOf(request), reportQuery.parse(request.query));
    return reply.type('text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="payroll.csv"').send(csv);
  });
  app.get('/api/v1/timeclock/payroll-runs', {
    schema: { summary: 'List processed payroll runs for a location with per-user snapshot lines', querystring: laborRateQuerySchema, response: result(arrayOf(payrollRunResponse)) },
  }, async request => listPayrollRuns(db, actorOf(request), z.object({ location_id: uuid }).strict().parse(request.query).location_id));
  app.post('/api/v1/timeclock/payroll-runs', {
    schema: { summary: 'Process payroll for a closed date range; rejects open shifts and overlapping runs', body: payrollRunBody, response: result(payrollRunResponse, 201) },
  }, async (request, reply) => {
    return reply.code(201).send(await createPayrollRun(db, actorOf(request), payrollRunInput.parse(request.body)));
  });
  app.get('/api/v1/timeclock/efficiency', { schema: { summary: 'Tech efficiency summary from stopped job timers', querystring: reportQuerySchema, response: result(arrayOf(efficiencyResponse)) } }, async request =>
    efficiencySummary(db, actorOf(request), reportQuery.parse(request.query)));

  app.post('/api/v1/timeclock/timers/start', { schema: { summary: 'Start a job timer on a work order at your active location', body: timerStartBody, response: result(timerResponse, 201) } }, async (request, reply) => {
    return reply.code(201).send(await startTimer(db, actorOf(request), timerStartInput.parse(request.body)));
  });
  app.post('/api/v1/timeclock/timers/:id/stop', { schema: { summary: 'Stop your timer and add a rounded labor line to the work order', params, body: timerStopBody, response: result(timerResponse) } }, async request =>
    stopTimer(db, actorOf(request), parsedId(request), timerStopInput.parse(request.body ?? {})));
  app.get('/api/v1/timeclock/timers/current', { schema: { summary: 'Get your running job timer', response: result(currentTimerResponse) } }, async request =>
    currentTimer(db, actorOf(request)));
  app.get('/api/v1/timeclock/timers', { schema: { summary: 'List job timers for a work order', querystring: timerListQuerySchema, response: result(arrayOf(timerResponse)) } }, async request => {
    const q = z.object({ work_order_id: uuid }).strict().parse(request.query);
    return listTimers(db, actorOf(request), q.work_order_id);
  });
}
