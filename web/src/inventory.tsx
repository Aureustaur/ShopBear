import { useEffect, useState, type FormEvent } from 'react';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type ProductType = 'part_bulk' | 'part_serialized' | 'service' | 'non_inventory';
type Barcode = { id: string; barcode: string };
type Product = { id: string; sku: string; name: string; product_type: ProductType; default_sale_price: string | number; default_cost: string | number; barcodes?: Barcode[] };
type Bin = { id: string; code: string; name: string | null; is_active?: boolean };
type Stock = { product_id: string; bin_id: string | null; quantity_on_hand: string | number; reserved: string | number; available: string | number };
type Movement = { id: string; movement_type: string; quantity_delta: string | number; unit_cost: string | number | null; reason: string | null; bin_id: string | null; created_at: string };
type Unit = { id: string; serial_number: string; status: string; bin_id: string | null };
type LocationOption = { id: string; name: string; code: string; is_active: boolean };
type TransferLine = { id: string; product_id: string; product_sku: string; product_name: string; quantity: string; dispatched_unit_cost: string | null; serial_numbers?: string[] };
type TransferEvent = { id: string; event_type: string; note: string | null; actor_name: string | null; created_at: string };
type Transfer = {
  id: string; from_location_id: string; to_location_id: string; from_location_name: string; to_location_name: string;
  status: string; note: string | null; requested_at: string; sent_at: string | null; received_at: string | null; cancelled_at: string | null;
  line_count: number; lines?: TransferLine[]; events?: TransferEvent[];
};
type TransferDraft = { to_location_id: string; note: string; lines: { product_id: string; quantity: string }[] };
type Draft = { sku: string; name: string; product_type: ProductType; default_sale_price: string; default_cost: string };
const emptyProduct: Draft = { sku: '', name: '', product_type: 'part_bulk', default_sale_price: '0', default_cost: '0' };
const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const msg = (error: unknown) => error instanceof Error ? error.message : 'Request failed.';
const types: Record<ProductType, string> = { part_bulk: 'Bulk part', part_serialized: 'Serialized part', service: 'Service', non_inventory: 'Non-inventory item' };
// Stock values have at most three decimal places. Use integer thousandths for exact totals.
function thousandths(value: string | number): bigint {
  const [whole = '0', fraction = ''] = String(value).split('.');
  return BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, '0'));
}
function formatQuantity(value: bigint): string {
  const fraction = (value % 1000n).toString().padStart(3, '0').replace(/0+$/, '');
  return `${value / 1000n}${fraction ? `.${fraction}` : ''}`;
}

export function Inventory({ locationId, canWrite, canCatalogWrite, canAdjust, request, onDraftChange, onBusyChange }: { locationId: string | null; canWrite: boolean; canCatalogWrite: boolean; canAdjust: boolean; request: Request; onDraftChange: (draft: boolean) => void; onBusyChange: (busy: boolean) => void }) {
  const [products, setProducts] = useState<Product[]>([]);
  const [bins, setBins] = useState<Bin[]>([]);
  const [stock, setStock] = useState<Stock[]>([]);
  const [movements, setMovements] = useState<Movement[]>([]);
  const [units, setUnits] = useState<Unit[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [selected, setSelected] = useState<Product | null>(null);
  const [search, setSearch] = useState('');
  const [scan, setScan] = useState('');
  const [barcode, setBarcode] = useState('');
  const [editingBarcodeId, setEditingBarcodeId] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [binDraft, setBinDraft] = useState<{ id: string; code: string; name: string } | null>(null);
  const [operation, setOperation] = useState<'receipts' | 'adjustments' | null>(null);
  const [quantity, setQuantity] = useState('');
  const [cost, setCost] = useState('');
  const [reason, setReason] = useState('');
  const [binId, setBinId] = useState('');
  const [serial, setSerial] = useState('');
  const [locations, setLocations] = useState<LocationOption[]>([]);
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [transferDraft, setTransferDraft] = useState<TransferDraft | null>(null);
  const [transferProductId, setTransferProductId] = useState('');
  const [transferQuantity, setTransferQuantity] = useState('1');
  const [openTransferId, setOpenTransferId] = useState('');
  const [receiveBinId, setReceiveBinId] = useState('');
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const locationQuery = `location_id=${encodeURIComponent(locationId ?? '')}`;

  useEffect(() => { onDraftChange(!!draft || !!binDraft || !!operation || !!barcode || !!transferDraft); }, [draft, binDraft, operation, barcode, transferDraft, onDraftChange]);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  useEffect(() => () => { onDraftChange(false); onBusyChange(false); }, [onDraftChange, onBusyChange]);
  useEffect(() => {
    if (!locationId) return;
    const controller = new AbortController();
    setLoading(true);
    const q = `${locationQuery}${search.trim() ? `&search=${encodeURIComponent(search.trim())}` : ''}`;
    void Promise.all([
      request<Product[]>(`/api/v1/inventory/products?${q}`, { signal: controller.signal }),
      request<Bin[]>(`/api/v1/inventory/bins?${locationQuery}`, { signal: controller.signal }),
      request<Stock[]>(`/api/v1/inventory/stock?${locationQuery}`, { signal: controller.signal }),
    ]).then(([items, locations, levels]) => { if (!controller.signal.aborted) { setProducts(items); setBins(locations); setStock(levels); } })
      .catch((e: unknown) => { if (!controller.signal.aborted) { setProducts([]); setBins([]); setStock([]); setError(msg(e)); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [locationId, locationQuery, search, revision, request]);
  useEffect(() => {
    const controller = new AbortController();
    void request<LocationOption[]>('/api/v1/locations', { signal: controller.signal })
      .then(items => { if (!controller.signal.aborted) setLocations(items); })
      .catch(() => { /* Location choices load with the page. */ });
    return () => controller.abort();
  }, [request]);
  useEffect(() => {
    if (!locationId) { setTransfers([]); return; }
    const controller = new AbortController();
    void request<Transfer[]>(`/api/v1/transfers?location_id=${encodeURIComponent(locationId)}`, { signal: controller.signal })
      .then(items => { if (!controller.signal.aborted) setTransfers(items); })
      .catch((e: unknown) => { if (!controller.signal.aborted) setError(msg(e)); });
    return () => controller.abort();
  }, [locationId, revision, request]);
  useEffect(() => {
    if (!selectedId || !locationId) { setSelected(null); setMovements([]); setUnits([]); return; }
    const controller = new AbortController();
    void Promise.all([
      request<Product>(`/api/v1/inventory/products/${encodeURIComponent(selectedId)}?${locationQuery}`, { signal: controller.signal }),
      request<Movement[]>(`/api/v1/inventory/movements?${locationQuery}&product_id=${encodeURIComponent(selectedId)}`, { signal: controller.signal }),
      request<Unit[]>(`/api/v1/inventory/units?${locationQuery}&product_id=${encodeURIComponent(selectedId)}`, { signal: controller.signal }),
    ]).then(([product, history, serialUnits]) => { if (!controller.signal.aborted) { setSelected(product); setMovements(history); setUnits(serialUnits); } })
      .catch((e: unknown) => { if (!controller.signal.aborted) { setSelected(null); setMovements([]); setUnits([]); setError(msg(e)); } });
    return () => controller.abort();
  }, [selectedId, locationId, locationQuery, revision, request]);
  const discard = () => !(draft || binDraft || operation || barcode || transferDraft) || window.confirm('Discard unsaved changes?');
  function clearStockForm() {
    setOperation(null); setQuantity(''); setCost(''); setReason(''); setBinId(''); setSerial('');
  }
  function clearBarcode() { setEditingBarcodeId(''); setBarcode(''); }
  function select(id: string) {
    if (busy || !discard()) return;
    setDraft(null); setBinDraft(null); clearStockForm(); setSelectedId(id); setSelected(null); clearBarcode(); setError(''); setNotice('');
  }
  async function act(action: () => Promise<void>, success: string) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); setRevision(value => value + 1); setNotice(success); } catch (e) { setError(msg(e)); } finally { setBusy(false); }
  }
  async function saveProduct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!draft || !locationId) return;
    await act(async () => {
      const { product_type, ...fields } = draft;
      const body = { ...fields, sku: draft.sku.trim(), name: draft.name.trim(), ...(selectedId ? {} : { product_type }) };
      const result = await request<Product>(selectedId ? `/api/v1/inventory/products/${encodeURIComponent(selectedId)}` : '/api/v1/inventory/products', json(selectedId ? 'PUT' : 'POST', body));
      setDraft(null); setSelectedId(result.id); setSelected(result);
    }, 'Product saved.');
  }
  async function saveBin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!binDraft || !locationId) return;
    await act(async () => { await request(binDraft.id ? `/api/v1/inventory/bins/${encodeURIComponent(binDraft.id)}` : `/api/v1/inventory/bins?${locationQuery}`, json(binDraft.id ? 'PUT' : 'POST', { ...(binDraft.id ? {} : { location_id: locationId }), code: binDraft.code.trim(), name: binDraft.name.trim() })); setBinDraft(null); }, 'Bin saved.');
  }
  async function saveStock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected || !locationId || !operation) return;
    await act(async () => {
      const common = { location_id: locationId, product_id: selected.id, bin_id: binId || null, ...(reason.trim() ? { reason: reason.trim() } : {}) };
      const isSerial = selected.product_type === 'part_serialized';
      const body = isSerial ? { ...common, serial_number: serial.trim(), unit_cost: cost } : { ...common, quantity, ...(cost ? { unit_cost: cost } : {}) };
      await request(`/api/v1/inventory/${isSerial ? 'units' : operation}`, json('POST', body)); clearStockForm();
    }, operation === 'receipts' ? 'Stock received.' : 'Stock adjusted.');
  }
  async function resolveScan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!scan.trim() || !locationId || busy || !discard()) return;
    await act(async () => {
      const result = await request<Product>(`/api/v1/inventory/barcodes/resolve?${locationQuery}&barcode=${encodeURIComponent(scan.trim())}`);
      setSelectedId(result.id); setSelected(result); setDraft(null); setBinDraft(null); clearStockForm(); clearBarcode(); setScan('');
    }, 'Barcode found.');
  }
  function openTransfer() {
    if (busy || !discard()) return;
    setTransferDraft({ to_location_id: '', note: '', lines: [] }); setTransferProductId(''); setTransferQuantity('1'); setError(''); setNotice('');
  }
  function addTransferLine() {
    if (!transferDraft || !transferProductId || !transferQuantity.trim()) return;
    if (transferDraft.lines.some(line => line.product_id === transferProductId)) { setError('Each product can appear only once on a transfer.'); return; }
    if (products.find(product => product.id === transferProductId)?.product_type === 'part_serialized' && !Number.isInteger(Number(transferQuantity))) {
      setError('Serialized transfers need a whole quantity.'); return;
    }
    setTransferDraft({ ...transferDraft, lines: [...transferDraft.lines, { product_id: transferProductId, quantity: transferQuantity.trim() }] });
    setTransferProductId(''); setTransferQuantity('1'); setError('');
  }
  async function saveTransfer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!locationId || !transferDraft || !transferDraft.to_location_id || !transferDraft.lines.length) return;
    await act(async () => {
      await request('/api/v1/transfers', json('POST', {
        from_location_id: locationId, to_location_id: transferDraft.to_location_id,
        ...(transferDraft.note.trim() ? { note: transferDraft.note.trim() } : {}), lines: transferDraft.lines,
      }));
      setTransferDraft(null);
    }, 'Transfer requested.');
  }
  async function transferAction(id: string, action: 'send' | 'cancel') {
    if (action === 'cancel' && !window.confirm('Cancel this transfer request?')) return;
    await act(async () => { await request(`/api/v1/transfers/${encodeURIComponent(id)}/${action}`, json('POST')); }, action === 'send' ? 'Transfer sent.' : 'Transfer cancelled.');
  }
  async function receiveTransfer(id: string) {
    await act(async () => {
      await request(`/api/v1/transfers/${encodeURIComponent(id)}/receive`, json('POST', receiveBinId ? { bin_id: receiveBinId } : {}));
      setReceiveBinId('');
    }, 'Transfer received.');
  }
  async function toggleTransfer(id: string) {
    if (busy) return;
    if (openTransferId === id) { setOpenTransferId(''); return; }
    try {
      const detail = await request<Transfer>(`/api/v1/transfers/${encodeURIComponent(id)}`);
      setOpenTransferId(id); setTransfers(current => current.map(item => item.id === id ? { ...item, ...detail } : item));
    } catch (e) { setError(msg(e)); }
  }
  const productName = (productId: string) => { const item = products.find(product => product.id === productId); return item ? `${item.name} (${item.sku})` : productId; };
  const transferProductIsSerialized = products.find(product => product.id === transferProductId)?.product_type === 'part_serialized';
  function totals(id: string) {
    const sums = stock.filter(item => item.product_id === id).reduce((sum, item) => ({ onHand: sum.onHand + thousandths(item.quantity_on_hand), reserved: sum.reserved + thousandths(item.reserved), available: sum.available + thousandths(item.available) }), { onHand: 0n, reserved: 0n, available: 0n });
    return { onHand: formatQuantity(sums.onHand), reserved: formatQuantity(sums.reserved), available: formatQuantity(sums.available) };
  }
  const binName = (id: string | null) => id ? bins.find(bin => bin.id === id)?.code ?? id : 'No bin';
  if (!locationId) return <main className="page"><h1>Inventory</h1><p>Choose an active location to view inventory.</p></main>;
  return <main className="page"><div className="page-heading"><p className="eyebrow">Stock</p><h1>Inventory</h1><p>Find products, manage bins, and track stock at this location.</p></div>
    {error && <p className="alert error" role="alert">{error}</p>}{notice && <p className="alert" role="status">{notice}</p>}
    <div className="layout customer-layout"><section className="panel"><div className="section-heading"><h2>Products</h2>{canCatalogWrite && <button type="button" disabled={busy} onClick={() => { if (!discard()) return; setSelectedId(''); setSelected(null); setBinDraft(null); clearStockForm(); clearBarcode(); setDraft({ ...emptyProduct }); setError(''); }}>Add product</button>}</div>
      <div className="location-form"><label className="field">Search<input type="search" value={search} maxLength={200} onChange={event => setSearch(event.target.value)} placeholder="Search products" /></label>
      <form onSubmit={event => void resolveScan(event)} className="scan-form"><label className="field">Scan or enter barcode<input value={scan} onChange={event => setScan(event.target.value)} autoComplete="off" /></label><button disabled={busy || !scan.trim()}>Find</button></form></div>
      {loading && <p role="status">Loading inventory…</p>}{!loading && !products.length && <p>No products found.</p>}
      <ul className="location-list">{products.map(product => { const t = totals(product.id); return <li key={product.id}><div><button type="button" disabled={busy} className="text-button customer-name" aria-pressed={selectedId === product.id} onClick={() => select(product.id)}>{product.name}</button><p>{product.sku} · {types[product.product_type]}</p><p>On hand: {t.onHand} · Reserved: {t.reserved} · Available: {t.available}</p></div></li>; })}</ul>
      <div className="section-heading"><h2>Bins</h2>{canWrite && <button type="button" className="secondary" disabled={busy} onClick={() => { if (!discard()) return; setDraft(null); clearStockForm(); clearBarcode(); setBinDraft({ id: '', code: '', name: '' }); }}>Add bin</button>}</div>
      {!bins.length && <p>No bins at this location.</p>}<ul className="location-list">{bins.map(bin => <li key={bin.id}><div><strong>{bin.code}</strong><p>{bin.name}</p></div>{canWrite && <div className="row-actions"><button type="button" className="text-button" disabled={busy} onClick={() => { if (!discard()) return; setDraft(null); clearStockForm(); clearBarcode(); setBinDraft({ id: bin.id, code: bin.code, name: bin.name ?? '' }); }}>Edit</button><button type="button" className="text-button" disabled={busy} onClick={() => { if (!discard() || !window.confirm(`Archive bin ${bin.code}?`)) return; void act(async () => { await request(`/api/v1/inventory/bins/${encodeURIComponent(bin.id)}?${locationQuery}`, json('DELETE')); setBinDraft(null); }, 'Bin archived.'); }}>Archive</button></div>}</li>)}</ul>
      {binDraft && <form className="location-form" onSubmit={event => void saveBin(event)}><h3>{binDraft.id ? 'Edit bin' : 'Add bin'}</h3><fieldset disabled={busy} style={{ display: 'contents' }}><label className="field">Code<input required value={binDraft.code} onChange={event => setBinDraft({ ...binDraft, code: event.target.value })} /></label><label className="field">Name<input required value={binDraft.name} onChange={event => setBinDraft({ ...binDraft, name: event.target.value })} /></label></fieldset><div className="row-actions"><button disabled={busy}>Save bin</button><button type="button" className="secondary" disabled={busy} onClick={() => { if (discard()) setBinDraft(null); }}>Cancel</button></div></form>}
    </section><section className="panel">
      {draft && <form className="location-form" onSubmit={event => void saveProduct(event)}><h2>{selectedId ? 'Edit product' : 'Add product'}</h2><p>Products and barcodes are shared across all locations.</p><fieldset disabled={busy} style={{ display: 'contents' }}><label className="field">SKU<input required maxLength={200} value={draft.sku} onChange={event => setDraft({ ...draft, sku: event.target.value })} /></label><label className="field">Name<input required maxLength={200} value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></label><label className="field">Type<select value={draft.product_type} disabled={!!selectedId} onChange={event => setDraft({ ...draft, product_type: event.target.value as ProductType })}>{Object.entries(types).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label><label className="field">Sale price<input type="number" min="0" step="0.01" required value={draft.default_sale_price} onChange={event => setDraft({ ...draft, default_sale_price: event.target.value })} /></label><label className="field">Default cost<input type="number" min="0" step="0.0001" required value={draft.default_cost} onChange={event => setDraft({ ...draft, default_cost: event.target.value })} /></label></fieldset><div className="row-actions"><button disabled={busy}>Save product</button><button type="button" className="secondary" disabled={busy} onClick={() => { if (discard()) setDraft(null); }}>Cancel</button></div></form>}
      {!draft && !selected && <p>Select a product to see its details.</p>}
      {!draft && selected && <><div className="section-heading"><div><p className="eyebrow">{selected.sku}</p><h2>{selected.name}</h2></div>{canCatalogWrite && <div className="row-actions"><button type="button" className="text-button" disabled={busy} onClick={() => { if (!discard()) return; clearStockForm(); clearBarcode(); setBinDraft(null); setDraft({ sku: selected.sku, name: selected.name, product_type: selected.product_type, default_sale_price: String(selected.default_sale_price), default_cost: String(selected.default_cost) }); }}>Edit</button><button type="button" className="text-button" disabled={busy} onClick={() => { if (!discard() || !window.confirm(`Archive ${selected.name} for all locations?`)) return; void act(async () => { await request(`/api/v1/inventory/products/${encodeURIComponent(selected.id)}?${locationQuery}`, json('DELETE')); setSelectedId(''); setSelected(null); clearStockForm(); clearBarcode(); }, 'Product archived.'); }}>Archive</button></div>}</div>
        <dl className="customer-details"><dt>Type</dt><dd>{types[selected.product_type]}</dd><dt>Sale price</dt><dd>{selected.default_sale_price}</dd><dt>Default cost</dt><dd>{selected.default_cost}</dd></dl>
        <h3>Barcodes</h3><p>Barcodes are shared across all locations.</p>{!selected.barcodes?.length && <p>No barcodes.</p>}<ul className="location-list">{selected.barcodes?.map(item => <li key={item.id}><span>{item.barcode}</span>{canCatalogWrite && <div className="row-actions"><button type="button" className="text-button" disabled={busy} onClick={() => { if (!discard()) return; clearStockForm(); setBinDraft(null); setEditingBarcodeId(item.id); setBarcode(item.barcode); }}>Edit</button><button type="button" className="text-button" disabled={busy} onClick={() => { if (discard() && window.confirm('Remove this barcode from all locations?')) void act(async () => { await request(`/api/v1/inventory/barcodes/${encodeURIComponent(item.id)}?${locationQuery}`, json('DELETE')); if (editingBarcodeId === item.id) { setEditingBarcodeId(''); setBarcode(''); } }, 'Barcode removed.'); }}>Remove</button></div>}</li>)}</ul>
        {canCatalogWrite && <form className="scan-form" onSubmit={event => { event.preventDefault(); void act(async () => { await request(editingBarcodeId ? `/api/v1/inventory/barcodes/${encodeURIComponent(editingBarcodeId)}` : `/api/v1/inventory/products/${encodeURIComponent(selected.id)}/barcodes`, json(editingBarcodeId ? 'PUT' : 'POST', { barcode: barcode.trim() })); setBarcode(''); setEditingBarcodeId(''); }, 'Barcode saved.'); }}><label className="field">{editingBarcodeId ? 'Edit barcode' : 'Add barcode'}<input value={barcode} disabled={busy || !!operation || !!binDraft} onChange={event => setBarcode(event.target.value)} required /></label><button disabled={busy || !!operation || !!binDraft || !barcode.trim()}>{editingBarcodeId ? 'Save' : 'Add'}</button>{editingBarcodeId && <button type="button" className="secondary" disabled={busy} onClick={() => { setBarcode(''); setEditingBarcodeId(''); }}>Cancel</button>}</form>}
        <h3>Stock by bin</h3>{stock.filter(item => item.product_id === selected.id).length ? <div className="table-wrap"><table><thead><tr><th>Bin</th><th>On hand</th><th>Reserved</th><th>Available</th></tr></thead><tbody>{stock.filter(item => item.product_id === selected.id).map(item => <tr key={item.bin_id ?? 'none'}><td>{binName(item.bin_id)}</td><td>{item.quantity_on_hand}</td><td>{item.reserved}</td><td>{item.available}</td></tr>)}</tbody></table></div> : <p>No stock at this location.</p>}
        {canAdjust && (selected.product_type === 'part_bulk' || selected.product_type === 'part_serialized') && <div className="row-actions"><button type="button" className="secondary" disabled={busy} onClick={() => { if (!discard()) return; setBinDraft(null); clearBarcode(); clearStockForm(); setCost(String(selected.default_cost)); setOperation('receipts'); }}>Receive stock</button>{selected.product_type === 'part_bulk' && <button type="button" className="secondary" disabled={busy} onClick={() => { if (!discard()) return; setBinDraft(null); clearBarcode(); clearStockForm(); setOperation('adjustments'); }}>Adjust stock</button>}</div>}
        {operation && <form className="location-form asset-form" onSubmit={event => void saveStock(event)}><h3>{operation === 'receipts' ? 'Receive stock' : 'Adjust stock'}</h3><fieldset disabled={busy} style={{ display: 'contents' }}><label className="field">Bin<select value={binId} onChange={event => setBinId(event.target.value)}><option value="">No bin</option>{bins.filter(bin => bin.is_active !== false).map(bin => <option key={bin.id} value={bin.id}>{bin.code} {bin.name}</option>)}</select></label>{selected.product_type === 'part_bulk' && <label className="field">{operation === 'receipts' ? 'Quantity received' : 'Quantity change (use a minus sign to remove)'}<input type="number" step="0.001" required value={quantity} onChange={event => setQuantity(event.target.value)} /></label>}{operation === 'receipts' && <label className="field">Unit cost<input type="number" min="0" step="0.0001" required={selected.product_type === 'part_serialized'} value={cost} onChange={event => setCost(event.target.value)} /></label>}{selected.product_type === 'part_serialized' && <label className="field">Serial number<input required value={serial} onChange={event => setSerial(event.target.value)} /></label>}<label className="field">Reason<input value={reason} onChange={event => setReason(event.target.value)} /></label></fieldset><div className="row-actions"><button disabled={busy}>Save</button><button type="button" className="secondary" disabled={busy} onClick={() => { if (discard()) clearStockForm(); }}>Cancel</button></div></form>}
        {selected.product_type === 'part_serialized' && <><h3>Serialized units</h3>{units.length ? <ul className="location-list">{units.map(unit => <li key={unit.id}><span>{unit.serial_number} · {unit.status} · {binName(unit.bin_id)}</span>{canAdjust && unit.status !== 'reserved' && <label className="compact-field">Change status<select disabled={busy} value={unit.status} onChange={event => { const status = event.target.value; void act(async () => { await request(`/api/v1/inventory/units/${encodeURIComponent(unit.id)}/status`, json('PUT', { status })); }, 'Unit status saved.'); }}>{['in_stock', 'sold', 'defective', 'quarantine', 'in_transit', 'returned'].map(value => <option key={value} value={value}>{value.replaceAll('_', ' ')}</option>)}</select></label>}</li>)}</ul> : <p>No serialized units.</p>}</>}
        <h3>Stock movements</h3>{movements.length ? <div className="table-wrap"><table><thead><tr><th>Date</th><th>Type</th><th>Bin</th><th>Change</th><th>Reason</th></tr></thead><tbody>{movements.map(item => <tr key={item.id}><td>{new Date(item.created_at).toLocaleString()}</td><td>{item.movement_type}</td><td>{binName(item.bin_id)}</td><td>{item.quantity_delta}</td><td>{item.reason || '—'}</td></tr>)}</tbody></table></div> : <p>No stock movements.</p>}
      </>}
    </section></div>
    <section className="panel" aria-label="Location transfers">
      <div className="section-heading"><div><h2>Location transfers</h2><p>Move bulk or serialized stock between locations. Requested transfers do not change stock until sent.</p></div>{canWrite && <button type="button" disabled={busy} onClick={openTransfer}>New transfer</button>}</div>
      {transferDraft && <form className="location-form" onSubmit={event => void saveTransfer(event)}><h3>New transfer</h3>
        <fieldset disabled={busy} style={{ display: 'contents' }}>
          <label className="field">Destination location<select required value={transferDraft.to_location_id} onChange={event => setTransferDraft({ ...transferDraft, to_location_id: event.target.value })}><option value="">Choose a location</option>{locations.filter(item => item.is_active && item.id !== locationId).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <label className="field">Note<input maxLength={2000} value={transferDraft.note} onChange={event => setTransferDraft({ ...transferDraft, note: event.target.value })} /></label>
          <label className="field">Product<select value={transferProductId} onChange={event => setTransferProductId(event.target.value)}><option value="">Choose a product</option>{products.filter(product => product.product_type === 'part_bulk' || product.product_type === 'part_serialized').map(product => <option key={product.id} value={product.id}>{product.name} ({product.sku})</option>)}</select></label>
          <label className="field">Quantity<input type="number" min={transferProductIsSerialized ? '1' : '0.001'} step={transferProductIsSerialized ? '1' : '0.001'} value={transferQuantity} onChange={event => setTransferQuantity(event.target.value)} /></label>
        </fieldset>
        <ul className="location-list">{transferDraft.lines.map((line, index) => <li key={`${line.product_id}-${index}`}><span>{productName(line.product_id)} · {line.quantity}</span><button type="button" className="text-button" disabled={busy} onClick={() => setTransferDraft({ ...transferDraft, lines: transferDraft.lines.filter((_, position) => position !== index) })}>Remove</button></li>)}</ul>
        <div className="row-actions"><button type="button" className="secondary" disabled={busy || !transferProductId || !transferQuantity.trim()} onClick={addTransferLine}>Add line</button><button disabled={busy || !transferDraft.to_location_id || !transferDraft.lines.length}>Request transfer</button><button type="button" className="secondary" disabled={busy} onClick={() => setTransferDraft(null)}>Cancel</button></div>
        <p>Serialized transfers choose available in-stock units oldest first when sent and keep each unit's cost. Sending deducts source stock; receiving adds it at cost.</p>
      </form>}
      {!transfers.length ? <p>No transfers involve this location.</p> : <ul className="location-list">{transfers.map(transfer => <li key={transfer.id}><div>
        <button type="button" className="text-button customer-name" disabled={busy} aria-pressed={openTransferId === transfer.id} onClick={() => void toggleTransfer(transfer.id)}>{transfer.from_location_name} → {transfer.to_location_name}</button>
        <p>{transfer.status.replaceAll('_', ' ')} · {transfer.line_count} line{transfer.line_count === 1 ? '' : 's'} · requested {new Date(transfer.requested_at).toLocaleString()}</p>
        {transfer.note && <p>{transfer.note}</p>}
        {openTransferId === transfer.id && transfer.lines && <div className="table-wrap"><table><thead><tr><th>Product</th><th>Quantity</th><th>Dispatched unit cost</th><th>Serial numbers</th></tr></thead><tbody>{transfer.lines.map(line => <tr key={line.id}><td>{line.product_name} ({line.product_sku})</td><td>{line.quantity}</td><td>{line.dispatched_unit_cost ?? '—'}</td><td>{line.serial_numbers?.length ? line.serial_numbers.join(', ') : '—'}</td></tr>)}</tbody></table></div>}
        {openTransferId === transfer.id && transfer.events && <p>History: {transfer.events.map(event => `${event.event_type.replaceAll('_', ' ')}${event.actor_name ? ` by ${event.actor_name}` : ''}`).join(' · ')}</p>}
      </div>{canWrite && transfer.status === 'requested' && transfer.from_location_id === locationId && <div className="row-actions"><button type="button" disabled={busy} onClick={() => void transferAction(transfer.id, 'send')}>Send</button><button type="button" className="secondary" disabled={busy} onClick={() => void transferAction(transfer.id, 'cancel')}>Cancel</button></div>}
      {canWrite && transfer.status === 'in_transit' && transfer.to_location_id === locationId && <div className="row-actions"><label className="compact-field">Destination bin<select value={receiveBinId} onChange={event => setReceiveBinId(event.target.value)}><option value="">No bin</option>{bins.map(bin => <option key={bin.id} value={bin.id}>{bin.code} {bin.name}</option>)}</select></label><button type="button" disabled={busy} onClick={() => void receiveTransfer(transfer.id)}>Receive</button></div>}
      </li>)}</ul>}
      <p>Transfers move bulk and serialized stock. Requesting a transfer does not move stock; sending deducts source stock and receiving adds it to the destination. Serialized transfers choose available in-stock units oldest first when sent.</p>
    </section></main>;
}
