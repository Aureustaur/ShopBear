import { useEffect, useState, type FormEvent } from 'react';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type Register = { id: string; code: string; name: string };
type Session = {
  id: string; register_id: string; register_code: string; status: 'open' | 'closed'; opening_cash: string;
  expected_cash: string | null; counted_cash: string | null; variance: string | null; opened_at: string; closed_at: string | null;
};
type Product = { id: string; name: string; sku: string; product_type: string; default_sale_price: string };
type SaleLine = {
  id: string; product_id: string; description: string; sku: string; quantity: string; unit_price: string; line_total: string;
  inventory_unit_id: string | null;
};
type Sale = { id: string; number: string; subtotal: string; tax_amount: string; total: string; change_due: string; created_at: string; lines: SaleLine[] };
type StoreCredit = { id: string; code: string; original_amount: string; balance: string; is_active: boolean; created_at: string };
type Receipt = { sale_id: string; number: string; text: string };
type RefundReceipt = { refund_id: string; sale_id: string; sale_number: string; text: string };
type RefundSummary = {
  id: string; sale_id: string; sale_number: string; total: string; tax_amount: string; tender_type: string | null;
  store_credit_code: string | null; created_at: string;
};
type PrinterSettings = {
  location_id: string; host: string | null; port: number; is_enabled: boolean;
  connection_type: 'network' | 'usb' | 'serial'; device_path: string | null; code_page: 'PC437' | 'PC850' | 'PC858' | 'CP1252'; configured: boolean;
};
type PrinterDevice = { path: string; connection_type: 'usb' | 'serial'; label: string };
type Draft = { product_id: string; description: string; quantity: string; unit_price: string };
type SalePreview = {
  subtotal: string; tax_amount: string; total: string;
  lines: { index: number; product_id: string; line_total: string; taxable: boolean; tax_amount: string }[];
};
type RefundPreview = {
  tax_amount: string; total: string;
  lines: { sale_line_id: string; amount: string; tax_amount: string; total: string }[];
};
type ZReport = {
  sales_count: number; gross_sales: string; tax_amount: string; refunds: string; net_sales: string;
  tenders: { cash_sales: string; card_sales: string; cash_refunds: string; card_refunds: string; store_credit_sales: string; store_credit_refunds: string };
  drawer_kicks: number;
  expected_cash: string | null; counted_cash: string | null; variance: string | null;
};

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const msg = (error: unknown) => error instanceof Error ? error.message : 'Request failed.';
const money = (value: string) => Number(value).toFixed(2);

export function Pos({ locationId, canWrite, canRegisters, request, onBusyChange }: {
  locationId: string | null; canWrite: boolean; canRegisters: boolean; request: Request; onBusyChange: (busy: boolean) => void;
}) {
  const [registers, setRegisters] = useState<Register[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sales, setSales] = useState<Sale[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [storeCredits, setStoreCredits] = useState<StoreCredit[]>([]);
  const [storeCreditCode, setStoreCreditCode] = useState('');
  const [storeCreditAmount, setStoreCreditAmount] = useState('');
  const [drawerReason, setDrawerReason] = useState('');
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [refundReceipt, setRefundReceipt] = useState<RefundReceipt | null>(null);
  const [refunds, setRefunds] = useState<RefundSummary[]>([]);
  const [printer, setPrinter] = useState<PrinterSettings>({ location_id: '', host: null, port: 9100, is_enabled: true, connection_type: 'network', device_path: null, code_page: 'PC437', configured: false });
  const [printerHost, setPrinterHost] = useState('');
  const [printerPort, setPrinterPort] = useState('9100');
  const [printerEnabled, setPrinterEnabled] = useState(true);
  const [printerConnection, setPrinterConnection] = useState<'network' | 'usb' | 'serial'>('network');
  const [printerDevice, setPrinterDevice] = useState('');
  const [printerCodePage, setPrinterCodePage] = useState<'PC437' | 'PC850' | 'PC858' | 'CP1252'>('PC437');
  const [printerDevices, setPrinterDevices] = useState<PrinterDevice[]>([]);
  const [openSession, setOpenSession] = useState<Session | null>(null);
  const [registerId, setRegisterId] = useState('');
  const [openingCash, setOpeningCash] = useState('0.00');
  const [countedCash, setCountedCash] = useState('');
  const [search, setSearch] = useState('');
  const [lines, setLines] = useState<Draft[]>([]);
  const [cashTendered, setCashTendered] = useState('');
  const [cardAmount, setCardAmount] = useState('');
  const [cardRef, setCardRef] = useState('');
  const [newCode, setNewCode] = useState('');
  const [newName, setNewName] = useState('');
  const [zReport, setZReport] = useState<ZReport | null>(null);
  const [returnSaleId, setReturnSaleId] = useState('');
  const [returnLine, setReturnLine] = useState('');
  const [returnQty, setReturnQty] = useState('1');
  const [returnAmount, setReturnAmount] = useState('');
  const [returnTender, setReturnTender] = useState<'cash' | 'card' | 'store_credit'>('cash');
  const [returnCardRef, setReturnCardRef] = useState('');
  const [returnDisposition, setReturnDisposition] = useState<'restock' | 'defective'>('restock');
  const returnSale = sales.find(s => s.id === returnSaleId) ?? null;
  const [salePreview, setSalePreview] = useState<SalePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [refundPreview, setRefundPreview] = useState<RefundPreview | null>(null);
  const [refundPreviewError, setRefundPreviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const location = locationId ? `location_id=${encodeURIComponent(locationId)}` : '';

  async function reload(signal?: AbortSignal) {
    if (!locationId) return;
    const [r, s, sa, p, sc, pr, rf] = await Promise.all([
      request<Register[]>(`/api/v1/pos/registers?${location}`, { signal }),
      request<Session[]>(`/api/v1/pos/sessions?${location}`, { signal }),
      request<Sale[]>(`/api/v1/pos/sales?${location}`, { signal }),
      request<Product[]>(`/api/v1/inventory/products`, { signal }),
      request<StoreCredit[]>(`/api/v1/pos/store-credits?${location}`, { signal }).catch(() => []),
      request<PrinterSettings>(`/api/v1/pos/printer?${location}`, { signal }).catch(() => ({ location_id: locationId, host: null, port: 9100, is_enabled: true, connection_type: 'network' as const, device_path: null, code_page: 'PC437' as const, configured: false })),
      request<RefundSummary[]>(`/api/v1/pos/refunds?${location}`, { signal }).catch(() => []),
    ]);
    setRegisters(r);
    setSessions(s);
    setSales(sa);
    setStoreCredits(sc);
    setPrinter(pr);
    setRefunds(rf);
    setPrinterHost(pr.host ?? '');
    setPrinterPort(String(pr.port));
    setPrinterEnabled(pr.is_enabled);
    setPrinterConnection(pr.connection_type ?? 'network');
    setPrinterDevice(pr.device_path ?? '');
    setPrinterCodePage(pr.code_page ?? 'PC437');
    setProducts(p.filter(item => item.product_type === 'part_bulk' || item.product_type === 'part_serialized'));
    setOpenSession(s.find(item => item.status === 'open') ?? null);
  }

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    reload(controller.signal).catch(err => { if (!controller.signal.aborted) setError(msg(err)); });
    return () => controller.abort();
  }, [locationId]);

  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);

  const linePayload = lines.map(l => ({ product_id: l.product_id, quantity: l.quantity, unit_price: l.unit_price }));
  const linesKey = JSON.stringify(linePayload);
  useEffect(() => {
    if (!openSession || !linePayload.length) { setSalePreview(null); setPreviewError(null); return; }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      request<SalePreview>('/api/v1/pos/sales/preview', { ...json('POST', { session_id: openSession.id, lines: JSON.parse(linesKey) as typeof linePayload }), signal: controller.signal })
        .then(preview => { setSalePreview(preview); setPreviewError(null); })
        .catch(err => { if (!controller.signal.aborted) { setSalePreview(null); setPreviewError(msg(err)); } });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [openSession?.id, linesKey]);

  useEffect(() => {
    if (!openSession || !returnSale || !returnLine || !returnQty || !returnAmount) { setRefundPreview(null); setRefundPreviewError(null); return; }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      request<RefundPreview>(`/api/v1/pos/sales/${encodeURIComponent(returnSale.id)}/refunds/preview`, {
        ...json('POST', { session_id: openSession.id, lines: [{ sale_line_id: returnLine, quantity: returnQty, disposition: returnDisposition, amount: returnAmount }] }),
        signal: controller.signal,
      }).then(preview => { setRefundPreview(preview); setRefundPreviewError(null); })
        .catch(err => { if (!controller.signal.aborted) { setRefundPreview(null); setRefundPreviewError(msg(err)); } });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [openSession?.id, returnSale?.id, returnLine, returnQty, returnAmount, returnDisposition]);

  async function run(action: () => Promise<void>, done: string | (() => string)) {
    setBusy(true); setError(null); setMessage(null);
    try {
      await action();
      await reload();
      setMessage(typeof done === 'function' ? done() : done);
    } catch (err) { setError(msg(err)); } finally { setBusy(false); }
  }

  function addByScan(event: FormEvent) {
    event.preventDefault();
    const term = search.trim().toLowerCase();
    const found = products.find(item => item.sku.toLowerCase() === term) ?? products.find(item => item.name.toLowerCase().includes(term));
    if (!found) { setError('No stocked product matches that search.'); return; }
    setError(null);
    setLines(current => [...current, { product_id: found.id, description: found.name, quantity: '1', unit_price: found.default_sale_price }]);
    setSearch('');
  }

  const subtotal = lines.reduce((sum, line) => sum + Number(line.quantity || 0) * Number(line.unit_price || 0), 0);
  const total = salePreview ? Number(salePreview.total) : 0;
  const cardValue = Number(cardAmount || 0);
  const storeCreditValue = Number(storeCreditAmount || 0);
  const cashKept = Math.max(0, total - cardValue - storeCreditValue);
  const change = Math.max(0, Number(cashTendered || 0) - cashKept);

  return <main className="page">
    <h1>Point of sale</h1>
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}

    {!openSession && <section>
      <h2>Open a register</h2>
      {canRegisters && <form onSubmit={(event) => { event.preventDefault(); if (!locationId) return; void run(async () => {
        await request('/api/v1/pos/registers', json('POST', { location_id: locationId, code: newCode, name: newName }));
        setNewCode(''); setNewName('');
      }, 'Register created.'); }}>
        <label>Code<input value={newCode} onChange={(e) => setNewCode(e.target.value)} required /></label>
        <label>Name<input value={newName} onChange={(e) => setNewName(e.target.value)} required /></label>
        <button type="submit" disabled={busy}>Add register</button>
      </form>}
      <form onSubmit={(event) => { event.preventDefault(); if (!locationId || !registerId) return; void run(async () => {
        await request('/api/v1/pos/sessions', json('POST', { location_id: locationId, register_id: registerId, opening_cash: openingCash }));
      }, 'Session opened.'); }}>
        <label>Register<select value={registerId} onChange={(e) => setRegisterId(e.target.value)} required><option value="" disabled>Choose a register</option>{registers.map(r => <option key={r.id} value={r.id}>{r.code} {r.name}</option>)}</select></label>
        <label>Opening cash<input inputMode="decimal" value={openingCash} onChange={(e) => setOpeningCash(e.target.value)} required /></label>
        <button type="submit" disabled={busy || !canWrite || !registerId}>Open session</button>
      </form>
    </section>}

    {openSession && <section>
      <h2>Sale on {openSession.register_code}</h2>
      <form onSubmit={addByScan}>
        <label>Scan or search product<input value={search} onChange={(e) => setSearch(e.target.value)} autoFocus /></label>
        <button type="submit" className="secondary">Add line</button>
      </form>
      <table><thead><tr><th>Item</th><th>Qty</th><th>Price</th><th>Line</th><th>Tax</th><th /></tr></thead><tbody>
        {lines.map((line, index) => <tr key={index}>
          <td>{line.description}</td>
          <td><input inputMode="decimal" aria-label="Quantity" value={line.quantity} onChange={(e) => setLines(c => c.map((x, i) => i === index ? { ...x, quantity: e.target.value } : x))} /></td>
          <td><input inputMode="decimal" aria-label="Unit price" value={line.unit_price} onChange={(e) => setLines(c => c.map((x, i) => i === index ? { ...x, unit_price: e.target.value } : x))} /></td>
          <td>{money(String(Number(line.quantity || 0) * Number(line.unit_price || 0)))}</td>
          <td>{salePreview?.lines.find(item => item.index === index)?.tax_amount ?? '-'}</td>
          <td><button type="button" className="secondary" onClick={() => setLines(c => c.filter((_, i) => i !== index))}>Remove</button></td>
        </tr>)}
      </tbody></table>
      {previewError && <p className="error" role="alert">{previewError}</p>}
      <p>Subtotal {salePreview ? salePreview.subtotal : money(String(subtotal))}. Tax {salePreview ? salePreview.tax_amount : '-'}. Total {salePreview ? salePreview.total : '-'}. Cash kept {salePreview ? money(String(cashKept)) : '-'}. Change {salePreview ? money(String(change)) : '-'}.</p>
      <form onSubmit={(event) => { event.preventDefault(); if (!lines.length || !salePreview) return;
        let salePrint: { print_status: string; print_error: string | null } = { print_status: 'not_configured', print_error: null };
        void run(async () => {
        const tenders: { type: string; amount: string; card_reference?: string; store_credit_code?: string }[] = [];
        if (cardValue > 0) tenders.push({ type: 'card', amount: cardAmount, card_reference: cardRef });
        if (storeCreditValue > 0) tenders.push({ type: 'store_credit', amount: storeCreditAmount, store_credit_code: storeCreditCode });
        if (Number(cashTendered || 0) > 0) tenders.push({ type: 'cash', amount: cashTendered });
        const sale = await request<{ print_status?: string; print_error?: string | null }>('/api/v1/pos/sales', json('POST', {
          session_id: openSession.id, lines: lines.map(l => ({ product_id: l.product_id, quantity: l.quantity, unit_price: l.unit_price })), tenders,
        }));
        salePrint = { print_status: sale.print_status ?? 'not_configured', print_error: sale.print_error ?? null };
        setLines([]); setCashTendered(''); setCardAmount(''); setCardRef(''); setStoreCreditCode(''); setStoreCreditAmount('');
      }, () => salePrint.print_status === 'sent' ? 'Sale completed. Receipt sent to printer.' : salePrint.print_status === 'failed' ? `Sale completed. Printer error: ${salePrint.print_error ?? 'unknown'}.` : 'Sale completed.'); }}>
        <label>Cash tendered<input inputMode="decimal" value={cashTendered} onChange={(e) => setCashTendered(e.target.value)} /></label>
        <label>Card amount<input inputMode="decimal" value={cardAmount} onChange={(e) => setCardAmount(e.target.value)} /></label>
        <label>Card reference<input value={cardRef} onChange={(e) => setCardRef(e.target.value)} /></label>
        <label>Store credit code<input value={storeCreditCode} onChange={(e) => setStoreCreditCode(e.target.value)} /></label>
        <label>Store credit amount<input inputMode="decimal" value={storeCreditAmount} onChange={(e) => setStoreCreditAmount(e.target.value)} /></label>
        <button type="submit" disabled={busy || !canWrite || !lines.length || !salePreview}>Finish sale</button>
      </form>
    </section>}

    {openSession && <section>
      <h2>Close session</h2>
      <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
        await request(`/api/v1/pos/sessions/${encodeURIComponent(openSession.id)}/close`, json('POST', { counted_cash: countedCash }));
        const report = await request<ZReport>(`/api/v1/pos/sessions/${encodeURIComponent(openSession.id)}/z-report`);
        setZReport(report);
        setCountedCash('');
      }, 'Session closed.'); }}>
        <label>Counted cash<input inputMode="decimal" value={countedCash} onChange={(e) => setCountedCash(e.target.value)} required /></label>
        <button type="submit" disabled={busy || !canWrite}>Close and show Z-report</button>
      </form>
    </section>}

    {zReport && <section aria-label="Z-report">
      <h2>Z-report</h2>
      <dl>
        <dt>Sales</dt><dd>{zReport.sales_count}</dd>
        <dt>Gross sales</dt><dd>{zReport.gross_sales}</dd>
        <dt>Tax</dt><dd>{zReport.tax_amount}</dd>
        <dt>Refunds</dt><dd>{zReport.refunds}</dd>
        <dt>Net sales</dt><dd>{zReport.net_sales}</dd>
        <dt>Cash sales</dt><dd>{zReport.tenders.cash_sales}</dd>
        <dt>Card sales</dt><dd>{zReport.tenders.card_sales}</dd>
        <dt>Store credit sales</dt><dd>{zReport.tenders.store_credit_sales}</dd>
        <dt>Store credit refunds</dt><dd>{zReport.tenders.store_credit_refunds}</dd>
        <dt>Drawer kicks</dt><dd>{zReport.drawer_kicks}</dd>
        <dt>Expected cash</dt><dd>{zReport.expected_cash ?? '-'}</dd>
        <dt>Counted cash</dt><dd>{zReport.counted_cash ?? '-'}</dd>
        <dt>Variance</dt><dd>{zReport.variance ?? '-'}</dd>
      </dl>
    </section>}

    {openSession && <section>
      <h2>Cash drawer</h2>
      <form onSubmit={(event) => { event.preventDefault();
        let kickStatus: { print_status: string; print_error: string | null } = { print_status: 'not_configured', print_error: null };
        void run(async () => {
          kickStatus = await request<{ print_status: string; print_error: string | null }>(`/api/v1/pos/sessions/${encodeURIComponent(openSession.id)}/drawer-kick`, json('POST', { reason: drawerReason }));
          setDrawerReason('');
        }, () => kickStatus.print_status === 'sent' ? 'Drawer kicked and sent to printer.' : kickStatus.print_status === 'failed' ? `Drawer kick logged. Printer error: ${kickStatus.print_error ?? 'unknown'}.` : 'Drawer kick logged. Receipt printer is not configured.');
      }}>
        <label>Reason<input value={drawerReason} onChange={(e) => setDrawerReason(e.target.value)} /></label>
        <button type="submit" disabled={busy || !canWrite}>Open cash drawer</button>
      </form>
    </section>}

    <section>
      <h2>Receipt printer</h2>
      <p>Receipts print automatically after each sale when the printer is enabled.</p>
      {canRegisters ? <form onSubmit={(event) => { event.preventDefault(); if (!locationId) return; void run(async () => {
        const trimmed = printerHost.trim();
        const device = printerDevice.trim();
        await request('/api/v1/pos/printer', json('PUT', {
          location_id: locationId, host: trimmed === '' ? null : trimmed, port: Number(printerPort), is_enabled: printerEnabled,
          connection_type: printerConnection, device_path: device === '' ? null : device, code_page: printerCodePage,
        }));
      }, 'Printer settings saved.'); }}>
        <label>Connection<select value={printerConnection} onChange={(e) => setPrinterConnection(e.target.value as 'network' | 'usb' | 'serial')}>
          <option value="network">Network</option><option value="usb">USB</option><option value="serial">Serial</option>
        </select></label>
        {printerConnection === 'network' ? <>
          <label>Host<input value={printerHost} placeholder="192.168.1.50" onChange={(e) => setPrinterHost(e.target.value)} /></label>
          <label>Port<input type="number" min="1" max="65535" value={printerPort} onChange={(e) => setPrinterPort(e.target.value)} /></label>
        </> : <>
          <label>Device path<input value={printerDevice} placeholder="/dev/usb/lp0" onChange={(e) => setPrinterDevice(e.target.value)} /></label>
          <button type="button" className="secondary" disabled={busy || !locationId} onClick={() => void run(async () => {
            if (!locationId) return;
            const found = await request<{ devices: PrinterDevice[] }>(`/api/v1/pos/printers/discover?${location}`);
            setPrinterDevices(found.devices);
            if (found.devices.length && !printerDevice.trim()) setPrinterDevice(found.devices[0]?.path ?? '');
          }, 'Device scan finished.')}>Find printers</button>
          {printerDevices.length > 0 && <label>Found devices<select value={printerDevice} onChange={(e) => setPrinterDevice(e.target.value)}>
            <option value="">Choose a device</option>
            {printerDevices.map(device => <option key={device.path} value={device.path}>{device.label} ({device.path})</option>)}
          </select></label>}
        </>}
        <label>Code page<select value={printerCodePage} onChange={(e) => setPrinterCodePage(e.target.value as 'PC437' | 'PC850' | 'PC858' | 'CP1252')}>
          <option value="PC437">PC437</option><option value="PC850">PC850</option><option value="PC858">PC858</option><option value="CP1252">CP1252</option>
        </select></label>
        <label><input type="checkbox" checked={printerEnabled} onChange={(e) => setPrinterEnabled(e.target.checked)} /> Enabled</label>
        <button type="submit" disabled={busy}>Save printer settings</button>
        <button type="button" className="secondary" disabled={busy || !printer.configured} onClick={() => void run(async () => {
          if (!locationId) return;
          await request('/api/v1/pos/printer/test', json('POST', { location_id: locationId }));
        }, 'Test print sent.')}>Test print</button>
      </form> : <p>{printer.configured ? (printer.connection_type === 'network' && printer.host ? `Printer: ${printer.host}:${printer.port} ${printer.is_enabled ? 'enabled' : 'disabled'}.` : printer.connection_type !== 'network' && printer.device_path ? `Printer: ${printer.device_path} ${printer.is_enabled ? 'enabled' : 'disabled'}.` : 'Receipt printer is not configured.') : 'Receipt printer is not configured.'}</p>}
    </section>

    <section>
      <h2>Return or refund</h2>
      <form onSubmit={(event) => { event.preventDefault(); if (!openSession || !returnSale || !returnLine || !refundPreview) return;
        let issuedCode: string | null = null;
        void run(async () => {
        const refund = await request<{ id: string; store_credit_code?: string | null }>(`/api/v1/pos/sales/${encodeURIComponent(returnSale.id)}/refunds`, json('POST', {
          session_id: openSession.id,
          lines: [{ sale_line_id: returnLine, quantity: returnQty, disposition: returnDisposition, amount: returnAmount }],
          tender: returnTender === 'card'
            ? { type: 'card', amount: refundPreview.total, card_reference: returnCardRef }
            : returnTender === 'store_credit'
              ? { type: 'store_credit', amount: refundPreview.total }
              : { type: 'cash', amount: refundPreview.total },
        }));
        issuedCode = refund.store_credit_code ?? null;
        setReceipt(null);
        setRefundReceipt(await request<RefundReceipt>(`/api/v1/pos/refunds/${encodeURIComponent(refund.id)}/receipt`));
        setReturnAmount(''); setReturnQty('1'); setReturnCardRef('');
      }, () => issuedCode ? `Refund recorded. Store credit ${issuedCode} issued.` : 'Refund recorded.'); }}>
        <label>Sale<select value={returnSale?.id ?? ''} onChange={(e) => { setReturnSaleId(e.target.value); setReturnLine(''); }} required><option value="" disabled>Choose a sale</option>{sales.map(s => <option key={s.id} value={s.id}>No. {s.number} ({s.total})</option>)}</select></label>
        <label>Line<select value={returnLine} onChange={(e) => setReturnLine(e.target.value)} required><option value="" disabled>Choose a line</option>{(returnSale?.lines ?? []).map(l => <option key={l.id} value={l.id}>{l.quantity} x {l.description} ({l.line_total})</option>)}</select></label>
        <label>Quantity<input inputMode="decimal" value={returnQty} onChange={(e) => setReturnQty(e.target.value)} required /></label>
        <label>Disposition<select value={returnDisposition} onChange={(e) => setReturnDisposition(e.target.value as 'restock' | 'defective')}><option value="restock">Restock</option><option value="defective">Defective</option></select></label>
        <label>Refund amount before tax<input inputMode="decimal" value={returnAmount} onChange={(e) => setReturnAmount(e.target.value)} required /></label>
        {refundPreviewError && <p className="error" role="alert">{refundPreviewError}</p>}
        <p>Refund tax {refundPreview ? refundPreview.tax_amount : '-'}. Refund total {refundPreview ? refundPreview.total : '-'}.</p>
        <label>Refund tender<select value={returnTender} onChange={(e) => setReturnTender(e.target.value as 'cash' | 'card' | 'store_credit')}><option value="cash">Cash</option><option value="card">Card</option><option value="store_credit">Store credit</option></select></label>
        {returnTender === 'card' && <label>Card reference<input value={returnCardRef} onChange={(e) => setReturnCardRef(e.target.value)} required /></label>}
        <button type="submit" disabled={busy || !canWrite || !openSession || !returnLine || !refundPreview || (returnTender === 'card' && !returnCardRef)}>Refund {returnTender}</button>
      </form>
    </section>

    <section>
      <h2>Store credits</h2>
      {storeCredits.length ? <table><thead><tr><th>Code</th><th>Original</th><th>Balance</th><th>Status</th></tr></thead><tbody>
        {storeCredits.map(credit => <tr key={credit.id}><td>{credit.code}</td><td>{credit.original_amount}</td><td>{credit.balance}</td><td>{credit.is_active ? 'Active' : 'Inactive'}</td></tr>)}
      </tbody></table> : <p>No store credits at this location.</p>}
    </section>

    <section>
      <h2>Recent sales</h2>
      <table><thead><tr><th>No.</th><th>Subtotal</th><th>Tax</th><th>Total</th><th>Change</th><th>Lines</th><th /></tr></thead><tbody>
        {sales.map(sale => <tr key={sale.id}><td>{sale.number}</td><td>{sale.subtotal}</td><td>{sale.tax_amount}</td><td>{sale.total}</td><td>{sale.change_due}</td><td>{sale.lines.map(l => `${l.quantity} x ${l.description}`).join(', ')}</td>
          <td><button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
            setRefundReceipt(null);
            setReceipt(await request<Receipt>(`/api/v1/pos/sales/${encodeURIComponent(sale.id)}/receipt`));
          }, 'Receipt loaded.')}>Receipt</button></td>
        </tr>)}
      </tbody></table>
      <p>{sessions.length} session(s) at this location.</p>
    </section>

    <section>
      <h2>Recent refunds</h2>
      {refunds.length === 0 ? <p>No refunds at this location.</p> :
        <table><thead><tr><th>Sale no.</th><th>Total</th><th>Tax</th><th>Tender</th><th>Created</th><th /></tr></thead><tbody>
          {refunds.map(refund => <tr key={refund.id}>
            <td>{refund.sale_number}</td><td>{refund.total}</td><td>{refund.tax_amount}</td>
            <td>{refund.tender_type === 'store_credit' ? `Store credit ${refund.store_credit_code ?? ''}` : refund.tender_type ?? '-'}</td>
            <td>{new Date(refund.created_at).toLocaleString()}</td>
            <td><button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
              setReceipt(null);
              setRefundReceipt(await request<RefundReceipt>(`/api/v1/pos/refunds/${encodeURIComponent(refund.id)}/receipt`));
            }, 'Refund receipt loaded.')}>Refund receipt</button></td>
          </tr>)}
        </tbody></table>}
    </section>

    {receipt && <section aria-label="Receipt" className="receipt-print-area">
      <h2>Receipt for sale #{receipt.number}</h2>
      <pre className="receipt-text">{receipt.text}</pre>
      <div className="row-actions no-print">
        <button type="button" onClick={() => window.print()}>Print receipt</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
          await request(`/api/v1/pos/sales/${encodeURIComponent(receipt.sale_id)}/print`, json('POST'));
        }, 'Receipt sent to printer.')}>Print to receipt printer</button>
      </div>
    </section>}

    {refundReceipt && <section aria-label="Refund receipt" className="receipt-print-area">
      <h2>Refund receipt for sale #{refundReceipt.sale_number}</h2>
      <pre className="receipt-text">{refundReceipt.text}</pre>
      <div className="row-actions no-print">
        <button type="button" onClick={() => window.print()}>Print refund receipt</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
          await request(`/api/v1/pos/refunds/${encodeURIComponent(refundReceipt.refund_id)}/print`, json('POST'));
        }, 'Refund receipt sent to printer.')}>Print to receipt printer</button>
      </div>
    </section>}
  </main>;
}
