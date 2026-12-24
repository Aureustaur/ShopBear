import { useEffect, useRef, useState, type FormEvent } from 'react';
import { formatElapsed } from './elapsed.js';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type StageConfig = { code: string; label: string };
type WorkOrderSummary = {
  id: string; number: string; stage: string; customer_id: string; customer_name: string;
  equipment_type: string | null; equipment_make: string | null; equipment_model: string | null; equipment_serial_number: string | null;
  updated_at: string;
};
type StageEvent = { id: string; from_stage: string | null; to_stage: string; actor_name: string | null; created_at: string };
type Note = { id: string; body: string; author_name: string | null; created_at: string };
type OrderLine = { id: string; description: string; quantity: string | number; unit_price: string | number; reservation_id: string | null; reservation_status: string | null };
type QuoteRef = { id: string; status: string; notes: string | null };
type WorkOrder = WorkOrderSummary & { available_stages: string[]; stage_events: StageEvent[]; notes: Note[]; lines: OrderLine[]; quote: QuoteRef | null };
type QuoteLine = { description: string; quantity: string; unit_price: string; product_id?: string };
type QuoteLineRow = QuoteLine & { id: string };
type Quote = {
  id: string; customer_id: string; customer_name: string; status: string; notes: string | null;
  work_order_number: string | null; lines: QuoteLineRow[];
};
type Task = { id: string; title: string; due_at: string; status: string; overdue: boolean; customer_name: string | null; work_order_number: string | null };
type Customer = { id: string; display_name: string };
type Asset = { id: string; asset_type: string; make: string | null; model: string | null; serial_number: string | null };
type Product = { id: string; name: string; sku: string; product_type: string };
type Bin = { id: string; code: string; name: string | null };
type Unit = { id: string; serial_number: string; status: string; bin_id: string | null };
type Timer = {
  id: string; work_order_id: string; work_order_number?: string; user_name?: string;
  started_at: string; stopped_at: string | null; rounded_minutes: number | null; note: string | null;
};

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const msg = (error: unknown) => error instanceof Error ? error.message : 'Request failed.';
const emptyQuoteLine = { description: '', quantity: '1', unit_price: '0', product_id: '' };

export function WorkOrders({ locationId, canWrite, canStage, canQuote, canTask, canTimerRead, canTimerWrite, request, onDraftChange, onBusyChange }: {
  locationId: string | null; canWrite: boolean; canStage: boolean; canQuote: boolean; canTask: boolean;
  canTimerRead: boolean; canTimerWrite: boolean;
  request: Request; onDraftChange: (draft: boolean) => void; onBusyChange: (busy: boolean) => void;
}) {
  const [tab, setTab] = useState<'orders' | 'quotes' | 'tasks'>('orders');
  const [stages, setStages] = useState<StageConfig[]>([]);
  const [orders, setOrders] = useState<WorkOrderSummary[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [selected, setSelected] = useState<WorkOrder | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [bins, setBins] = useState<Bin[]>([]);
  const [newOrderOpen, setNewOrderOpen] = useState(false);
  const [orderCustomerId, setOrderCustomerId] = useState('');
  const [assets, setAssets] = useState<Asset[]>([]);
  const [equipmentId, setEquipmentId] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [timers, setTimers] = useState<Timer[]>([]);
  const [runningTimer, setRunningTimer] = useState<Timer | null>(null);
  const [timerNote, setTimerNote] = useState('');
  const [timerPrice, setTimerPrice] = useState('');
  const [now, setNow] = useState(() => Date.now());
  const stoppedTimersRef = useRef(0);
  const [lineFormOpen, setLineFormOpen] = useState(false);
  const [lineDraft, setLineDraft] = useState({ product_id: '', description: '', quantity: '1', unit_price: '', bin_id: '' });
  const [lineUnits, setLineUnits] = useState<Unit[]>([]);
  const [lineUnitId, setLineUnitId] = useState('');
  const [quotes, setQuotes] = useState<Quote[]>([]);
  const [selectedQuote, setSelectedQuote] = useState<Quote | null>(null);
  const [quoteDraft, setQuoteDraft] = useState<{ customer_id: string; notes: string; lines: QuoteLine[] } | null>(null);
  const [quoteLineDraft, setQuoteLineDraft] = useState({ ...emptyQuoteLine });
  const [tasks, setTasks] = useState<Task[]>([]);
  const [taskDraft, setTaskDraft] = useState<{ title: string; due: string; work_order_id: string } | null>(null);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const locationQuery = `location_id=${encodeURIComponent(locationId ?? '')}`;
  const hasDraft = newOrderOpen || lineFormOpen || !!quoteDraft || !!taskDraft;

  useEffect(() => { onDraftChange(hasDraft); }, [hasDraft, onDraftChange]);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  useEffect(() => () => { onDraftChange(false); onBusyChange(false); }, [onDraftChange, onBusyChange]);
  useEffect(() => {
    void request<StageConfig[]>('/api/v1/work-orders/stages').then(setStages).catch((e: unknown) => setError(msg(e)));
  }, [request]);
  useEffect(() => {
    if (!locationId) return;
    const controller = new AbortController();
    setLoading(true);
    void Promise.all([
      request<WorkOrderSummary[]>(`/api/v1/work-orders?${locationQuery}`, { signal: controller.signal }),
      request<Quote[]>(`/api/v1/quotes?${locationQuery}`, { signal: controller.signal }),
      request<Task[]>(`/api/v1/sales-tasks?${locationQuery}`, { signal: controller.signal }),
      request<Customer[]>('/api/v1/customers', { signal: controller.signal }),
      request<Product[]>(`/api/v1/inventory/products?${locationQuery}`, { signal: controller.signal }),
      request<Bin[]>(`/api/v1/inventory/bins?${locationQuery}`, { signal: controller.signal }),
    ]).then(([orderList, quoteList, taskList, customerList, productList, binList]) => {
      if (controller.signal.aborted) return;
      setOrders(orderList); setQuotes(quoteList); setTasks(taskList);
      setCustomers(customerList); setProducts(productList); setBins(binList);
    }).catch((e: unknown) => { if (!controller.signal.aborted) setError(msg(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [locationId, locationQuery, revision, request]);
  useEffect(() => {
    if (!selectedId) { setSelected(null); return; }
    const controller = new AbortController();
    void request<WorkOrder>(`/api/v1/work-orders/${encodeURIComponent(selectedId)}`, { signal: controller.signal })
      .then(order => { if (!controller.signal.aborted) setSelected(order); })
      .catch((e: unknown) => { if (!controller.signal.aborted) { setSelected(null); setError(msg(e)); } });
    return () => controller.abort();
  }, [selectedId, revision, request]);
  useEffect(() => {
    if (!selectedId || !canTimerRead) { setTimers([]); setRunningTimer(null); return; }
    const controller = new AbortController();
    void Promise.all([
      request<Timer[]>(`/api/v1/timeclock/timers?work_order_id=${encodeURIComponent(selectedId)}`, { signal: controller.signal }),
      request<{ timer: Timer | null }>('/api/v1/timeclock/timers/current', { signal: controller.signal }),
    ]).then(([orderTimers, current]) => {
      if (controller.signal.aborted) return;
      setTimers(orderTimers); setRunningTimer(current.timer);
    }).catch((e: unknown) => {
      if (!controller.signal.aborted) { setTimers([]); setRunningTimer(null); setError(msg(e)); }
    });
    return () => controller.abort();
  }, [selectedId, revision, canTimerRead, request]);
  useEffect(() => { stoppedTimersRef.current = timers.filter(timer => timer.stopped_at).length; }, [timers]);
  // Live timer sync: tick the elapsed display each second and poll timer state every 20 seconds.
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);
  useEffect(() => {
    if (!selectedId || !canTimerRead) return;
    let cancelled = false;
    const poll = setInterval(() => {
      Promise.all([
        request<Timer[]>(`/api/v1/timeclock/timers?work_order_id=${encodeURIComponent(selectedId)}`),
        request<{ timer: Timer | null }>('/api/v1/timeclock/timers/current'),
      ]).then(([orderTimers, current]) => {
        if (cancelled) return;
        const stopped = orderTimers.filter(timer => timer.stopped_at).length;
        if (stopped !== stoppedTimersRef.current) {
          stoppedTimersRef.current = stopped;
          setRevision(value => value + 1);
        }
        setTimers(orderTimers);
        setRunningTimer(current.timer);
      }).catch(() => undefined);
    }, 20000);
    return () => { cancelled = true; clearInterval(poll); };
  }, [selectedId, canTimerRead, request]);
  useEffect(() => {
    if (!orderCustomerId) { setAssets([]); setEquipmentId(''); return; }
    const controller = new AbortController();
    void request<Asset[]>(`/api/v1/customers/${encodeURIComponent(orderCustomerId)}/assets`, { signal: controller.signal })
      .then(items => { if (!controller.signal.aborted) { setAssets(items); setEquipmentId(''); } })
      .catch((e: unknown) => { if (!controller.signal.aborted) { setAssets([]); setError(msg(e)); } });
    return () => controller.abort();
  }, [orderCustomerId, request]);

  useEffect(() => {
    const product = products.find(item => item.id === lineDraft.product_id);
    if (!lineFormOpen || !locationId || product?.product_type !== 'part_serialized') { setLineUnits([]); setLineUnitId(''); return; }
    const controller = new AbortController();
    void request<Unit[]>(`/api/v1/inventory/units?${locationQuery}&product_id=${encodeURIComponent(product.id)}`, { signal: controller.signal })
      .then(items => { if (!controller.signal.aborted) setLineUnits(items.filter(unit => unit.status === 'in_stock')); })
      .catch((e: unknown) => { if (!controller.signal.aborted) { setLineUnits([]); setError(msg(e)); } });
    return () => controller.abort();
  }, [lineFormOpen, lineDraft.product_id, locationId, locationQuery, products, request]);

  const labelFor = (code: string) => stages.find(stage => stage.code === code)?.label ?? code;
  const resetLineDraft = () => { setLineDraft({ product_id: '', description: '', quantity: '1', unit_price: '', bin_id: '' }); setLineUnitId(''); setLineUnits([]); };
  const binLabel = (binId: string | null) => { const bin = bins.find(item => item.id === binId); return bin ? `${bin.code}${bin.name ? ` ${bin.name}` : ''}` : 'No bin'; };
  const discard = () => !hasDraft || window.confirm('Discard unsaved changes?');
  async function act(action: () => Promise<void>, success: string) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); setRevision(value => value + 1); setNotice(success); } catch (e) { setError(msg(e)); } finally { setBusy(false); }
  }
  function selectOrder(id: string) {
    if (busy || !discard()) return;
    setSelectedId(id); setNewOrderOpen(false); setLineFormOpen(false); resetLineDraft(); setNoteBody(''); setTimerNote(''); setTimerPrice(''); setError(''); setNotice('');
  }
  function selectQuote(id: string) {
    if (busy || !discard()) return;
    setQuoteDraft(null); setError(''); setNotice('');
    void act(async () => { setSelectedQuote(await request<Quote>(`/api/v1/quotes/${encodeURIComponent(id)}`)); }, '');
  }
  async function createOrder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!locationId || !orderCustomerId) return;
    await act(async () => {
      const order = await request<WorkOrder>('/api/v1/work-orders', json('POST', {
        location_id: locationId, customer_id: orderCustomerId, ...(equipmentId ? { equipment_id: equipmentId } : {}),
      }));
      setNewOrderOpen(false); setOrderCustomerId(''); setEquipmentId(''); setTab('orders');
      setLineFormOpen(false); resetLineDraft(); setNoteBody('');
      setSelectedId(order.id); setSelected(order);
    }, 'Work order created.');
  }
  async function moveStage(stage: string) {
    if (!selected) return;
    await act(async () => { await request<WorkOrder>(`/api/v1/work-orders/${encodeURIComponent(selected.id)}/stage`, json('POST', { stage })); }, `Moved to ${labelFor(stage)}.`);
  }
  async function addNote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected || !noteBody.trim()) return;
    await act(async () => {
      await request(`/api/v1/work-orders/${encodeURIComponent(selected.id)}/notes`, json('POST', { body: noteBody.trim() }));
      setNoteBody('');
    }, 'Note added.');
  }
  async function addLine(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected) return;
    const product = products.find(item => item.id === lineDraft.product_id);
    const stocked = product?.product_type === 'part_bulk' || product?.product_type === 'part_serialized';
    const serialized = product?.product_type === 'part_serialized';
    if (serialized && !lineUnitId) return;
    await act(async () => {
      await request(`/api/v1/work-orders/${encodeURIComponent(selected.id)}/lines`, json('POST', {
        ...(lineDraft.product_id ? { product_id: lineDraft.product_id } : {}),
        ...(lineDraft.description.trim() ? { description: lineDraft.description.trim() } : {}),
        ...(serialized ? { quantity: '1', inventory_unit_id: lineUnitId } : (lineDraft.quantity.trim() ? { quantity: lineDraft.quantity.trim() } : {})),
        ...(lineDraft.unit_price.trim() ? { unit_price: lineDraft.unit_price.trim() } : {}),
        ...(stocked && lineDraft.bin_id ? { bin_id: lineDraft.bin_id } : {}),
      }));
      setLineFormOpen(false); resetLineDraft();
    }, 'Line added.');
  }
  async function startTimer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected) return;
    await act(async () => {
      await request('/api/v1/timeclock/timers/start', json('POST', { work_order_id: selected.id, ...(timerNote.trim() ? { note: timerNote.trim() } : {}) }));
      setTimerNote('');
    }, 'Timer started.');
  }
  async function stopTimer() {
    if (!runningTimer) return;
    await act(async () => {
      await request(`/api/v1/timeclock/timers/${encodeURIComponent(runningTimer.id)}/stop`, json('POST', timerPrice.trim() ? { unit_price: timerPrice.trim() } : {}));
      setTimerPrice('');
    }, 'Timer stopped. Labor line added to the work order.');
  }
  function addQuoteLine() {
    if (!quoteDraft || !quoteLineDraft.description.trim()) return;
    setQuoteDraft({ ...quoteDraft, lines: [...quoteDraft.lines, {
      description: quoteLineDraft.description.trim(), quantity: quoteLineDraft.quantity.trim() || '1',
      unit_price: quoteLineDraft.unit_price.trim() || '0', ...(quoteLineDraft.product_id ? { product_id: quoteLineDraft.product_id } : {}),
    }] });
    setQuoteLineDraft({ ...emptyQuoteLine });
  }
  async function createQuote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!locationId || !quoteDraft || !quoteDraft.customer_id || !quoteDraft.lines.length) return;
    await act(async () => {
      const quote = await request<Quote>('/api/v1/quotes', json('POST', {
        location_id: locationId, customer_id: quoteDraft.customer_id, ...(quoteDraft.notes.trim() ? { notes: quoteDraft.notes.trim() } : {}), lines: quoteDraft.lines,
      }));
      setQuoteDraft(null); setSelectedQuote(quote);
    }, 'Quote saved.');
  }
  async function quoteAction(id: string, action: 'send' | 'approve' | 'decline' | 'convert') {
    await act(async () => {
      const result = await request<Quote | WorkOrder>(`/api/v1/quotes/${encodeURIComponent(id)}/${action}`, json('POST'));
      if ('stage' in result) {
        setTab('orders'); setSelectedQuote(null); setSelectedId(result.id); setSelected(result);
      } else { setSelectedQuote(result); }
    }, action === 'convert' ? 'Quote converted to a work order.' : `Quote ${action === 'send' ? 'sent' : action === 'approve' ? 'approved' : 'declined'}.`);
  }
  async function createTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!locationId || !taskDraft || !taskDraft.title.trim() || !taskDraft.due) return;
    await act(async () => {
      await request('/api/v1/sales-tasks', json('POST', {
        location_id: locationId, title: taskDraft.title.trim(), due_at: new Date(taskDraft.due).toISOString(),
        ...(taskDraft.work_order_id ? { work_order_id: taskDraft.work_order_id } : {}),
      }));
      setTaskDraft(null);
    }, 'Task created.');
  }
  async function completeTask(id: string) {
    await act(async () => { await request(`/api/v1/sales-tasks/${encodeURIComponent(id)}/complete`, json('POST')); }, 'Task completed.');
  }
  const selectedProduct = products.find(item => item.id === lineDraft.product_id);
  const needsBin = selectedProduct?.product_type === 'part_bulk';
  const isSerialized = selectedProduct?.product_type === 'part_serialized';

  if (!locationId) return <main className="page"><h1>Work orders</h1><p>Choose an active location to view work orders.</p></main>;
  return <main className="page"><div className="page-heading"><p className="eyebrow">Service desk</p><h1>Work orders</h1><p>Track repairs, quotes, and follow-up tasks at this location.</p></div>
    {error && <p className="alert error" role="alert">{error}</p>}{notice && <p className="alert" role="status">{notice}</p>}
    <div className="row-actions" role="tablist" aria-label="Work order sections">
      <button type="button" role="tab" aria-selected={tab === 'orders'} className={tab === 'orders' ? '' : 'secondary'} onClick={() => setTab('orders')}>Work orders</button>
      <button type="button" role="tab" aria-selected={tab === 'quotes'} className={tab === 'quotes' ? '' : 'secondary'} onClick={() => setTab('quotes')}>Quotes</button>
      <button type="button" role="tab" aria-selected={tab === 'tasks'} className={tab === 'tasks' ? '' : 'secondary'} onClick={() => setTab('tasks')}>Tasks</button>
    </div>
    {tab === 'orders' && <div className="layout customer-layout"><section className="panel">
      <div className="section-heading"><h2>Work orders</h2>{canWrite && <button type="button" disabled={busy} onClick={() => { if (!discard()) return; setNewOrderOpen(true); setSelected(null); setSelectedId(''); setLineFormOpen(false); setError(''); }}>New work order</button>}</div>
      {loading && <p role="status">Loading work orders…</p>}
      {!loading && !orders.length && <p>No work orders at this location.</p>}
      {stages.map(stage => {
        const items = orders.filter(order => order.stage === stage.code);
        if (!items.length) return null;
        return <div key={stage.code}><h3>{stage.label}</h3><ul className="location-list">{items.map(order => <li key={order.id}><div>
          <button type="button" className="text-button customer-name" disabled={busy} aria-pressed={selectedId === order.id} onClick={() => selectOrder(order.id)}>{order.number} · {order.customer_name}</button>
          <p>{[order.equipment_type, order.equipment_make, order.equipment_model].filter(Boolean).join(' ') || 'No equipment'}</p>
        </div></li>)}</ul></div>;
      })}
      {newOrderOpen && <form className="location-form" onSubmit={event => void createOrder(event)}><h3>New work order</h3>
        <fieldset disabled={busy} style={{ display: 'contents' }}>
          <label className="field">Customer<select required value={orderCustomerId} onChange={event => setOrderCustomerId(event.target.value)}><option value="">Choose a customer</option>{customers.map(customer => <option key={customer.id} value={customer.id}>{customer.display_name}</option>)}</select></label>
          <label className="field">Equipment<select value={equipmentId} onChange={event => setEquipmentId(event.target.value)}><option value="">No equipment</option>{assets.map(asset => <option key={asset.id} value={asset.id}>{[asset.asset_type, asset.make, asset.model].filter(Boolean).join(' ')}{asset.serial_number ? ` · ${asset.serial_number}` : ''}</option>)}</select></label>
        </fieldset>
        <div className="row-actions"><button disabled={busy || !orderCustomerId}>Create work order</button><button type="button" className="secondary" disabled={busy} onClick={() => { if (discard()) { setNewOrderOpen(false); setOrderCustomerId(''); setEquipmentId(''); } }}>Cancel</button></div>
      </form>}
    </section><section className="panel">
      {!selected && !newOrderOpen && <p>Select a work order to see its details.</p>}
      {selected && <>
        <div className="section-heading"><div><p className="eyebrow">{selected.number}</p><h2>{selected.customer_name}</h2></div><span className="scope">{labelFor(selected.stage)}</span></div>
        <dl className="customer-details">
          <dt>Equipment</dt><dd>{[selected.equipment_type, selected.equipment_make, selected.equipment_model].filter(Boolean).join(' ') || '—'}</dd>
          <dt>Serial number</dt><dd>{selected.equipment_serial_number || '—'}</dd>
          {selected.quote && <><dt>Quote</dt><dd>{selected.quote.status}</dd></>}
        </dl>
        {canStage && <div className="row-actions">{selected.available_stages.length ? selected.available_stages.map(code => <button key={code} type="button" className="secondary" disabled={busy} onClick={() => void moveStage(code)}>Move to {labelFor(code)}</button>) : <p>This work order is closed.</p>}</div>}
        <h3>Lines</h3>
        {selected.lines.length ? <div className="table-wrap"><table><thead><tr><th>Description</th><th>Qty</th><th>Unit price</th><th>Stock</th></tr></thead><tbody>{selected.lines.map(line => <tr key={line.id}><td>{line.description}</td><td>{line.quantity}</td><td>{line.unit_price}</td><td>{line.reservation_status ?? '—'}</td></tr>)}</tbody></table></div> : <p>No lines yet.</p>}
        {canWrite && (lineFormOpen ? <form className="location-form" onSubmit={event => void addLine(event)}><h3>Add line</h3>
          <fieldset disabled={busy} style={{ display: 'contents' }}>
            <label className="field">Product<select value={lineDraft.product_id} onChange={event => {
              const product = products.find(item => item.id === event.target.value);
              const serialized = product?.product_type === 'part_serialized';
              setLineUnitId('');
              setLineDraft({ ...lineDraft, product_id: event.target.value, bin_id: '', ...(serialized ? { quantity: '1' } : {}) });
            }}><option value="">No product (labor or service)</option>{products.map(product => <option key={product.id} value={product.id}>{product.name} ({product.sku})</option>)}</select></label>
            <label className="field">Description<input value={lineDraft.description} placeholder={selectedProduct?.name ?? 'Labor or service'} onChange={event => setLineDraft({ ...lineDraft, description: event.target.value })} /></label>
            {isSerialized ? <label className="field">Serialized unit<select required value={lineUnitId} onChange={event => {
              const unit = lineUnits.find(item => item.id === event.target.value);
              setLineUnitId(event.target.value);
              setLineDraft({ ...lineDraft, bin_id: unit?.bin_id ?? '', quantity: '1' });
            }}><option value="">{lineUnits.length ? 'Choose a unit' : 'No in-stock units'}</option>{lineUnits.map(unit => <option key={unit.id} value={unit.id}>{unit.serial_number} · {binLabel(unit.bin_id)}</option>)}</select></label>
              : <label className="field">Quantity<input type="number" min="0.001" step="0.001" required value={lineDraft.quantity} onChange={event => setLineDraft({ ...lineDraft, quantity: event.target.value })} /></label>}
            <label className="field">Unit price<input type="number" min="0" step="0.01" value={lineDraft.unit_price} placeholder={selectedProduct ? 'Product price' : '0.00'} onChange={event => setLineDraft({ ...lineDraft, unit_price: event.target.value })} /></label>
            {needsBin && <label className="field">Bin<select value={lineDraft.bin_id} onChange={event => setLineDraft({ ...lineDraft, bin_id: event.target.value })}><option value="">No bin</option>{bins.map(bin => <option key={bin.id} value={bin.id}>{bin.code} {bin.name}</option>)}</select></label>}
          </fieldset>
          <div className="row-actions"><button disabled={busy || (!lineDraft.product_id && !lineDraft.description.trim()) || (isSerialized && !lineUnitId)}>Save line</button><button type="button" className="secondary" disabled={busy} onClick={() => { setLineFormOpen(false); resetLineDraft(); }}>Cancel</button></div>
        </form> : <button type="button" className="secondary" disabled={busy} onClick={() => { resetLineDraft(); setLineFormOpen(true); }}>Add line</button>)}
        {canTimerRead && <>
          <h3>Job timer</h3>
          {runningTimer && runningTimer.work_order_id === selected.id && <>
            <p>Your timer is running since {new Date(runningTimer.started_at).toLocaleString()}. Elapsed {formatElapsed(runningTimer.started_at, now)}.</p>
            {canTimerWrite && <><label className="field">Unit price (optional; empty uses your labor rate)<input inputMode="decimal" value={timerPrice} onChange={event => setTimerPrice(event.target.value)} /></label>
              <button type="button" disabled={busy} onClick={() => void stopTimer()}>Stop timer</button></>}
          </>}
          {runningTimer && runningTimer.work_order_id !== selected.id &&
            <p>You have a running timer on {runningTimer.work_order_number ?? 'another work order'}. Elapsed {formatElapsed(runningTimer.started_at, now)}. Stop it before you start another.</p>}
          {!runningTimer && canTimerWrite && <form className="location-form" onSubmit={event => void startTimer(event)}>
            <label className="field">Timer note<input maxLength={4000} value={timerNote} onChange={event => setTimerNote(event.target.value)} /></label>
            <button disabled={busy}>Start timer</button>
          </form>}
          {!runningTimer && !canTimerWrite && <p>You cannot start a timer. Time clock write access is required.</p>}
          {timers.length > 0 && <div className="table-wrap"><table><thead><tr><th>User</th><th>Started</th><th>Stopped</th><th>Rounded (min)</th><th>Note</th></tr></thead><tbody>
            {timers.map(timer => <tr key={timer.id}>
              <td>{timer.user_name ?? '—'}</td>
              <td>{new Date(timer.started_at).toLocaleString()}</td>
              <td>{timer.stopped_at ? new Date(timer.stopped_at).toLocaleString() : 'Running'}</td>
              <td>{timer.rounded_minutes ?? '—'}</td>
              <td>{timer.note ?? '—'}</td>
            </tr>)}
          </tbody></table></div>}
        </>}
        <h3>Notes</h3>
        {selected.notes.length ? <ul className="location-list">{selected.notes.map(note => <li key={note.id}><div><p>{note.body}</p><p>{note.author_name || 'System'} · {new Date(note.created_at).toLocaleString()}</p></div></li>)}</ul> : <p>No notes yet.</p>}
        {canStage && <form className="location-form" onSubmit={event => void addNote(event)}><label className="field">Add note<textarea required maxLength={4000} rows={2} value={noteBody} onChange={event => setNoteBody(event.target.value)} /></label><button disabled={busy || !noteBody.trim()}>Add note</button></form>}
        <h3>Stage history</h3>
        {selected.stage_events.length ? <div className="table-wrap"><table><thead><tr><th>Stage</th><th>By</th><th>When</th></tr></thead><tbody>{selected.stage_events.map(event => <tr key={event.id}><td>{event.from_stage ? `${labelFor(event.from_stage)} → ` : ''}{labelFor(event.to_stage)}</td><td>{event.actor_name || '—'}</td><td>{new Date(event.created_at).toLocaleString()}</td></tr>)}</tbody></table></div> : <p>No stage events.</p>}
      </>}
    </section></div>}
    {tab === 'quotes' && <div className="layout customer-layout"><section className="panel">
      <div className="section-heading"><h2>Quotes</h2>{canQuote && <button type="button" disabled={busy} onClick={() => { if (!discard()) return; setSelectedQuote(null); setQuoteDraft({ customer_id: '', notes: '', lines: [] }); setQuoteLineDraft({ ...emptyQuoteLine }); setError(''); }}>New quote</button>}</div>
      {!quotes.length && <p>No quotes at this location.</p>}
      <ul className="location-list">{quotes.map(quote => <li key={quote.id}><div>
        <button type="button" className="text-button customer-name" disabled={busy} aria-pressed={selectedQuote?.id === quote.id} onClick={() => selectQuote(quote.id)}>{quote.customer_name}</button>
        <p>{quote.status}{quote.work_order_number ? ` · ${quote.work_order_number}` : ''}</p>
      </div></li>)}</ul>
      {quoteDraft && <form className="location-form" onSubmit={event => void createQuote(event)}><h3>New quote</h3>
        <fieldset disabled={busy} style={{ display: 'contents' }}>
          <label className="field">Customer<select required value={quoteDraft.customer_id} onChange={event => setQuoteDraft({ ...quoteDraft, customer_id: event.target.value })}><option value="">Choose a customer</option>{customers.map(customer => <option key={customer.id} value={customer.id}>{customer.display_name}</option>)}</select></label>
          <label className="field">Notes<input maxLength={4000} value={quoteDraft.notes} onChange={event => setQuoteDraft({ ...quoteDraft, notes: event.target.value })} /></label>
        </fieldset>
        {quoteDraft.lines.length > 0 && <ul className="location-list">{quoteDraft.lines.map((line, index) => <li key={`${line.description}-${index}`}><span>{line.description} · {line.quantity} × {line.unit_price}</span><button type="button" className="text-button" disabled={busy} onClick={() => setQuoteDraft({ ...quoteDraft, lines: quoteDraft.lines.filter((_, position) => position !== index) })}>Remove</button></li>)}</ul>}
        <fieldset disabled={busy} style={{ display: 'contents' }}>
          <label className="field">Line description<input value={quoteLineDraft.description} maxLength={200} onChange={event => setQuoteLineDraft({ ...quoteLineDraft, description: event.target.value })} /></label>
          <label className="field">Quantity<input type="number" min="0.001" step="0.001" value={quoteLineDraft.quantity} onChange={event => setQuoteLineDraft({ ...quoteLineDraft, quantity: event.target.value })} /></label>
          <label className="field">Unit price<input type="number" min="0" step="0.01" value={quoteLineDraft.unit_price} onChange={event => setQuoteLineDraft({ ...quoteLineDraft, unit_price: event.target.value })} /></label>
          <label className="field">Product (optional)<select value={quoteLineDraft.product_id} onChange={event => setQuoteLineDraft({ ...quoteLineDraft, product_id: event.target.value })}><option value="">Labor or service</option>{products.map(product => <option key={product.id} value={product.id}>{product.name}</option>)}</select></label>
        </fieldset>
        <div className="row-actions"><button type="button" className="secondary" disabled={busy || !quoteLineDraft.description.trim()} onClick={addQuoteLine}>Add line</button><button disabled={busy || !quoteDraft.customer_id || !quoteDraft.lines.length}>Save quote</button><button type="button" className="secondary" disabled={busy} onClick={() => { if (discard()) { setQuoteDraft(null); setQuoteLineDraft({ ...emptyQuoteLine }); } }}>Cancel</button></div>
      </form>}
    </section><section className="panel">
      {!selectedQuote && !quoteDraft && <p>Select a quote to see its lines.</p>}
      {selectedQuote && <>
        <div className="section-heading"><div><p className="eyebrow">Quote</p><h2>{selectedQuote.customer_name}</h2></div><span className="scope">{selectedQuote.status}</span></div>
        {selectedQuote.notes && <p>{selectedQuote.notes}</p>}
        <div className="table-wrap"><table><thead><tr><th>Description</th><th>Qty</th><th>Unit price</th></tr></thead><tbody>{selectedQuote.lines.map(line => <tr key={line.id}><td>{line.description}</td><td>{line.quantity}</td><td>{line.unit_price}</td></tr>)}</tbody></table></div>
        {selectedQuote.work_order_number && <p>Work order: {selectedQuote.work_order_number}</p>}
        {selectedQuote.status === 'converted' && <p>Converted quotes cannot be edited.</p>}
        <div className="row-actions">
          {canQuote && selectedQuote.status === 'draft' && <button type="button" className="secondary" disabled={busy} onClick={() => void quoteAction(selectedQuote.id, 'send')}>Mark sent</button>}
          {canQuote && (selectedQuote.status === 'draft' || selectedQuote.status === 'sent') && <><button type="button" disabled={busy} onClick={() => void quoteAction(selectedQuote.id, 'approve')}>Approve</button><button type="button" className="secondary" disabled={busy} onClick={() => void quoteAction(selectedQuote.id, 'decline')}>Decline</button></>}
          {canWrite && selectedQuote.status === 'approved' && <button type="button" disabled={busy} onClick={() => void quoteAction(selectedQuote.id, 'convert')}>Convert to work order</button>}
        </div>
      </>}
    </section></div>}
    {tab === 'tasks' && <div className="layout customer-layout"><section className="panel">
      <div className="section-heading"><h2>Open tasks</h2>{canTask && <button type="button" disabled={busy} onClick={() => { if (!discard()) return; setTaskDraft({ title: '', due: '', work_order_id: '' }); setError(''); }}>New task</button>}</div>
      {!tasks.length && <p>No open tasks.</p>}
      <ul className="location-list">{tasks.map(task => <li key={task.id}><div>
        <strong>{task.title}</strong>
        <p>{task.overdue ? 'Overdue · ' : ''}Due {new Date(task.due_at).toLocaleString()}{task.work_order_number ? ` · ${task.work_order_number}` : ''}</p>
      </div>{canTask && <button type="button" className="text-button" disabled={busy} onClick={() => void completeTask(task.id)}>Complete</button>}</li>)}</ul>
      {taskDraft && <form className="location-form" onSubmit={event => void createTask(event)}><h3>New task</h3>
        <fieldset disabled={busy} style={{ display: 'contents' }}>
          <label className="field">Title<input required maxLength={200} value={taskDraft.title} onChange={event => setTaskDraft({ ...taskDraft, title: event.target.value })} /></label>
          <label className="field">Due<input type="datetime-local" required value={taskDraft.due} onChange={event => setTaskDraft({ ...taskDraft, due: event.target.value })} /></label>
          <label className="field">Work order (optional)<select value={taskDraft.work_order_id} onChange={event => setTaskDraft({ ...taskDraft, work_order_id: event.target.value })}><option value="">No work order</option>{orders.map(order => <option key={order.id} value={order.id}>{order.number} · {order.customer_name}</option>)}</select></label>
        </fieldset>
        <div className="row-actions"><button disabled={busy || !taskDraft.title.trim() || !taskDraft.due}>Create task</button><button type="button" className="secondary" disabled={busy} onClick={() => setTaskDraft(null)}>Cancel</button></div>
      </form>}
    </section><section className="panel"><p>Open follow-up tasks show overdue items first. Completed tasks leave this list.</p></section></div>}
  </main>;
}
