import { useEffect, useState } from 'react';
import { formatElapsed } from './elapsed.js';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type Shift = {
  id: string; location_id: string; user_id: string; user_name?: string; location_name?: string; note: string | null;
  clocked_in_at: string; clocked_out_at: string | null; clocked_out_reason: string | null;
  break_minutes?: number; adjustment_minutes?: number; shift_minutes?: number | null; worked_minutes?: number | null;
};
type OpenBreak = { id: string; shift_entry_id: string; started_at: string; ended_at: string | null };
type CurrentShift = { shift: Shift | null; open_break: OpenBreak | null };
type Timer = { id: string; work_order_id: string; work_order_number?: string; started_at: string; note: string | null };
type WorkOrder = { id: string; number: string; stage: string; customer_name: string };
type Efficiency = { user_id: string; user_name: string; timer_minutes: number; timer_hours: string; timer_count: number; labor_line_count: number };
type OvertimeRule = { location_id: string; weekly_threshold_minutes: number; overtime_multiplier: string; updated_by: string | null; updated_at: string | null };
type Schedule = { id: string; user_id: string; user_name: string; day_of_week: number; start_time: string; end_time: string; note: string | null };
type LaborRate = { id: string; user_id: string | null; user_name: string | null; hourly_rate: string };
type PayrollRunLine = { id: string; user_id: string; user_name: string; shift_count: number; regular_minutes: number; overtime_minutes: number; pay_hours: string };
type PayrollRun = {
  id: string; from_date: string; to_date: string; weekly_threshold_minutes: number; overtime_multiplier: string;
  shift_count: number; employee_count: number; regular_minutes: number; overtime_minutes: number; pay_hours: string;
  note: string | null; processed_by_name: string | null; processed_at: string; lines: PayrollRunLine[];
};
type User = { id: string; display_name: string; is_active?: boolean };
const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const msg = (error: unknown) => error instanceof Error ? error.message : 'Request failed.';
const time = (value: string | null | undefined) => (value ? new Date(value).toLocaleString() : '-');
const today = () => new Date().toISOString().slice(0, 10);

export function Timeclock({ locationId, canWrite, canManage, request, onBusyChange }: {
  locationId: string | null; canWrite: boolean; canManage: boolean; request: Request; onBusyChange: (busy: boolean) => void;
}) {
  const [current, setCurrent] = useState<CurrentShift>({ shift: null, open_break: null });
  const [currentTimer, setCurrentTimer] = useState<Timer | null>(null);
  const [shifts, setShifts] = useState<Shift[]>([]);
  const [workOrders, setWorkOrders] = useState<WorkOrder[]>([]);
  const [efficiency, setEfficiency] = useState<Efficiency[]>([]);
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState(today);
  const [shiftNote, setShiftNote] = useState('');
  const [timerWorkOrderId, setTimerWorkOrderId] = useState('');
  const [timerNote, setTimerNote] = useState('');
  const [timerPrice, setTimerPrice] = useState('');
  const [closeUserId, setCloseUserId] = useState('');
  const [closeReason, setCloseReason] = useState('');
  const [adjustShiftId, setAdjustShiftId] = useState('');
  const [adjustMinutes, setAdjustMinutes] = useState('');
  const [adjustReason, setAdjustReason] = useState('');
  const [overtimeHours, setOvertimeHours] = useState('40');
  const [overtimeMultiplier, setOvertimeMultiplier] = useState('1.5');
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [users, setUsers] = useState<User[]>([]);
  const [scheduleUserId, setScheduleUserId] = useState('');
  const [scheduleDay, setScheduleDay] = useState('1');
  const [scheduleStart, setScheduleStart] = useState('08:00');
  const [scheduleEnd, setScheduleEnd] = useState('17:00');
  const [scheduleNote, setScheduleNote] = useState('');
  const [rates, setRates] = useState<LaborRate[]>([]);
  const [rateUserId, setRateUserId] = useState('');
  const [rateAmount, setRateAmount] = useState('');
  const [payrollRuns, setPayrollRuns] = useState<PayrollRun[]>([]);
  const [payrollNote, setPayrollNote] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const location = locationId ? `location_id=${encodeURIComponent(locationId)}` : '';
  const range = `${location}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;

  async function reload(signal?: AbortSignal) {
    if (!locationId) return;
    const [shiftResult, timerResult, shiftList, scheduleRows] = await Promise.all([
      request<CurrentShift>('/api/v1/timeclock/shifts/current', { signal }),
      request<{ timer: Timer | null }>('/api/v1/timeclock/timers/current', { signal }),
      request<Shift[]>(`/api/v1/timeclock/shifts?${range}`, { signal }),
      request<Schedule[]>(`/api/v1/timeclock/schedules?${location}`, { signal }),
    ]);
    setCurrent(shiftResult);
    setCurrentTimer(timerResult.timer);
    setShifts(shiftList);
    setSchedules(scheduleRows);
    // Work order access is optional here, so the timer form falls back to a typed work order id.
    try {
      const orders = await request<WorkOrder[]>(`/api/v1/work-orders?${location}`, { signal });
      setWorkOrders(orders);
    } catch {
      if (!signal?.aborted) setWorkOrders([]);
    }
    if (canManage) {
      const [summary, userRows, rateRows, runRows] = await Promise.all([
        request<Efficiency[]>(`/api/v1/timeclock/efficiency?${range}`, { signal }),
        request<User[]>('/api/v1/users', { signal }),
        request<LaborRate[]>(`/api/v1/timeclock/labor-rates?${location}`, { signal }),
        request<PayrollRun[]>(`/api/v1/timeclock/payroll-runs?${location}`, { signal }),
      ]);
      setEfficiency(summary);
      setUsers(userRows);
      setRates(rateRows);
      setPayrollRuns(runRows);
    } else {
      setEfficiency([]);
      setUsers([]);
      setRates([]);
      setPayrollRuns([]);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    reload(controller.signal).catch(err => { if (!controller.signal.aborted) setError(msg(err)); });
    return () => controller.abort();
  }, [locationId, from, to, canManage]);

  useEffect(() => {
    if (!locationId || !canManage) return;
    const controller = new AbortController();
    request<OvertimeRule>(`/api/v1/timeclock/overtime-rule?location_id=${encodeURIComponent(locationId)}`, { signal: controller.signal })
      .then(rule => { if (!controller.signal.aborted) { setOvertimeHours(String(rule.weekly_threshold_minutes / 60)); setOvertimeMultiplier(rule.overtime_multiplier); } })
      .catch(err => { if (!controller.signal.aborted) setError(msg(err)); });
    return () => controller.abort();
  }, [locationId, canManage]);

  // Live timer sync: tick the elapsed display each second and refresh the running timer from the server every 20 seconds.
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);
  useEffect(() => {
    if (!locationId) return;
    let cancelled = false;
    const poll = setInterval(() => {
      request<{ timer: Timer | null }>('/api/v1/timeclock/timers/current')
        .then(result => { if (!cancelled) setCurrentTimer(result.timer); })
        .catch(() => undefined);
    }, 20000);
    return () => { cancelled = true; clearInterval(poll); };
  }, [locationId, request]);

  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);

  async function run(action: () => Promise<void>, done: string) {
    setBusy(true); setError(null); setMessage(null);
    try {
      await action();
      await reload();
      setMessage(done);
    } catch (err) { setError(msg(err)); } finally { setBusy(false); }
  }

  async function downloadCsv() {
    if (!locationId) return;
    setError(null); setMessage(null);
    try {
      const response = await fetch(`/api/v1/timeclock/payroll.csv?${range}`, { credentials: 'include' });
      if (!response.ok) {
        let detail = `Download failed (${response.status}).`;
        try {
          const data = await response.json() as { error?: string };
          if (data.error) detail = data.error;
        } catch { /* Keep the status message if the server did not return JSON. */ }
        throw new Error(detail);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `payroll-${from}-to-${to}.csv`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err) { setError(msg(err)); }
  }

  const openShifts = shifts.filter(shift => !shift.clocked_out_at);

  return <main className="page">
    <h1>Time clock</h1>
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}

    <section>
      <h2>My shift</h2>
      {!current.shift && <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
        await request('/api/v1/timeclock/shifts/clock-in', json('POST', { location_id: locationId, note: shiftNote }));
        setShiftNote('');
      }, 'Clocked in.'); }}>
        <label>Note<input value={shiftNote} onChange={(e) => setShiftNote(e.target.value)} /></label>
        <button type="submit" disabled={busy || !canWrite || !locationId}>Clock in</button>
      </form>}
      {current.shift && <>
        <p>Clocked in at {time(current.shift.clocked_in_at)}{current.shift.location_name ? ` at ${current.shift.location_name}` : ''}.
          {current.open_break ? ` On break since ${time(current.open_break.started_at)}.` : ''}</p>
        <p>
          {!current.open_break && <button type="button" className="secondary" disabled={busy || !canWrite} onClick={() => void run(async () => {
            await request(`/api/v1/timeclock/shifts/${encodeURIComponent(current.shift?.id ?? '')}/breaks/start`, json('POST'));
          }, 'Break started.')}>Start break</button>}
          {current.open_break && <button type="button" className="secondary" disabled={busy || !canWrite} onClick={() => void run(async () => {
            await request(`/api/v1/timeclock/shifts/${encodeURIComponent(current.shift?.id ?? '')}/breaks/end`, json('POST'));
          }, 'Break ended.')}>End break</button>}
          <button type="button" disabled={busy || !canWrite} onClick={() => void run(async () => {
            await request('/api/v1/timeclock/shifts/clock-out', json('POST', {}));
          }, 'Clocked out.')}>Clock out</button>
        </p>
      </>}
    </section>

    <section>
      <h2>Job timer</h2>
      {currentTimer && <>
        <p>Timer on {currentTimer.work_order_number ?? currentTimer.work_order_id} since {time(currentTimer.started_at)}. Elapsed {formatElapsed(currentTimer.started_at, now)}.</p>
        <label>Unit price (optional; empty uses your labor rate)<input inputMode="decimal" value={timerPrice} onChange={(e) => setTimerPrice(e.target.value)} /></label>
        <button type="button" disabled={busy || !canWrite} onClick={() => void run(async () => {
          await request(`/api/v1/timeclock/timers/${encodeURIComponent(currentTimer.id)}/stop`, json('POST', timerPrice.trim() ? { unit_price: timerPrice } : {}));
          setTimerPrice('');
        }, 'Timer stopped. Labor line added to the work order.')}>Stop timer</button>
      </>}
      {!currentTimer && <form onSubmit={(event) => { event.preventDefault(); if (!timerWorkOrderId.trim()) return; void run(async () => {
        await request('/api/v1/timeclock/timers/start', json('POST', { work_order_id: timerWorkOrderId.trim(), ...(timerNote.trim() ? { note: timerNote } : {}) }));
        setTimerNote('');
      }, 'Timer started.'); }}>
        {workOrders.length > 0
          ? <label>Work order<select value={timerWorkOrderId} onChange={(e) => setTimerWorkOrderId(e.target.value)} required>
            <option value="" disabled>Choose a work order</option>
            {workOrders.map(order => <option key={order.id} value={order.id}>{order.number} - {order.customer_name} ({order.stage})</option>)}
          </select></label>
          : <label>Work order id<input value={timerWorkOrderId} onChange={(e) => setTimerWorkOrderId(e.target.value)} required /></label>}
        <label>Note<input value={timerNote} onChange={(e) => setTimerNote(e.target.value)} /></label>
        <button type="submit" disabled={busy || !canWrite || !timerWorkOrderId.trim()}>Start timer</button>
      </form>}
    </section>

    <section>
      <h2>Shifts</h2>
      <label>From<input type="date" value={from} onChange={(e) => setFrom(e.target.value || today())} required /></label>
      <label>To<input type="date" value={to} onChange={(e) => setTo(e.target.value || today())} required /></label>
      <table><thead><tr><th>User</th><th>Clock in</th><th>Clock out</th><th>Break (min)</th><th>Worked (min)</th><th>Adjustment (min)</th></tr></thead><tbody>
        {shifts.map(shift => <tr key={shift.id}>
          <td>{shift.user_name}</td>
          <td>{time(shift.clocked_in_at)}</td>
          <td>{time(shift.clocked_out_at)}</td>
          <td>{shift.break_minutes ?? '-'}</td>
          <td>{shift.worked_minutes ?? '-'}</td>
          <td>{shift.adjustment_minutes ?? '-'}</td>
        </tr>)}
      </tbody></table>
    </section>

    <section>
      <h2>Weekly schedules</h2>
      <p>Schedules are a weekly plan only. They do not create shifts or change payroll until a user clocks in.</p>
      {canManage && <form onSubmit={(event) => { event.preventDefault(); if (!scheduleUserId) return; void run(async () => {
        await request('/api/v1/timeclock/schedules', json('POST', {
          location_id: locationId, user_id: scheduleUserId, day_of_week: Number(scheduleDay),
          start_time: scheduleStart, end_time: scheduleEnd, ...(scheduleNote.trim() ? { note: scheduleNote } : {}),
        }));
        setScheduleNote('');
      }, 'Schedule added.'); }}>
        <label>User<select value={scheduleUserId} onChange={(e) => setScheduleUserId(e.target.value)} required>
          <option value="" disabled>Choose a user</option>
          {users.map(user => <option key={user.id} value={user.id}>{user.display_name}</option>)}
        </select></label>
        <label>Day<select value={scheduleDay} onChange={(e) => setScheduleDay(e.target.value)} required>
          {weekdays.map((day, index) => <option key={day} value={String(index + 1)}>{day}</option>)}
        </select></label>
        <label>Start<input type="time" value={scheduleStart} onChange={(e) => setScheduleStart(e.target.value)} required /></label>
        <label>End<input type="time" value={scheduleEnd} onChange={(e) => setScheduleEnd(e.target.value)} required /></label>
        <label>Note<input value={scheduleNote} onChange={(e) => setScheduleNote(e.target.value)} /></label>
        <button type="submit" disabled={busy || !locationId || !scheduleUserId || !scheduleStart || !scheduleEnd}>Add schedule</button>
      </form>}
      {!schedules.length && <p>No weekly schedules for this location.</p>}
      {!!schedules.length && <table><thead><tr><th>Day</th><th>User</th><th>Start</th><th>End</th><th>Note</th>{canManage && <th>Actions</th>}</tr></thead><tbody>
        {schedules.map(schedule => <tr key={schedule.id}>
          <td>{weekdays[schedule.day_of_week - 1] ?? schedule.day_of_week}</td>
          <td>{schedule.user_name}</td>
          <td>{schedule.start_time}</td>
          <td>{schedule.end_time}</td>
          <td>{schedule.note ?? '-'}</td>
          {canManage && <td><button type="button" className="secondary" disabled={busy} aria-label={`Remove schedule: ${schedule.user_name} ${weekdays[schedule.day_of_week - 1] ?? ''} ${schedule.start_time}`} onClick={() => void run(async () => {
            await request(`/api/v1/timeclock/schedules/${encodeURIComponent(schedule.id)}`, json('DELETE'));
          }, 'Schedule removed.')}>Remove</button></td>}
        </tr>)}
      </tbody></table>}
    </section>

    {canManage && <section>
      <h2>Payroll and adjustments</h2>
      <p><button type="button" disabled={busy || !locationId} onClick={() => void downloadCsv()}>Download payroll CSV</button></p>
      <p>The payroll CSV splits each user's minutes by Monday-to-Sunday week in the location timezone. Minutes above the weekly overtime threshold are overtime. Pay hours count regular minutes once and overtime minutes times the multiplier.</p>

      <h3>Process payroll</h3>
      <p>Process payroll records a snapshot of each user's regular minutes, overtime minutes, and pay hours for the selected From and To dates. Close open shifts first. A date range that overlaps a processed run is rejected, so each shift is paid once. Later shift changes do not change a processed run.</p>
      <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
        await request('/api/v1/timeclock/payroll-runs', json('POST', {
          location_id: locationId, from, to, ...(payrollNote.trim() ? { note: payrollNote } : {}),
        }));
        setPayrollNote('');
      }, 'Payroll processed.'); }}>
        <label>Note<input value={payrollNote} onChange={(e) => setPayrollNote(e.target.value)} /></label>
        <button type="submit" disabled={busy || !locationId || !from || !to}>Process payroll {from} to {to}</button>
      </form>
      {!payrollRuns.length && <p>No processed payroll runs for this location.</p>}
      {!!payrollRuns.length && <table><thead><tr><th>From</th><th>To</th><th>Employees</th><th>Shifts</th><th>Regular (min)</th><th>Overtime (min)</th><th>Pay hours</th><th>Note</th><th>Processed</th></tr></thead><tbody>
        {payrollRuns.map(run => <tr key={run.id}>
          <td>{run.from_date}</td>
          <td>{run.to_date}</td>
          <td>{run.employee_count}</td>
          <td>{run.shift_count}</td>
          <td>{run.regular_minutes}</td>
          <td>{run.overtime_minutes}</td>
          <td>{run.pay_hours}</td>
          <td>{run.note ?? '-'}</td>
          <td>{time(run.processed_at)}{run.processed_by_name ? ` by ${run.processed_by_name}` : ''}</td>
        </tr>)}
      </tbody></table>}
      {payrollRuns.map(run => <details key={run.id}>
        <summary>Payroll lines: {run.from_date} to {run.to_date}</summary>
        <table><thead><tr><th>User</th><th>Shifts</th><th>Regular (min)</th><th>Overtime (min)</th><th>Pay hours</th></tr></thead><tbody>
          {run.lines.map(line => <tr key={line.id}>
            <td>{line.user_name}</td>
            <td>{line.shift_count}</td>
            <td>{line.regular_minutes}</td>
            <td>{line.overtime_minutes}</td>
            <td>{line.pay_hours}</td>
          </tr>)}
        </tbody></table>
      </details>)}

      <h3>Labor rates</h3>
      <p>Timer stop uses your hourly rate, or the location default rate, for the labor line price when no unit price is typed. Hourly rate x timer hours = labor line total.</p>
      <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
        await request('/api/v1/timeclock/labor-rates', json('PUT', {
          location_id: locationId, user_id: rateUserId || null, hourly_rate: rateAmount,
        }));
        setRateAmount('');
      }, 'Labor rate saved.'); }}>
        <label>User<select value={rateUserId} onChange={(e) => setRateUserId(e.target.value)}>
          <option value="">Location default</option>
          {users.map(user => <option key={user.id} value={user.id}>{user.display_name}</option>)}
        </select></label>
        <label>Hourly rate<input inputMode="decimal" value={rateAmount} onChange={(e) => setRateAmount(e.target.value)} required /></label>
        <button type="submit" disabled={busy || !locationId || !rateAmount.trim()}>Save rate</button>
      </form>
      {!rates.length && <p>No labor rates set for this location.</p>}
      {!!rates.length && <table><thead><tr><th>User</th><th>Hourly rate</th><th>Actions</th></tr></thead><tbody>
        {rates.map(rate => <tr key={rate.id}>
          <td>{rate.user_name ?? 'Location default'}</td>
          <td>{rate.hourly_rate}</td>
          <td><button type="button" className="secondary" disabled={busy} aria-label={`Remove labor rate: ${rate.user_name ?? 'Location default'}`} onClick={() => void run(async () => {
            await request(`/api/v1/timeclock/labor-rates/${encodeURIComponent(rate.id)}`, json('DELETE'));
          }, 'Labor rate removed.')}>Remove</button></td>
        </tr>)}
      </tbody></table>}

      <h3>Weekly overtime</h3>
      <form onSubmit={(event) => { event.preventDefault(); const minutes = Math.round(Number(overtimeHours) * 60); if (!Number.isFinite(minutes)) return; void run(async () => {
        await request('/api/v1/timeclock/overtime-rule', json('PUT', { location_id: locationId, weekly_threshold_minutes: minutes, overtime_multiplier: overtimeMultiplier }));
      }, 'Overtime rule saved.'); }}>
        <label>Overtime after (hours per week)<input inputMode="decimal" value={overtimeHours} onChange={(e) => setOvertimeHours(e.target.value)} required /></label>
        <label>Overtime multiplier<input inputMode="decimal" value={overtimeMultiplier} onChange={(e) => setOvertimeMultiplier(e.target.value)} required /></label>
        <button type="submit" disabled={busy || !locationId || !overtimeHours.trim() || !overtimeMultiplier.trim()}>Save overtime rule</button>
      </form>

      <h3>Clock out another user</h3>
      <form onSubmit={(event) => { event.preventDefault(); if (!closeUserId) return; void run(async () => {
        await request('/api/v1/timeclock/shifts/clock-out', json('POST', { user_id: closeUserId, reason: closeReason }));
        setCloseUserId(''); setCloseReason('');
      }, 'Shift closed.'); }}>
        <label>Open shift<select value={closeUserId} onChange={(e) => setCloseUserId(e.target.value)} required>
          <option value="" disabled>Choose an open shift</option>
          {openShifts.map(shift => <option key={shift.id} value={shift.user_id}>{shift.user_name} - since {time(shift.clocked_in_at)}</option>)}
        </select></label>
        <label>Reason<input value={closeReason} onChange={(e) => setCloseReason(e.target.value)} required /></label>
        <button type="submit" disabled={busy || !closeUserId || !closeReason.trim()}>Clock out user</button>
      </form>

      <h3>Adjust a closed shift</h3>
      <form onSubmit={(event) => { event.preventDefault(); if (!adjustShiftId) return; void run(async () => {
        await request(`/api/v1/timeclock/shifts/${encodeURIComponent(adjustShiftId)}/adjustments`, json('POST', { minutes: Number(adjustMinutes), reason: adjustReason }));
        setAdjustShiftId(''); setAdjustMinutes(''); setAdjustReason('');
      }, 'Adjustment added.'); }}>
        <label>Closed shift<select value={adjustShiftId} onChange={(e) => setAdjustShiftId(e.target.value)} required>
          <option value="" disabled>Choose a closed shift</option>
          {shifts.filter(shift => shift.clocked_out_at).map(shift => <option key={shift.id} value={shift.id}>{shift.user_name} - {time(shift.clocked_in_at)}</option>)}
        </select></label>
        <label>Minutes<input inputMode="numeric" value={adjustMinutes} onChange={(e) => setAdjustMinutes(e.target.value)} required /></label>
        <label>Reason<input value={adjustReason} onChange={(e) => setAdjustReason(e.target.value)} required /></label>
        <button type="submit" disabled={busy || !adjustShiftId || !adjustMinutes.trim() || !adjustReason.trim()}>Add adjustment</button>
      </form>

      <h3>Tech efficiency</h3>
      <table><thead><tr><th>User</th><th>Timer hours</th><th>Timer minutes</th><th>Timers</th><th>Labor lines</th></tr></thead><tbody>
        {efficiency.map(row => <tr key={row.user_id}>
          <td>{row.user_name}</td>
          <td>{row.timer_hours}</td>
          <td>{row.timer_minutes}</td>
          <td>{row.timer_count}</td>
          <td>{row.labor_line_count}</td>
        </tr>)}
      </tbody></table>
    </section>}
  </main>;
}
