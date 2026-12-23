import { useCallback, useEffect, useState, type FormEvent } from 'react';

type CustomerLocation = { id: string; name: string };
type Location = CustomerLocation & { is_active: boolean };
type Customer = {
  id: string; location_id: string; type: 'individual' | 'business'; display_name: string;
  first_name: string | null; last_name: string | null; email: string | null; phone: string | null; alt_phone: string | null;
  address_line1: string | null; address_line2: string | null; city: string | null; region: string | null; postal_code: string | null; country: string | null;
  notes: string | null; tax_exempt: boolean;
  resale_cert_no: string | null; resale_cert_expires_at: string | null;
  credit_limit: string | number | null; payment_terms_days: number | null;
  can_write: boolean; can_read_attachments: boolean; can_write_attachments: boolean;
};
type Asset = {
  id: string; customer_id: string; asset_type: string; make: string | null; model: string | null;
  serial_number: string | null; vin: string | null; purchase_date: string | null; notes: string | null;
};
type Attachment = { id: string; filename: string; caption: string | null; mime_type: string };
type CustomerDraft = {
  location_id: string; type: 'individual' | 'business'; display_name: string; first_name: string; last_name: string; email: string; phone: string; alt_phone: string;
  address_line1: string; address_line2: string; city: string; region: string; postal_code: string; country: string;
  notes: string; tax_exempt: boolean; resale_cert_no: string; resale_cert_expires_at: string;
  credit_limit: string; payment_terms_days: string;
};
type AssetDraft = { asset_type: string; make: string; model: string; serial_number: string; vin: string; purchase_date: string; notes: string };
type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
const emptyCustomer = (locationId: string): CustomerDraft => ({ location_id: locationId, type: 'individual', display_name: '', first_name: '', last_name: '', email: '', phone: '', alt_phone: '', address_line1: '', address_line2: '', city: '', region: '', postal_code: '', country: '', notes: '', tax_exempt: false, resale_cert_no: '', resale_cert_expires_at: '', credit_limit: '', payment_terms_days: '' });
const emptyAsset: AssetDraft = { asset_type: '', make: '', model: '', serial_number: '', vin: '', purchase_date: '', notes: '' };
const dateValue = (value: string | null) => value ?? '';
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'The request failed.';
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const optional = (value: string) => value.trim() || null;

function PhotoList({ endpoint, canRead, canWrite, request }: { endpoint: string; canRead: boolean; canWrite: boolean; request: Request }) {
  const [photos, setPhotos] = useState<Attachment[]>([]);
  const [caption, setCaption] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [fileKey, setFileKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async (signal?: AbortSignal) => setPhotos(await request<Attachment[]>(endpoint, { signal })), [endpoint, request]);
  useEffect(() => {
    const controller = new AbortController();
    setPhotos([]); setError(''); setFile(null); setCaption(''); setFileKey(value => value + 1);
    if (canRead) void load(controller.signal).catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [canRead, load]);
  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file) return;
    setBusy(true); setError('');
    try {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) throw new Error('Choose a PNG, JPEG, or WebP image.');
      if (file.size > 2 * 1024 * 1024) throw new Error('The image must be 2 MiB or smaller.');
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Could not read the image.'));
        reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Could not read the image.'));
        reader.readAsDataURL(file);
      });
      await request(endpoint, json('POST', { filename: file.name, mime_type: file.type, data_base64: data.split(',')[1], ...(caption.trim() ? { caption: caption.trim() } : {}) }));
      setFile(null); setCaption(''); setFileKey(value => value + 1); if (canRead) await load();
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function remove(photo: Attachment) {
    if (!window.confirm('Delete this photo?')) return;
    setBusy(true); setError('');
    try { await request(`/api/v1/attachments/${encodeURIComponent(photo.id)}`, { method: 'DELETE' }); await load(); }
    catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  return <div className="photo-section"><h3>Photos</h3>
    {error && <p className="alert error" role="alert">{error}</p>}
    {canRead && (photos.length === 0 ? <p>No photos.</p> : <ul className="photo-list">{photos.map(photo => <li key={photo.id}>
      <a href={`/api/v1/attachments/${encodeURIComponent(photo.id)}/content`} target="_blank" rel="noreferrer"><img src={`/api/v1/attachments/${encodeURIComponent(photo.id)}/content`} alt={photo.caption || photo.filename} /></a>
      <span>{photo.caption || photo.filename}</span>{canWrite && <button type="button" className="text-button" disabled={busy} onClick={() => void remove(photo)}>Delete photo</button>}
    </li>)}</ul>)}
    {canWrite && <form className="location-form" onSubmit={event => void upload(event)}>
      <label className="field">Photo (PNG, JPEG, or WebP; maximum 2 MiB)<input key={fileKey} type="file" accept="image/png,image/jpeg,image/webp" required onChange={event => setFile(event.target.files?.[0] ?? null)} /></label>
      <label className="field">Caption<input maxLength={255} value={caption} onChange={event => setCaption(event.target.value)} /></label>
      <div><button disabled={busy || !file}>Upload photo</button></div>
    </form>}
  </div>;
}

export function Customers({ locations, activeLocationId, canWrite, request, onDraftChange, onBusyChange }: { locations: Location[]; activeLocationId: string | null; canWrite: boolean; request: Request; onDraftChange: (draft: boolean) => void; onBusyChange: (busy: boolean) => void }) {
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customerLocations, setCustomerLocations] = useState<CustomerLocation[]>([]);
  const [locationError, setLocationError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [selected, setSelected] = useState<Customer | null>(null);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [selectedAsset, setSelectedAsset] = useState<Asset | null>(null);
  const [customerDraft, setCustomerDraft] = useState<CustomerDraft | null>(null);
  const [assetDraft, setAssetDraft] = useState<AssetDraft | null>(null);
  const [editingAssetId, setEditingAssetId] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => { onDraftChange(!!customerDraft || !!assetDraft); }, [customerDraft, assetDraft, onDraftChange]);
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  useEffect(() => () => { onDraftChange(false); onBusyChange(false); }, [onDraftChange, onBusyChange]);

  useEffect(() => {
    const controller = new AbortController();
    void request<CustomerLocation[]>('/api/v1/customers/locations', { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) { setCustomerLocations(result); setLocationError(''); } })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setLocationError(errorMessage(reason)); });
    return () => controller.abort();
  }, [revision, request]);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams();
    if (search.trim()) query.set('search', search.trim());
    if (filter) query.set('location_id', filter);
    setLoading(true);
    void request<Customer[]>(`/api/v1/customers${query.size ? `?${query}` : ''}`, { signal: controller.signal })
      .then(setCustomers).catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [search, filter, revision, request]);
  useEffect(() => {
    if (!selectedId) { setSelected(null); setAssets([]); return; }
    const controller = new AbortController();
    setSelected(null); setAssets([]);
    void Promise.all([
      request<Customer>(`/api/v1/customers/${encodeURIComponent(selectedId)}`, { signal: controller.signal }),
      request<Asset[]>(`/api/v1/customers/${encodeURIComponent(selectedId)}/assets`, { signal: controller.signal }),
    ]).then(([customer, customerAssets]) => {
      if (controller.signal.aborted) return;
      setSelected(customer); setAssets(customerAssets);
      setSelectedAsset(previous => previous ? customerAssets.find(asset => asset.id === previous.id) ?? null : null);
    })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
    return () => controller.abort();
  }, [selectedId, revision, request]);
  function discardDrafts(): boolean {
    return !customerDraft && !assetDraft || window.confirm('Discard unsaved changes?');
  }
  function selectCustomer(id: string) {
    if (busy || !discardDrafts()) return;
    setSelectedId(id); setCustomerDraft(null); setAssetDraft(null); setSelectedAsset(null); setError(''); setNotice('');
  }
  function editCustomer(customer: Customer) {
    if (busy || !discardDrafts()) return;
    setCustomerDraft({ location_id: customer.location_id, type: customer.type, display_name: customer.display_name, first_name: customer.first_name ?? '', last_name: customer.last_name ?? '', email: customer.email ?? '', phone: customer.phone ?? '', alt_phone: customer.alt_phone ?? '', address_line1: customer.address_line1 ?? '', address_line2: customer.address_line2 ?? '', city: customer.city ?? '', region: customer.region ?? '', postal_code: customer.postal_code ?? '', country: customer.country ?? '', notes: customer.notes ?? '', tax_exempt: customer.tax_exempt, resale_cert_no: customer.resale_cert_no ?? '', resale_cert_expires_at: dateValue(customer.resale_cert_expires_at), credit_limit: customer.credit_limit == null ? '' : String(customer.credit_limit), payment_terms_days: customer.payment_terms_days == null ? '' : String(customer.payment_terms_days) });
    setAssetDraft(null);
  }
  async function saveCustomer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!customerDraft) return;
    setBusy(true); setError(''); setNotice('');
    const body = { type: customerDraft.type, display_name: customerDraft.display_name.trim(), first_name: optional(customerDraft.first_name), last_name: optional(customerDraft.last_name), email: optional(customerDraft.email), phone: optional(customerDraft.phone), alt_phone: optional(customerDraft.alt_phone), address_line1: optional(customerDraft.address_line1), address_line2: optional(customerDraft.address_line2), city: optional(customerDraft.city), region: optional(customerDraft.region), postal_code: optional(customerDraft.postal_code), country: optional(customerDraft.country), notes: optional(customerDraft.notes), tax_exempt: customerDraft.tax_exempt, resale_cert_no: optional(customerDraft.resale_cert_no), resale_cert_expires_at: optional(customerDraft.resale_cert_expires_at), credit_limit: customerDraft.credit_limit === '' ? null : Number(customerDraft.credit_limit), payment_terms_days: customerDraft.payment_terms_days === '' ? null : Number(customerDraft.payment_terms_days) };
    try {
      const customer = await request<Customer>(selected ? `/api/v1/customers/${encodeURIComponent(selected.id)}` : '/api/v1/customers', json(selected ? 'PUT' : 'POST', selected ? body : { ...body, location_id: customerDraft.location_id }));
      setSelectedId(customer.id); setCustomerDraft(null); setRevision(value => value + 1); setNotice('Customer saved.');
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function archiveCustomer() {
    if (!selected || !discardDrafts() || !window.confirm(`Archive ${selected.display_name}?`)) return;
    setBusy(true); setError(''); setNotice('');
    try { await request(`/api/v1/customers/${encodeURIComponent(selected.id)}`, { method: 'DELETE' }); setSelectedId(''); setCustomerDraft(null); setAssetDraft(null); setRevision(value => value + 1); setNotice('Customer archived.'); }
    catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  function editAsset(asset: Asset) {
    if (busy || !discardDrafts()) return;
    setSelectedAsset(asset); setEditingAssetId(asset.id);
    setAssetDraft({ asset_type: asset.asset_type, make: asset.make ?? '', model: asset.model ?? '', serial_number: asset.serial_number ?? '', vin: asset.vin ?? '', purchase_date: dateValue(asset.purchase_date), notes: asset.notes ?? '' });
  }
  async function saveAsset(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!selected || !assetDraft) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const body = { asset_type: assetDraft.asset_type.trim(), make: optional(assetDraft.make), model: optional(assetDraft.model), serial_number: optional(assetDraft.serial_number), vin: optional(assetDraft.vin), purchase_date: optional(assetDraft.purchase_date), notes: optional(assetDraft.notes) };
      const saved = await request<Asset>(editingAssetId ? `/api/v1/assets/${encodeURIComponent(editingAssetId)}` : `/api/v1/customers/${encodeURIComponent(selected.id)}/assets`, json(editingAssetId ? 'PUT' : 'POST', body));
      setAssetDraft(null); setSelectedAsset(saved); setRevision(value => value + 1); setNotice('Asset saved.');
    } catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  async function archiveAsset(asset: Asset) {
    if (!window.confirm('Archive this asset?')) return;
    setBusy(true); setError(''); setNotice('');
    try { await request(`/api/v1/assets/${encodeURIComponent(asset.id)}`, { method: 'DELETE' }); setAssetDraft(null); setSelectedAsset(null); setRevision(value => value + 1); setNotice('Asset archived.'); }
    catch (reason) { setError(errorMessage(reason)); } finally { setBusy(false); }
  }
  const changeCustomer = <K extends keyof CustomerDraft>(key: K, value: CustomerDraft[K]) => setCustomerDraft(previous => previous ? { ...previous, [key]: value } : previous);
  const changeAsset = (key: keyof AssetDraft, value: string) => setAssetDraft(previous => previous ? { ...previous, [key]: value } : previous);
  const locationNames = new Map<string, CustomerLocation>(locations.map(location => [location.id, location]));
  for (const location of customerLocations) locationNames.set(location.id, location);
  if (filter && !locationNames.has(filter)) locationNames.set(filter, { id: filter, name: filter });
  const homeName = (id: string) => locationNames.get(id)?.name ?? id;
  return <main className="page"><div className="page-heading"><p className="eyebrow">Customer records</p><h1>Customers</h1><p>Find customers and their equipment.</p></div>
    {error && <p className="alert error" role="alert">{error}</p>}{locationError && <p className="alert error" role="alert">Could not load customer locations: {locationError}. Showing available locations.</p>}{notice && <p className="alert" role="status">{notice}</p>}
    <div className="layout customer-layout"><section className="panel"><div className="section-heading"><h2>Customers</h2>{canWrite && <button type="button" disabled={!activeLocationId || busy} onClick={() => { if (!discardDrafts()) return; setSelectedId(''); setSelected(null); setSelectedAsset(null); setAssetDraft(null); setCustomerDraft(emptyCustomer(activeLocationId ?? '')); setError(''); setNotice(''); }}>Add customer</button>}</div>
      <div className="location-form"><label className="field">Search<input type="search" maxLength={200} value={search} onChange={event => setSearch(event.target.value)} placeholder="Search customers" /></label>
      <label className="field">Home location<select value={filter} onChange={event => setFilter(event.target.value)}><option value="">All locations</option>{Array.from(locationNames.values()).map(location => <option key={location.id} value={location.id}>{location.name}</option>)}</select></label></div>
      {loading && <p role="status">Loading customers…</p>}
      {!loading && customers.length === 0 && <p>No customers found.</p>}
      <ul className="location-list">{customers.map(customer => <li key={customer.id}><div><button type="button" className="text-button customer-name" disabled={busy} aria-pressed={selectedId === customer.id} onClick={() => selectCustomer(customer.id)}>{customer.display_name}</button><p>{customer.email || customer.phone || 'No contact details'}</p></div></li>)}</ul>
    </section><section className="panel">
      {customerDraft && <form className="location-form" onSubmit={event => void saveCustomer(event)}><h2>{selected ? 'Edit customer' : 'Add customer'}</h2>
        {!selected && <p>Home location: {homeName(customerDraft.location_id)}</p>}
        <fieldset disabled={busy} style={{ display: 'contents' }}><div className="field-grid"><label className="field">Type<select value={customerDraft.type} onChange={event => changeCustomer('type', event.target.value as CustomerDraft['type'])}><option value="individual">Individual</option><option value="business">Business</option></select></label>
        <label className="field">Name<input required maxLength={200} value={customerDraft.display_name} onChange={event => changeCustomer('display_name', event.target.value)} /></label>
        <label className="field">First name<input maxLength={2000} value={customerDraft.first_name} onChange={event => changeCustomer('first_name', event.target.value)} /></label>
        <label className="field">Last name<input maxLength={2000} value={customerDraft.last_name} onChange={event => changeCustomer('last_name', event.target.value)} /></label>
        <label className="field">Email<input type="email" value={customerDraft.email} onChange={event => changeCustomer('email', event.target.value)} /></label>
        <label className="field">Phone<input type="tel" value={customerDraft.phone} onChange={event => changeCustomer('phone', event.target.value)} /></label>
        <label className="field">Alternate phone<input type="tel" maxLength={2000} value={customerDraft.alt_phone} onChange={event => changeCustomer('alt_phone', event.target.value)} /></label>
        <label className="field">Billing address line 1<input maxLength={2000} value={customerDraft.address_line1} onChange={event => changeCustomer('address_line1', event.target.value)} /></label>
        <label className="field">Billing address line 2<input maxLength={2000} value={customerDraft.address_line2} onChange={event => changeCustomer('address_line2', event.target.value)} /></label>
        <label className="field">Billing city<input maxLength={2000} value={customerDraft.city} onChange={event => changeCustomer('city', event.target.value)} /></label>
        <label className="field">Billing state or region<input maxLength={2000} value={customerDraft.region} onChange={event => changeCustomer('region', event.target.value)} /></label>
        <label className="field">Billing postal code<input maxLength={2000} value={customerDraft.postal_code} onChange={event => changeCustomer('postal_code', event.target.value)} /></label>
        <label className="field">Billing country<input maxLength={2000} value={customerDraft.country} onChange={event => changeCustomer('country', event.target.value)} /></label>
        <label className="field">Resale certificate number<input value={customerDraft.resale_cert_no} onChange={event => changeCustomer('resale_cert_no', event.target.value)} /></label>
        <label className="field">Certificate expiry<input type="date" value={customerDraft.resale_cert_expires_at} onChange={event => changeCustomer('resale_cert_expires_at', event.target.value)} /></label>
        <label className="field">Credit limit<input type="number" min="0" step="0.01" value={customerDraft.credit_limit} onChange={event => changeCustomer('credit_limit', event.target.value)} /></label>
        <label className="field">Payment terms (days)<input type="number" min="0" step="1" value={customerDraft.payment_terms_days} onChange={event => changeCustomer('payment_terms_days', event.target.value)} /></label></div>
        <label className="inherit"><input type="checkbox" checked={customerDraft.tax_exempt} onChange={event => changeCustomer('tax_exempt', event.target.checked)} /> Tax exempt</label>
        <label className="field">Notes<textarea rows={3} value={customerDraft.notes} onChange={event => changeCustomer('notes', event.target.value)} /></label></fieldset>
        <div className="form-actions"><button disabled={busy}>Save customer</button><button type="button" className="secondary" disabled={busy} onClick={() => { if (discardDrafts()) setCustomerDraft(null); }}>Cancel</button></div>
      </form>}
      {!customerDraft && !selected && <p>Select a customer to see details.</p>}
      {!customerDraft && selected && <><div className="section-heading"><div><p className="eyebrow">{selected.type}</p><h2>{selected.display_name}</h2></div>{selected.can_write && <div className="row-actions"><button type="button" className="text-button" disabled={busy} onClick={() => editCustomer(selected)}>Edit</button><button type="button" className="text-button" disabled={busy} onClick={() => void archiveCustomer()}>Archive</button></div>}</div>
        <dl className="customer-details"><dt>Home location</dt><dd>{homeName(selected.location_id)}</dd><dt>First name</dt><dd>{selected.first_name || '—'}</dd><dt>Last name</dt><dd>{selected.last_name || '—'}</dd><dt>Email</dt><dd>{selected.email || '—'}</dd><dt>Phone</dt><dd>{selected.phone || '—'}</dd><dt>Alternate phone</dt><dd>{selected.alt_phone || '—'}</dd><dt>Billing address line 1</dt><dd>{selected.address_line1 || '—'}</dd><dt>Billing address line 2</dt><dd>{selected.address_line2 || '—'}</dd><dt>Billing city</dt><dd>{selected.city || '—'}</dd><dt>Billing state or region</dt><dd>{selected.region || '—'}</dd><dt>Billing postal code</dt><dd>{selected.postal_code || '—'}</dd><dt>Billing country</dt><dd>{selected.country || '—'}</dd><dt>Tax exempt</dt><dd>{selected.tax_exempt ? 'Yes' : 'No'}</dd><dt>Resale certificate</dt><dd>{selected.resale_cert_no || '—'}</dd><dt>Certificate expiry</dt><dd>{dateValue(selected.resale_cert_expires_at) || '—'}</dd><dt>Credit limit</dt><dd>{selected.credit_limit ?? '—'}</dd><dt>Payment terms</dt><dd>{selected.payment_terms_days == null ? '—' : `${selected.payment_terms_days} days`}</dd><dt>Notes</dt><dd>{selected.notes || '—'}</dd></dl>
        {(selected.can_read_attachments || selected.can_write_attachments) && <PhotoList key={`customer-${selected.id}`} endpoint={`/api/v1/customers/${encodeURIComponent(selected.id)}/attachments`} canRead={selected.can_read_attachments} canWrite={selected.can_write_attachments} request={request} />}
        <div className="section-heading asset-heading"><h3>Assets</h3>{selected.can_write && <button type="button" className="secondary" disabled={busy} onClick={() => { if (!discardDrafts()) return; setSelectedAsset(null); setEditingAssetId(''); setAssetDraft({ ...emptyAsset }); }}>Add asset</button>}</div>
        {assets.length === 0 && <p>No assets.</p>}<ul className="location-list">{assets.map(asset => <li key={asset.id}><div><button type="button" className="text-button customer-name" disabled={busy} aria-pressed={selectedAsset?.id === asset.id} onClick={() => { if (!discardDrafts()) return; setSelectedAsset(asset); setAssetDraft(null); }}>{[asset.asset_type, asset.make, asset.model].filter(Boolean).join(' ')}</button><p>{asset.serial_number ? `Serial: ${asset.serial_number}` : 'No serial number'}</p></div></li>)}</ul>
        {assetDraft && <form className="location-form asset-form" onSubmit={event => void saveAsset(event)}><h3>{editingAssetId ? 'Edit asset' : 'Add asset'}</h3><fieldset disabled={busy} style={{ display: 'contents' }}><div className="field-grid">{([['asset_type', 'Asset type'], ['make', 'Make'], ['model', 'Model'], ['serial_number', 'Serial number'], ['vin', 'VIN']] as const).map(([key, label]) => <label className="field" key={key}>{label}<input required={key === 'asset_type'} value={assetDraft[key]} onChange={event => changeAsset(key, event.target.value)} /></label>)}<label className="field">Purchase date<input type="date" value={assetDraft.purchase_date} onChange={event => changeAsset('purchase_date', event.target.value)} /></label></div><label className="field">Notes<textarea rows={3} value={assetDraft.notes} onChange={event => changeAsset('notes', event.target.value)} /></label></fieldset><div className="form-actions"><button disabled={busy}>Save asset</button><button type="button" className="secondary" disabled={busy} onClick={() => { if (discardDrafts()) setAssetDraft(null); }}>Cancel</button></div></form>}
        {!assetDraft && selectedAsset && <div className="asset-detail"><div className="section-heading"><h3>Asset details</h3>{selected.can_write && <div className="row-actions"><button type="button" className="text-button" disabled={busy} onClick={() => editAsset(selectedAsset)}>Edit</button><button type="button" className="text-button" disabled={busy} onClick={() => void archiveAsset(selectedAsset)}>Archive</button></div>}</div><dl className="customer-details"><dt>Type</dt><dd>{selectedAsset.asset_type}</dd><dt>Make</dt><dd>{selectedAsset.make || '—'}</dd><dt>Model</dt><dd>{selectedAsset.model || '—'}</dd><dt>Serial number</dt><dd>{selectedAsset.serial_number || '—'}</dd><dt>VIN</dt><dd>{selectedAsset.vin || '—'}</dd><dt>Purchase date</dt><dd>{dateValue(selectedAsset.purchase_date) || '—'}</dd><dt>Notes</dt><dd>{selectedAsset.notes || '—'}</dd></dl>{(selected.can_read_attachments || selected.can_write_attachments) && <PhotoList key={`asset-${selectedAsset.id}`} endpoint={`/api/v1/assets/${encodeURIComponent(selectedAsset.id)}/attachments`} canRead={selected.can_read_attachments} canWrite={selected.can_write_attachments} request={request} />}</div>}
      </>}
    </section></div></main>;
}
