import { useEffect, useState, type FormEvent } from 'react';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type Tab = 'vendors' | 'reorder' | 'purchase-orders' | 'receiving';
type Vendor = {
  id: string; name: string; contact_name: string | null; email: string | null; phone: string | null; notes: string | null; product_count: number;
};
type VendorDraft = { id: string | null; name: string; contact_name: string; email: string; phone: string; notes: string };
type VendorProduct = {
  id: string; vendor_id: string; product_id: string; vendor_sku: string | null; unit_cost: string; lead_time_days: number;
  min_qty: string | null; max_qty: string | null; is_preferred: boolean; product_sku: string; product_name: string; product_type: string;
};
type VendorProductDraft = {
  id: string; product_id: string; vendor_sku: string; unit_cost: string; lead_time_days: string;
  min_qty: string; max_qty: string; is_preferred: boolean;
};
type ReorderItem = {
  product_id: string; vendor_id: string; vendor_sku: string | null; unit_cost: string; lead_time_days: number;
  min_qty: string; max_qty: string; vendor_name: string; sku: string; product_name: string; product_type: string;
  on_hand: string; suggested_quantity: string;
};
type PoSummary = {
  id: string; vendor_id: string; vendor_name: string; number: string; status: string; notes: string | null;
  subtotal: string; total: string; ordered_at: string | null; expected_at: string | null; received_at: string | null;
  cancelled_at: string | null; line_count: number; created_at: string;
};
type PoLine = {
  id: string; product_id: string; description: string; vendor_sku: string | null; quantity_ordered: string;
  quantity_received: string; quantity_damaged: string; quantity_quarantine: string; quantity_open: string; unit_cost: string; bin_id: string | null;
};
type ReceiptLine = {
  id: string; goods_receipt_id: string; product_id: string; disposition: string; quantity: string; unit_cost: string;
  bin_id: string | null; serial_number: string | null;
};
type Receipt = { id: string; number: string; notes: string | null; created_at: string; lines: ReceiptLine[] };
type PoDetail = PoSummary & { lines: PoLine[]; receipts: Receipt[] };
type Product = { id: string; name: string; sku: string; product_type: string };
type Bin = { id: string; code: string; name: string | null };
type PoLineDraft = { product_id: string; quantity: string; unit_cost: string; bin_id: string; description: string };
type ReceiveOverride = Partial<{ disposition: string; quantity: string; bin_id: string; serial_number: string }>;
type LookupResult = {
  purchase_order_id: string; po_number: string; status: string; vendor_id: string; vendor_name: string; po_line_id: string;
  product_id: string; description: string; vendor_sku: string | null; unit_cost: string; bin_id: string | null; quantity_open: string;
};
type SupplierAdapter = { id: string; vendor_id: string; adapter_type: string; endpoint_url: string; is_enabled: boolean; note: string | null };
type SupplierAdapterEnvelope = { location_id: string; vendor_id: string; adapter: SupplierAdapter | null; notes: string[] };
type SupplierQuote = {
  id: string; vendor_id: string; product_id: string; product_sku: string; product_name: string;
  unit_cost: string; available_quantity: string | null; currency: string | null; source: string; fetched_at: string;
};
type AdapterDraft = { endpoint_url: string; is_enabled: boolean; note: string };

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const msg = (error: unknown) => error instanceof Error ? error.message : 'Request failed.';
const emptyVendor = (): VendorDraft => ({ id: null, name: '', contact_name: '', email: '', phone: '', notes: '' });
const emptyVendorProduct = (): VendorProductDraft => ({ id: '', product_id: '', vendor_sku: '', unit_cost: '', lead_time_days: '0', min_qty: '', max_qty: '', is_preferred: false });
const emptyPoLine = (): PoLineDraft => ({ product_id: '', quantity: '1', unit_cost: '', bin_id: '', description: '' });
const blank = (value: string) => value.trim() || null;
const stocked = (product: Product) => product.product_type === 'part_bulk' || product.product_type === 'part_serialized';

export function Procurement({ locationId, canWrite, canReceive, isGlobal, request, onDraftChange, onBusyChange }: {
  locationId: string | null; canWrite: boolean; canReceive: boolean; isGlobal: boolean;
  request: Request; onDraftChange: (draft: boolean) => void; onBusyChange: (busy: boolean) => void;
}) {
  const [tab, setTab] = useState<Tab>('vendors');
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [reorder, setReorder] = useState<ReorderItem[]>([]);
  const [purchaseOrders, setPurchaseOrders] = useState<PoSummary[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [bins, setBins] = useState<Bin[]>([]);
  const [selectedVendorId, setSelectedVendorId] = useState('');
  const [vendorProducts, setVendorProducts] = useState<VendorProduct[]>([]);
  const [vendorDraft, setVendorDraft] = useState<VendorDraft | null>(null);
  const [vendorProductDraft, setVendorProductDraft] = useState<VendorProductDraft | null>(null);
  const [selectedReorder, setSelectedReorder] = useState<string[]>([]);
  const [selectedPoId, setSelectedPoId] = useState('');
  const [selectedPo, setSelectedPo] = useState<PoDetail | null>(null);
  const [poDraft, setPoDraft] = useState<{ vendor_id: string; notes: string } | null>(null);
  const [poLineDraft, setPoLineDraft] = useState<PoLineDraft>(emptyPoLine);
  const [poLines, setPoLines] = useState<PoLineDraft[]>([]);
  const [receiveDrafts, setReceiveDrafts] = useState<Record<string, ReceiveOverride>>({});
  const [barcode, setBarcode] = useState('');
  const [lookupResults, setLookupResults] = useState<LookupResult[] | null>(null);
  const [adapter, setAdapter] = useState<SupplierAdapterEnvelope | null>(null);
  const [adapterDraft, setAdapterDraft] = useState<AdapterDraft | null>(null);
  const [quotes, setQuotes] = useState<SupplierQuote[]>([]);
  const [quoteProductId, setQuoteProductId] = useState('');
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const locationQuery = `location_id=${encodeURIComponent(locationId ?? '')}`;
  const canManageVendors = canWrite && isGlobal;
  const stockedProducts = products.filter(stocked);
  const selectedVendor = vendors.find(vendor => vendor.id === selectedVendorId) ?? null;
  const hasDraft = !!vendorDraft || !!vendorProductDraft || !!adapterDraft || !!poDraft || poLines.length > 0 || Object.keys(receiveDrafts).length > 0;

  useEffect(() => { onDraftChange(hasDraft); }, [hasDraft, onDraftChange]);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  useEffect(() => () => { onDraftChange(false); onBusyChange(false); }, [onDraftChange, onBusyChange]);
  useEffect(() => {
    if (!locationId) return;
    const controller = new AbortController();
    setLoading(true);
    void Promise.all([
      request<Vendor[]>(`/api/v1/procurement/vendors?${locationQuery}`, { signal: controller.signal }),
      request<ReorderItem[]>(`/api/v1/procurement/reorder?${locationQuery}`, { signal: controller.signal }),
      request<PoSummary[]>(`/api/v1/procurement/purchase-orders?${locationQuery}`, { signal: controller.signal }),
      request<Product[]>(`/api/v1/inventory/products?${locationQuery}`, { signal: controller.signal }),
      request<Bin[]>(`/api/v1/inventory/bins?${locationQuery}`, { signal: controller.signal }),
    ]).then(([vendorList, reorderList, poList, productList, binList]) => {
      if (controller.signal.aborted) return;
      setVendors(vendorList); setReorder(reorderList); setPurchaseOrders(poList); setProducts(productList); setBins(binList);
    }).catch((e: unknown) => { if (!controller.signal.aborted) setError(msg(e)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [locationId, locationQuery, revision, request]);
  useEffect(() => {
    if (!locationId || !selectedVendorId) { setVendorProducts([]); return; }
    const controller = new AbortController();
    void request<VendorProduct[]>(`/api/v1/procurement/vendors/${encodeURIComponent(selectedVendorId)}/products?${locationQuery}`, { signal: controller.signal })
      .then(items => { if (!controller.signal.aborted) setVendorProducts(items); })
      .catch((e: unknown) => { if (!controller.signal.aborted) { setVendorProducts([]); setError(msg(e)); } });
    return () => controller.abort();
  }, [locationId, locationQuery, selectedVendorId, revision, request]);
  useEffect(() => {
    if (!locationId || !selectedVendorId) { setAdapter(null); setAdapterDraft(null); setQuotes([]); setQuoteProductId(''); return; }
    const controller = new AbortController();
    void Promise.all([
      request<SupplierAdapterEnvelope>(`/api/v1/procurement/vendors/${encodeURIComponent(selectedVendorId)}/supplier-adapter?${locationQuery}`, { signal: controller.signal }),
      request<SupplierQuote[]>(`/api/v1/procurement/supplier-quotes?${locationQuery}&vendor_id=${encodeURIComponent(selectedVendorId)}`, { signal: controller.signal }),
    ]).then(([adapterData, quoteList]) => {
      if (controller.signal.aborted) return;
      setAdapter(adapterData); setAdapterDraft(null); setQuotes(quoteList); setQuoteProductId('');
    }).catch((e: unknown) => {
      if (!controller.signal.aborted) { setAdapter(null); setQuotes([]); setError(msg(e)); }
    });
    return () => controller.abort();
  }, [locationId, locationQuery, selectedVendorId, revision, request]);
  useEffect(() => {
    if (!selectedPoId) { setSelectedPo(null); return; }
    const controller = new AbortController();
    void request<PoDetail>(`/api/v1/procurement/purchase-orders/${encodeURIComponent(selectedPoId)}`, { signal: controller.signal })
      .then(po => { if (!controller.signal.aborted) setSelectedPo(po); })
      .catch((e: unknown) => { if (!controller.signal.aborted) { setSelectedPo(null); setError(msg(e)); } });
    return () => controller.abort();
  }, [selectedPoId, revision, request]);

  const discard = () => !hasDraft || window.confirm('Discard unsaved changes?');
  const clearDrafts = () => {
    setVendorDraft(null); setVendorProductDraft(null); setAdapterDraft(null); setPoDraft(null); setPoLines([]); setPoLineDraft(emptyPoLine());
    setReceiveDrafts({}); setSelectedReorder([]); setBarcode(''); setLookupResults(null);
  };
  const binLabel = (binId: string | null) => { const bin = bins.find(item => item.id === binId); return bin ? `${bin.code}${bin.name ? ` ${bin.name}` : ''}` : 'No bin'; };
  const productName = (productId: string) => { const product = products.find(item => item.id === productId); return product ? `${product.name} (${product.sku})` : productId; };

  async function act(action: () => Promise<void>, success: string) {
    setBusy(true); setError(''); setNotice('');
    try { await action(); setRevision(value => value + 1); setNotice(success); } catch (e) { setError(msg(e)); } finally { setBusy(false); }
  }
  function selectTab(next: Tab) {
    if (next === tab) return;
    if (busy || !discard()) return;
    if (next !== tab) clearDrafts();
    setTab(next); setError(''); setNotice('');
  }
  function selectVendor(id: string) {
    if (busy || !discard()) return;
    setVendorDraft(null); setVendorProductDraft(null); setSelectedVendorId(id); setVendorProducts([]); setError(''); setNotice('');
  }
  function selectPo(id: string) {
    if (busy || !discard()) return;
    setPoDraft(null); setPoLines([]); setPoLineDraft(emptyPoLine()); setReceiveDrafts({});
    setSelectedPoId(id); setError(''); setNotice('');
  }
  function selectReorderTab() { selectTab('reorder'); }
  function openNewVendor() {
    if (busy || !discard()) return;
    setVendorProductDraft(null); setVendorDraft(emptyVendor()); setError(''); setNotice('');
  }
  function openNewVendorProduct() {
    if (busy || !discard()) return;
    setVendorDraft(null); setVendorProductDraft(emptyVendorProduct()); setError(''); setNotice('');
  }
  function openNewPo() {
    if (busy || !discard()) return;
    setSelectedPoId(''); setSelectedPo(null); setPoDraft({ vendor_id: '', notes: '' }); setPoLines([]); setPoLineDraft(emptyPoLine()); setError(''); setNotice('');
  }
  async function saveVendor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!locationId || !vendorDraft || !vendorDraft.name.trim()) return;
    const body = {
      name: vendorDraft.name.trim(), contact_name: blank(vendorDraft.contact_name), email: blank(vendorDraft.email),
      phone: blank(vendorDraft.phone), notes: blank(vendorDraft.notes),
    };
    await act(async () => {
      if (vendorDraft.id) {
        await request(`/api/v1/procurement/vendors/${encodeURIComponent(vendorDraft.id)}`, json('PUT', body));
      } else {
        const created = await request<Vendor>('/api/v1/procurement/vendors', json('POST', { location_id: locationId, ...body }));
        setSelectedVendorId(created.id); setVendorProducts([]);
      }
      setVendorDraft(null);
    }, 'Vendor saved.');
  }
  async function archiveVendor() {
    if (!selectedVendor || !window.confirm(`Archive ${selectedVendor.name}?`)) return;
    await act(async () => {
      await request(`/api/v1/procurement/vendors/${encodeURIComponent(selectedVendor.id)}`, json('DELETE'));
      setSelectedVendorId(''); setVendorDraft(null); setVendorProductDraft(null);
    }, 'Vendor archived.');
  }
  async function saveVendorProduct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!locationId || !selectedVendorId || !vendorProductDraft || !vendorProductDraft.unit_cost.trim()) return;
    if (!vendorProductDraft.id && !vendorProductDraft.product_id) return;
    const body = {
      vendor_sku: blank(vendorProductDraft.vendor_sku), unit_cost: vendorProductDraft.unit_cost.trim(),
      lead_time_days: Number(vendorProductDraft.lead_time_days || '0'), min_qty: blank(vendorProductDraft.min_qty),
      max_qty: blank(vendorProductDraft.max_qty), is_preferred: vendorProductDraft.is_preferred,
    };
    await act(async () => {
      if (vendorProductDraft.id) {
        await request(`/api/v1/procurement/vendor-products/${encodeURIComponent(vendorProductDraft.id)}`, json('PUT', body));
      } else {
        await request(`/api/v1/procurement/vendors/${encodeURIComponent(selectedVendorId)}/products`, json('POST', {
          location_id: locationId, product_id: vendorProductDraft.product_id, ...body,
        }));
      }
      setVendorProductDraft(null);
    }, 'Vendor product saved.');
  }
  async function toggleVendorProductPreferred(item: VendorProduct) {
    await act(async () => {
      await request(`/api/v1/procurement/vendor-products/${encodeURIComponent(item.id)}`, json('PUT', { is_preferred: !item.is_preferred }));
    }, item.is_preferred ? 'Preferred vendor removed.' : 'Preferred vendor set.');
  }
  async function removeVendorProduct(item: VendorProduct) {
    if (!window.confirm(`Remove ${item.product_name} from this vendor?`)) return;
    await act(async () => {
      await request(`/api/v1/procurement/vendor-products/${encodeURIComponent(item.id)}`, json('DELETE'));
      if (vendorProductDraft?.id === item.id) setVendorProductDraft(null);
    }, 'Vendor product removed.');
  }
  function openAdapter() {
    if (!adapter) return;
    setAdapterDraft(adapter.adapter
      ? { endpoint_url: adapter.adapter.endpoint_url, is_enabled: adapter.adapter.is_enabled, note: adapter.adapter.note ?? '' }
      : { endpoint_url: '', is_enabled: true, note: '' });
    setError(''); setNotice('');
  }
  async function saveAdapter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!locationId || !selectedVendorId || !adapterDraft || !adapterDraft.endpoint_url.trim()) return;
    await act(async () => {
      await request(`/api/v1/procurement/vendors/${encodeURIComponent(selectedVendorId)}/supplier-adapter`, json('PUT', {
        location_id: locationId, endpoint_url: adapterDraft.endpoint_url.trim(), is_enabled: adapterDraft.is_enabled,
        ...(adapterDraft.note.trim() ? { note: adapterDraft.note.trim() } : {}),
      }));
      setAdapterDraft(null);
    }, 'Supplier adapter saved.');
  }
  async function refreshQuote() {
    if (!locationId || !selectedVendorId || !quoteProductId) return;
    await act(async () => {
      await request<SupplierQuote>(`/api/v1/procurement/vendors/${encodeURIComponent(selectedVendorId)}/supplier-quotes/refresh`, json('POST', {
        location_id: locationId, product_id: quoteProductId,
      }));
    }, 'Supplier quote fetched.');
  }
  async function createReorderOrders() {
    if (!locationId || !selectedReorder.length) return;
    const items = reorder.filter(item => selectedReorder.includes(item.product_id)).map(item => ({
      product_id: item.product_id, vendor_id: item.vendor_id, quantity: item.suggested_quantity,
    }));
    await act(async () => {
      const created = await request<PoDetail[]>('/api/v1/procurement/reorder/purchase-orders', json('POST', { location_id: locationId, items }));
      setSelectedReorder([]); setTab('purchase-orders');
      if (created[0]) { setSelectedPoId(created[0].id); setSelectedPo(created[0]); }
    }, 'Draft purchase orders created.');
  }
  function addPoLine() {
    if (!poDraft || !poLineDraft.product_id || !poLineDraft.quantity.trim()) return;
    setPoLines([...poLines, {
      product_id: poLineDraft.product_id, quantity: poLineDraft.quantity.trim(),
      unit_cost: poLineDraft.unit_cost.trim(), bin_id: poLineDraft.bin_id, description: poLineDraft.description.trim(),
    }]);
    setPoLineDraft({ ...emptyPoLine(), product_id: poLineDraft.product_id, bin_id: poLineDraft.bin_id });
  }
  async function createPo(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!locationId || !poDraft || !poDraft.vendor_id || !poLines.length) return;
    const lines = poLines.map(line => ({
      product_id: line.product_id, quantity: line.quantity,
      ...(line.unit_cost ? { unit_cost: line.unit_cost } : {}), ...(line.bin_id ? { bin_id: line.bin_id } : {}),
      ...(line.description ? { description: line.description } : {}),
    }));
    await act(async () => {
      const created = await request<PoDetail>('/api/v1/procurement/purchase-orders', json('POST', {
        location_id: locationId, vendor_id: poDraft.vendor_id, notes: blank(poDraft.notes), lines,
      }));
      setPoDraft(null); setPoLines([]); setPoLineDraft(emptyPoLine()); setTab('purchase-orders');
      setSelectedPoId(created.id); setSelectedPo(created);
    }, 'Purchase order created.');
  }
  async function poAction(action: 'order' | 'cancel') {
    if (!selectedPo || (action === 'cancel' && !window.confirm(`Cancel ${selectedPo.number}?`))) return;
    await act(async () => {
      const updated = await request<PoDetail>(`/api/v1/procurement/purchase-orders/${encodeURIComponent(selectedPo.id)}/${action}`, json('POST'));
      setSelectedPo(updated);
    }, action === 'order' ? 'Purchase order marked as ordered.' : 'Purchase order cancelled.');
  }
  function receiveDraftFor(line: PoLine) {
    const override = receiveDrafts[line.id] ?? {};
    return {
      disposition: override.disposition ?? 'good', quantity: override.quantity ?? line.quantity_open,
      bin_id: override.bin_id ?? (line.bin_id ?? ''), serial_number: override.serial_number ?? '',
    };
  }
  function updateReceiveDraft(lineId: string, field: keyof ReceiveOverride, value: string) {
    setReceiveDrafts(current => ({ ...current, [lineId]: { ...(current[lineId] ?? {}), [field]: value } }));
  }
  async function submitReceive(poId: string, line: PoLine) {
    const entry = receiveDraftFor(line);
    const product = products.find(item => item.id === line.product_id);
    const serialized = product?.product_type === 'part_serialized';
    const quantity = serialized ? '1' : entry.quantity.trim();
    if (!quantity) return;
    await act(async () => {
      await request(`/api/v1/procurement/purchase-orders/${encodeURIComponent(poId)}/receive`, json('POST', {
        lines: [{
          po_line_id: line.id, disposition: entry.disposition, quantity,
          ...(entry.bin_id ? { bin_id: entry.bin_id } : {}),
          ...(serialized && entry.serial_number.trim() ? { serial_number: entry.serial_number.trim() } : {}),
        }],
      }));
      setReceiveDrafts(current => {
        const next = { ...current }; delete next[line.id]; return next;
      });
    }, 'Stock received.');
  }
  async function runLookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!locationId || !barcode.trim()) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const results = await request<LookupResult[]>(`/api/v1/procurement/receiving/lookup?location_id=${encodeURIComponent(locationId)}&barcode=${encodeURIComponent(barcode.trim())}`);
      setLookupResults(results);
      if (!results.length) setNotice('No open purchase order lines match that barcode.');
    } catch (e) { setLookupResults(null); setError(msg(e)); } finally { setBusy(false); }
  }
  function openFromLookup(poId: string) {
    if (busy || !discard()) return;
    setReceiveDrafts({}); setPoDraft(null); setPoLines([]); setPoLineDraft(emptyPoLine());
    setSelectedPoId(poId); setTab('receiving'); setError(''); setNotice('');
  }
  function receiveLineReady(line: PoLine) {
    const entry = receiveDraftFor(line);
    const product = products.find(item => item.id === line.product_id);
    const bulk = product?.product_type === 'part_bulk';
    const serialized = product?.product_type === 'part_serialized';
    if (!entry.quantity.trim() || Number(entry.quantity) <= 0) return false;
    if (!serialized && Number(entry.quantity) > Number(line.quantity_open)) return false;
    if (entry.disposition === 'good' && bulk && !entry.bin_id) return false;
    if (serialized && !entry.serial_number.trim()) return false;
    return true;
  }

  if (!locationId) return <main className="page"><h1>Procurement</h1><p>Choose an active location to manage purchasing.</p></main>;
  const openPos = purchaseOrders.filter(po => po.status === 'ordered' || po.status === 'partial');
  return <main className="page"><div className="page-heading"><p className="eyebrow">Purchasing</p><h1>Procurement</h1><p>Manage vendors, reorder suggestions, purchase orders, and receiving at this location.</p></div>
    {error && <p className="alert error" role="alert">{error}</p>}{notice && <p className="alert" role="status">{notice}</p>}
    <div className="row-actions" role="tablist" aria-label="Procurement sections">
      <button type="button" role="tab" aria-selected={tab === 'vendors'} className={tab === 'vendors' ? '' : 'secondary'} onClick={() => selectTab('vendors')}>Vendors</button>
      <button type="button" role="tab" aria-selected={tab === 'reorder'} className={tab === 'reorder' ? '' : 'secondary'} onClick={selectReorderTab}>Reorder</button>
      <button type="button" role="tab" aria-selected={tab === 'purchase-orders'} className={tab === 'purchase-orders' ? '' : 'secondary'} onClick={() => selectTab('purchase-orders')}>Purchase orders</button>
      <button type="button" role="tab" aria-selected={tab === 'receiving'} className={tab === 'receiving' ? '' : 'secondary'} onClick={() => selectTab('receiving')}>Receiving</button>
    </div>
    {tab === 'vendors' && <div className="layout customer-layout"><section className="panel">
      <div className="section-heading"><h2>Vendors</h2>{canManageVendors && <button type="button" disabled={busy} onClick={openNewVendor}>New vendor</button>}</div>
      {loading && <p role="status">Loading vendors…</p>}
      {!loading && !vendors.length && <p>No vendors yet.</p>}
      <ul className="location-list">{vendors.map(vendor => <li key={vendor.id}><div>
        <button type="button" className="text-button customer-name" disabled={busy} aria-pressed={selectedVendorId === vendor.id} onClick={() => selectVendor(vendor.id)}>{vendor.name}</button>
        <p>{vendor.contact_name || 'No contact'} · {vendor.product_count} product{vendor.product_count === 1 ? '' : 's'}</p>
      </div></li>)}</ul>
      {vendorDraft && <form className="location-form" onSubmit={event => void saveVendor(event)}><h3>{vendorDraft.id ? 'Edit vendor' : 'New vendor'}</h3>
        <fieldset disabled={busy} style={{ display: 'contents' }}>
          <label className="field">Name<input required maxLength={200} value={vendorDraft.name} onChange={event => setVendorDraft({ ...vendorDraft, name: event.target.value })} /></label>
          <label className="field">Contact name<input maxLength={200} value={vendorDraft.contact_name} onChange={event => setVendorDraft({ ...vendorDraft, contact_name: event.target.value })} /></label>
          <label className="field">Email<input type="email" value={vendorDraft.email} onChange={event => setVendorDraft({ ...vendorDraft, email: event.target.value })} /></label>
          <label className="field">Phone<input value={vendorDraft.phone} onChange={event => setVendorDraft({ ...vendorDraft, phone: event.target.value })} /></label>
          <label className="field">Notes<textarea rows={2} maxLength={4000} value={vendorDraft.notes} onChange={event => setVendorDraft({ ...vendorDraft, notes: event.target.value })} /></label>
        </fieldset>
        <div className="row-actions"><button disabled={busy || !vendorDraft.name.trim()}>Save vendor</button><button type="button" className="secondary" disabled={busy} onClick={() => setVendorDraft(null)}>Cancel</button></div>
      </form>}
    </section><section className="panel">
      {!selectedVendor && !vendorDraft && <p>Select a vendor to see its products.</p>}
      {selectedVendor && <>
        <div className="section-heading"><div><p className="eyebrow">Vendor</p><h2>{selectedVendor.name}</h2></div>{canManageVendors && <div className="row-actions"><button type="button" className="secondary" disabled={busy} onClick={() => { if (discard()) { setVendorDraft({ id: selectedVendor.id, name: selectedVendor.name, contact_name: selectedVendor.contact_name ?? '', email: selectedVendor.email ?? '', phone: selectedVendor.phone ?? '', notes: selectedVendor.notes ?? '' }); setVendorProductDraft(null); setError(''); } }}>Edit</button><button type="button" className="secondary" disabled={busy} onClick={() => void archiveVendor()}>Archive</button></div>}</div>
        <dl className="customer-details">
          <dt>Contact</dt><dd>{selectedVendor.contact_name || '—'}</dd><dt>Email</dt><dd>{selectedVendor.email || '—'}</dd>
          <dt>Phone</dt><dd>{selectedVendor.phone || '—'}</dd><dt>Notes</dt><dd>{selectedVendor.notes || '—'}</dd>
        </dl>
        <div className="section-heading"><h3>Products</h3>{canManageVendors && <button type="button" disabled={busy} onClick={openNewVendorProduct}>Add product</button>}</div>
        {vendorProducts.length ? <div className="table-wrap"><table><thead><tr><th>Product</th><th>Vendor SKU</th><th>Cost</th><th>Lead time</th><th>Min / max</th><th>Preferred</th><th>Actions</th></tr></thead><tbody>{vendorProducts.map(item => <tr key={item.id}>
          <td>{item.product_name} ({item.product_sku})</td><td>{item.vendor_sku || '—'}</td><td>{item.unit_cost}</td><td>{item.lead_time_days} days</td><td>{item.min_qty ?? '—'} / {item.max_qty ?? '—'}</td><td>{item.is_preferred ? 'Yes' : 'No'}</td>
          <td>{canManageVendors ? <div className="row-actions"><button type="button" className="text-button" disabled={busy} onClick={() => { if (discard()) { setVendorDraft(null); setVendorProductDraft({ id: item.id, product_id: item.product_id, vendor_sku: item.vendor_sku ?? '', unit_cost: item.unit_cost, lead_time_days: String(item.lead_time_days), min_qty: item.min_qty ?? '', max_qty: item.max_qty ?? '', is_preferred: item.is_preferred }); setError(''); } }}>Edit</button><button type="button" className="text-button" disabled={busy} onClick={() => void toggleVendorProductPreferred(item)}>{item.is_preferred ? 'Unset preferred' : 'Set preferred'}</button><button type="button" className="text-button" disabled={busy} onClick={() => void removeVendorProduct(item)}>Remove</button></div> : '—'}</td>
        </tr>)}</tbody></table></div> : <p>No products linked to this vendor.</p>}
        {vendorProductDraft && <form className="location-form" onSubmit={event => void saveVendorProduct(event)}><h3>{vendorProductDraft.id ? 'Edit vendor product' : 'Add vendor product'}</h3>
          <fieldset disabled={busy} style={{ display: 'contents' }}>
            {!vendorProductDraft.id && <label className="field">Product<select required value={vendorProductDraft.product_id} onChange={event => setVendorProductDraft({ ...vendorProductDraft, product_id: event.target.value })}><option value="">Choose a stocked product</option>{stockedProducts.map(product => <option key={product.id} value={product.id}>{product.name} ({product.sku})</option>)}</select></label>}
            <label className="field">Vendor SKU<input value={vendorProductDraft.vendor_sku} onChange={event => setVendorProductDraft({ ...vendorProductDraft, vendor_sku: event.target.value })} /></label>
            <label className="field">Unit cost<input required type="number" min="0" step="0.0001" value={vendorProductDraft.unit_cost} onChange={event => setVendorProductDraft({ ...vendorProductDraft, unit_cost: event.target.value })} /></label>
            <label className="field">Lead time (days)<input type="number" min="0" max="3650" step="1" value={vendorProductDraft.lead_time_days} onChange={event => setVendorProductDraft({ ...vendorProductDraft, lead_time_days: event.target.value })} /></label>
            <label className="field">Min qty<input type="number" min="0" step="0.001" value={vendorProductDraft.min_qty} onChange={event => setVendorProductDraft({ ...vendorProductDraft, min_qty: event.target.value })} /></label>
            <label className="field">Max qty<input type="number" min="0" step="0.001" value={vendorProductDraft.max_qty} onChange={event => setVendorProductDraft({ ...vendorProductDraft, max_qty: event.target.value })} /></label>
            <label className="field">Preferred vendor<input type="checkbox" checked={vendorProductDraft.is_preferred} onChange={event => setVendorProductDraft({ ...vendorProductDraft, is_preferred: event.target.checked })} /></label>
          </fieldset>
          <div className="row-actions"><button disabled={busy || (!vendorProductDraft.id && !vendorProductDraft.product_id) || !vendorProductDraft.unit_cost.trim()}>Save product</button><button type="button" className="secondary" disabled={busy} onClick={() => setVendorProductDraft(null)}>Cancel</button></div>
        </form>}
        <div className="section-heading"><h3>Supplier adapter</h3>{canManageVendors && <button type="button" className="secondary" disabled={busy} onClick={openAdapter}>{adapter?.adapter ? 'Edit adapter' : 'Set up adapter'}</button>}</div>
        {adapter?.adapter ? <p>{adapter.adapter.adapter_type} · {adapter.adapter.endpoint_url} · {adapter.adapter.is_enabled ? 'Enabled' : 'Disabled'}{adapter.adapter.note ? ` · ${adapter.adapter.note}` : ''}</p> : <p>No supplier adapter is set up for this vendor.</p>}
        <p>Live price and stock checks use a generic HTTP JSON contract. Supplier-specific auth is not built unless it matches the contract.</p>
        {adapterDraft && <form className="location-form" onSubmit={event => void saveAdapter(event)}><h4>{adapter?.adapter ? 'Edit supplier adapter' : 'Set up supplier adapter'}</h4>
          <fieldset disabled={busy} style={{ display: 'contents' }}>
            <label className="field">Endpoint URL<input required type="url" maxLength={2000} placeholder="https://supplier.example/api/quote" value={adapterDraft.endpoint_url} onChange={event => setAdapterDraft({ ...adapterDraft, endpoint_url: event.target.value })} /></label>
            <label className="field">Note<input maxLength={4000} value={adapterDraft.note} onChange={event => setAdapterDraft({ ...adapterDraft, note: event.target.value })} /></label>
            <label className="field">Enabled<input type="checkbox" checked={adapterDraft.is_enabled} onChange={event => setAdapterDraft({ ...adapterDraft, is_enabled: event.target.checked })} /></label>
          </fieldset>
          <div className="row-actions"><button disabled={busy || !adapterDraft.endpoint_url.trim()}>Save adapter</button><button type="button" className="secondary" disabled={busy} onClick={() => setAdapterDraft(null)}>Cancel</button></div>
        </form>}
        {canManageVendors && adapter?.adapter && adapter.adapter.is_enabled && vendorProducts.length > 0 && <form className="scan-form" onSubmit={event => { event.preventDefault(); void refreshQuote(); }}>
          <label className="field">Refresh live quote for<select required value={quoteProductId} onChange={event => setQuoteProductId(event.target.value)}><option value="">Choose a linked product</option>{vendorProducts.map(item => <option key={item.product_id} value={item.product_id}>{item.product_name} ({item.product_sku})</option>)}</select></label>
          <button disabled={busy || !quoteProductId}>Refresh quote</button>
        </form>}
        <h4>Supplier quotes</h4>
        {quotes.length ? <div className="table-wrap"><table><thead><tr><th>Fetched</th><th>Product</th><th>Unit cost</th><th>Available</th><th>Currency</th></tr></thead><tbody>{quotes.map(quote => <tr key={quote.id}><td>{new Date(quote.fetched_at).toLocaleString()}</td><td>{quote.product_name} ({quote.product_sku})</td><td>{quote.unit_cost}</td><td>{quote.available_quantity ?? '—'}</td><td>{quote.currency || '—'}</td></tr>)}</tbody></table></div> : <p>No supplier quotes saved for this vendor.</p>}
      </>}
    </section></div>}
    {tab === 'reorder' && <div className="layout customer-layout"><section className="panel">
      <div className="section-heading"><h2>Reorder queue</h2>{canWrite && <button type="button" disabled={busy || !selectedReorder.length} onClick={() => void createReorderOrders()}>Create draft purchase orders ({selectedReorder.length})</button>}</div>
      {loading && <p role="status">Loading reorder queue…</p>}
      {!loading && !reorder.length && <p>No products are at or below their reorder minimum.</p>}
      {reorder.length ? <div className="table-wrap"><table><thead><tr><th></th><th>Product</th><th>Vendor</th><th>On hand</th><th>Min / max</th><th>Suggested</th><th>Cost</th><th>Lead time</th></tr></thead><tbody>{reorder.map(item => <tr key={item.product_id}>
        <td>{canWrite && <input type="checkbox" aria-label={`Select ${item.product_name}`} checked={selectedReorder.includes(item.product_id)} onChange={event => setSelectedReorder(event.target.checked ? [...selectedReorder, item.product_id] : selectedReorder.filter(id => id !== item.product_id))} />}</td>
        <td>{item.product_name} ({item.sku})</td><td>{item.vendor_name}{item.vendor_sku ? ` · ${item.vendor_sku}` : ''}</td><td>{item.on_hand}</td>
        <td>{item.min_qty} / {item.max_qty}</td><td>{item.suggested_quantity}</td><td>{item.unit_cost}</td><td>{item.lead_time_days} days</td>
      </tr>)}</tbody></table></div> : null}
    </section><section className="panel"><h2>How reorder works</h2><p>Suggestions use the preferred vendor for each product, then fall back by cost and lead time. Selected items create one draft purchase order per vendor.</p></section></div>}
    {tab === 'purchase-orders' && <div className="layout customer-layout"><section className="panel">
      <div className="section-heading"><h2>Purchase orders</h2>{canWrite && <button type="button" disabled={busy} onClick={openNewPo}>New purchase order</button>}</div>
      {loading && <p role="status">Loading purchase orders…</p>}
      {!loading && !purchaseOrders.length && <p>No purchase orders at this location.</p>}
      <ul className="location-list">{purchaseOrders.map(po => <li key={po.id}><div>
        <button type="button" className="text-button customer-name" disabled={busy} aria-pressed={selectedPoId === po.id} onClick={() => selectPo(po.id)}>{po.number} · {po.vendor_name}</button>
        <p>{po.status} · {po.line_count} line{po.line_count === 1 ? '' : 's'} · {po.total}</p>
      </div></li>)}</ul>
      {poDraft && <form className="location-form" onSubmit={event => void createPo(event)}><h3>New purchase order</h3>
        <fieldset disabled={busy} style={{ display: 'contents' }}>
          <label className="field">Vendor<select required value={poDraft.vendor_id} onChange={event => setPoDraft({ ...poDraft, vendor_id: event.target.value })}><option value="">Choose a vendor</option>{vendors.map(vendor => <option key={vendor.id} value={vendor.id}>{vendor.name}</option>)}</select></label>
          <label className="field">Notes<input maxLength={4000} value={poDraft.notes} onChange={event => setPoDraft({ ...poDraft, notes: event.target.value })} /></label>
        </fieldset>
        {poLines.length > 0 && <ul className="location-list">{poLines.map((line, index) => <li key={`${line.product_id}-${index}`}><span>{productName(line.product_id)} · {line.quantity}{line.unit_cost ? ` × ${line.unit_cost}` : ''}{line.bin_id ? ` · ${binLabel(line.bin_id)}` : ''}</span><button type="button" className="text-button" disabled={busy} onClick={() => setPoLines(poLines.filter((_, position) => position !== index))}>Remove</button></li>)}</ul>}
        <fieldset disabled={busy} style={{ display: 'contents' }}>
          <label className="field">Product<select value={poLineDraft.product_id} onChange={event => {
            const product = products.find(item => item.id === event.target.value);
            setPoLineDraft({ ...poLineDraft, product_id: event.target.value, ...(product?.product_type === 'part_serialized' ? { quantity: '1' } : {}) });
          }}><option value="">Choose a stocked product</option>{stockedProducts.map(product => <option key={product.id} value={product.id}>{product.name} ({product.sku})</option>)}</select></label>
          <label className="field">Quantity<input type="number" min="0.001" step="0.001" value={poLineDraft.quantity} onChange={event => setPoLineDraft({ ...poLineDraft, quantity: event.target.value })} /></label>
          <label className="field">Unit cost (optional)<input type="number" min="0" step="0.0001" placeholder="Vendor or default cost" value={poLineDraft.unit_cost} onChange={event => setPoLineDraft({ ...poLineDraft, unit_cost: event.target.value })} /></label>
          <label className="field">Bin (optional)<select value={poLineDraft.bin_id} onChange={event => setPoLineDraft({ ...poLineDraft, bin_id: event.target.value })}><option value="">No bin</option>{bins.map(bin => <option key={bin.id} value={bin.id}>{bin.code}{bin.name ? ` ${bin.name}` : ''}</option>)}</select></label>
          <label className="field">Description (optional)<input maxLength={200} placeholder="Product name" value={poLineDraft.description} onChange={event => setPoLineDraft({ ...poLineDraft, description: event.target.value })} /></label>
        </fieldset>
        <div className="row-actions"><button type="button" className="secondary" disabled={busy || !poLineDraft.product_id || !poLineDraft.quantity.trim()} onClick={addPoLine}>Add line</button><button disabled={busy || !poDraft.vendor_id || !poLines.length}>Create purchase order</button><button type="button" className="secondary" disabled={busy} onClick={() => { setPoDraft(null); setPoLines([]); setPoLineDraft(emptyPoLine()); }}>Cancel</button></div>
      </form>}
    </section><section className="panel">
      {!selectedPo && !poDraft && <p>Select a purchase order to see its lines and receipts.</p>}
      {selectedPo && <>
        <div className="section-heading"><div><p className="eyebrow">{selectedPo.number}</p><h2>{selectedPo.vendor_name}</h2></div><span className="scope">{selectedPo.status}</span></div>
        <dl className="customer-details">
          <dt>Total</dt><dd>{selectedPo.total}</dd><dt>Notes</dt><dd>{selectedPo.notes || '—'}</dd>
          <dt>Ordered</dt><dd>{selectedPo.ordered_at ? new Date(selectedPo.ordered_at).toLocaleString() : '—'}</dd>
          <dt>Expected</dt><dd>{selectedPo.expected_at ? new Date(selectedPo.expected_at).toLocaleString() : '—'}</dd>
          <dt>Received</dt><dd>{selectedPo.received_at ? new Date(selectedPo.received_at).toLocaleString() : '—'}</dd>
        </dl>
        <div className="row-actions">
          {canWrite && selectedPo.status === 'draft' && <button type="button" disabled={busy} onClick={() => void poAction('order')}>Mark ordered</button>}
          {canWrite && (selectedPo.status === 'draft' || selectedPo.status === 'ordered' || selectedPo.status === 'partial') && <button type="button" className="secondary" disabled={busy} onClick={() => void poAction('cancel')}>Cancel purchase order</button>}
        </div>
        <h3>Lines</h3>
        <div className="table-wrap"><table><thead><tr><th>Product</th><th>Ordered</th><th>Received</th><th>Damaged</th><th>Quarantine</th><th>Open</th><th>Unit cost</th><th>Bin</th></tr></thead><tbody>{selectedPo.lines.map(line => <tr key={line.id}>
          <td>{line.description}{line.vendor_sku ? ` · ${line.vendor_sku}` : ''}</td><td>{line.quantity_ordered}</td><td>{line.quantity_received}</td><td>{line.quantity_damaged}</td>
          <td>{line.quantity_quarantine}</td><td>{line.quantity_open}</td><td>{line.unit_cost}</td><td>{line.bin_id ? binLabel(line.bin_id) : '—'}</td>
        </tr>)}</tbody></table></div>
        <h3>Receipts</h3>
        {!selectedPo.receipts.length && <p>No receipts yet.</p>}
        {selectedPo.receipts.map(receipt => <div key={receipt.id}><h4>{receipt.number} · {new Date(receipt.created_at).toLocaleString()}</h4>
          {receipt.notes && <p>{receipt.notes}</p>}
          <div className="table-wrap"><table><thead><tr><th>Product</th><th>Disposition</th><th>Qty</th><th>Bin</th><th>Serial</th></tr></thead><tbody>{receipt.lines.map(line => <tr key={line.id}>
            <td>{productName(line.product_id)}</td><td>{line.disposition}</td><td>{line.quantity}</td><td>{line.bin_id ? binLabel(line.bin_id) : '—'}</td><td>{line.serial_number || '—'}</td>
          </tr>)}</tbody></table></div>
        </div>)}
      </>}
    </section></div>}
    {tab === 'receiving' && <div className="layout customer-layout"><section className="panel">
      <h2>Receiving</h2>
      {canReceive ? <>
        <form className="location-form" onSubmit={event => void runLookup(event)}><h3>Find by barcode</h3>
          <fieldset disabled={busy} style={{ display: 'contents' }}><label className="field">Product barcode<input required maxLength={200} value={barcode} onChange={event => setBarcode(event.target.value)} /></label></fieldset>
          <button disabled={busy || !barcode.trim()}>Look up barcode</button>
        </form>
        {lookupResults && <div><h3>Matching open lines</h3>{!lookupResults.length && <p>No open purchase order lines match that barcode.</p>}
          {lookupResults.length > 0 && <ul className="location-list">{lookupResults.map(result => <li key={result.po_line_id}><div>
            <button type="button" className="text-button customer-name" disabled={busy} onClick={() => openFromLookup(result.purchase_order_id)}>{result.po_number} · {result.vendor_name}</button>
            <p>{result.description} · open {result.quantity_open} · {result.status}</p>
          </div></li>)}</ul>}</div>}
        <h3>Open purchase orders</h3>
        {loading && <p role="status">Loading open purchase orders…</p>}
        {!loading && !openPos.length && <p>No ordered or partial purchase orders are open for receiving.</p>}
        <ul className="location-list">{openPos.map(po => <li key={po.id}><div>
          <button type="button" className="text-button customer-name" disabled={busy} aria-pressed={selectedPoId === po.id} onClick={() => selectPo(po.id)}>{po.number} · {po.vendor_name}</button>
          <p>{po.status} · {po.line_count} line{po.line_count === 1 ? '' : 's'} · {po.total}</p>
        </div></li>)}</ul>
      </> : <p>Your role can view purchasing but cannot receive stock.</p>}
    </section><section className="panel">
      {!selectedPo && <p>Select an open purchase order or look up a barcode to start receiving.</p>}
      {selectedPo && (selectedPo.status !== 'ordered' && selectedPo.status !== 'partial') && <p>{selectedPo.number} is {selectedPo.status}; only ordered or partial purchase orders can receive stock.</p>}
      {selectedPo && (selectedPo.status === 'ordered' || selectedPo.status === 'partial') && <>
        <div className="section-heading"><div><p className="eyebrow">{selectedPo.number}</p><h2>{selectedPo.vendor_name}</h2></div><span className="scope">{selectedPo.status}</span></div>
        {!canReceive && <p>Your role cannot receive stock.</p>}
        {canReceive && <>
          {!selectedPo.lines.some(line => Number(line.quantity_open) > 0) && <p>All lines on this purchase order are fully received.</p>}
          {selectedPo.lines.filter(line => Number(line.quantity_open) > 0).map(line => {
            const entry = receiveDraftFor(line);
            const product = products.find(item => item.id === line.product_id);
            const serialized = product?.product_type === 'part_serialized';
            const bulk = product?.product_type === 'part_bulk';
            return <div key={line.id} className="location-form">
              <h3>{line.description}</h3>
              <p>Ordered {line.quantity_ordered} · open {line.quantity_open} · unit cost {line.unit_cost}</p>
              <fieldset disabled={busy} style={{ display: 'contents' }}>
                <label className="field">Disposition<select value={entry.disposition} onChange={event => updateReceiveDraft(line.id, 'disposition', event.target.value)}><option value="good">Good</option><option value="damaged">Damaged</option><option value="quarantine">Quarantine</option></select></label>
                {serialized ? <label className="field">Serial number<input required maxLength={200} value={entry.serial_number} onChange={event => updateReceiveDraft(line.id, 'serial_number', event.target.value)} /></label>
                  : <label className="field">Quantity<input type="number" min="0.001" step="0.001" max={line.quantity_open} required value={entry.quantity} onChange={event => updateReceiveDraft(line.id, 'quantity', event.target.value)} /></label>}
                <label className="field">Bin{entry.disposition === 'good' && bulk ? ' (required for good bulk stock)' : ' (optional)'}<select value={entry.bin_id} onChange={event => updateReceiveDraft(line.id, 'bin_id', event.target.value)}><option value="">No bin</option>{bins.map(bin => <option key={bin.id} value={bin.id}>{bin.code}{bin.name ? ` ${bin.name}` : ''}</option>)}</select></label>
              </fieldset>
              <div className="row-actions"><button type="button" disabled={busy || !receiveLineReady(line)} onClick={() => void submitReceive(selectedPo.id, line)}>Receive line</button></div>
              {Number(entry.quantity) > Number(line.quantity_open) && !serialized && <p role="alert">Quantity cannot exceed the open quantity.</p>}
            </div>;
          })}
        </>}
      </>}
    </section></div>}
  </main>;
}
