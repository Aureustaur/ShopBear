import { useCallback, useEffect, useState, type FormEvent } from 'react';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type Order = {
  id: string; source: string; external_id: string; status: string; customer_name: string; currency_code: string;
  total: string; received_at: string; shipped_at: string | null; returned_at: string | null; line_count: number;
  carrier: string | null; tracking_number: string | null; shipment_note: string | null; shipment_created_at: string | null;
};
type StatusFilter = 'open' | 'new' | 'picking' | 'packed' | 'shipped' | 'cancelled' | 'all';
type Connector = {
  id: string; platform: string; webhook_url: string; api_url: string | null; api_key_configured: boolean;
  external_location_id: string | null; enabled: boolean; auto_stock_sync: boolean; secret_configured: boolean; updated_at: string;
};
type ConnectorResponse = { location_id: string; connector: Connector | null; notes: string[] };
type SyncJob = {
  id: string; job_type: string; status: string; attempts: number; max_attempts: number; last_error: string | null;
  next_attempt_at: string | null; sent_at: string | null; created_at: string;
};
type SyncJobsResponse = { location_id: string; jobs: SyncJob[]; notes: string[] };
type SyncRun = { processed: number; sent: number; failed: number; remaining: number; notes: string[] };

const msg = (error: unknown) => error instanceof Error ? error.message : 'Request failed.';
const nextSteps: Record<string, { to: string; label: string }[]> = {
  new: [{ to: 'picking', label: 'Start picking' }, { to: 'cancelled', label: 'Cancel' }],
  picking: [{ to: 'packed', label: 'Mark packed' }, { to: 'cancelled', label: 'Cancel' }],
  packed: [{ to: 'shipped', label: 'Mark shipped' }, { to: 'cancelled', label: 'Cancel' }],
  shipped: [], cancelled: [],
};

export function Fulfillment({ locationId, canWrite, request, onBusyChange }: {
  locationId: string | null; canWrite: boolean; request: Request; onBusyChange: (busy: boolean) => void;
}) {
  const [status, setStatus] = useState<StatusFilter>('open');
  const [orders, setOrders] = useState<Order[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [connectorData, setConnectorData] = useState<ConnectorResponse | null>(null);
  const [platform, setPlatform] = useState('custom');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [apiUrl, setApiUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [externalLocationId, setExternalLocationId] = useState('');
  const [secret, setSecret] = useState('');
  const [enabled, setEnabled] = useState(true);
  const [autoStockSync, setAutoStockSync] = useState(false);
  const [jobsData, setJobsData] = useState<SyncJobsResponse | null>(null);
  const [shippingOrderId, setShippingOrderId] = useState<string | null>(null);
  const [carrier, setCarrier] = useState('');
  const [trackingNumber, setTrackingNumber] = useState('');
  const [shipmentNote, setShipmentNote] = useState('');

  async function run(action: () => Promise<void>) {
    setBusy(true); onBusyChange(true); setError(null);
    try { await action(); } catch (caught) { setError(msg(caught)); } finally { setBusy(false); onBusyChange(false); }
  }

  const loadOrders = useCallback(async () => {
    if (!locationId) return;
    setOrders(await request<Order[]>(`/api/v1/fulfillment/orders?location_id=${locationId}&status=${status}`));
  }, [locationId, status, request]);

  const loadJobs = useCallback(async () => {
    if (!locationId) return;
    setJobsData(await request<SyncJobsResponse>(`/api/v1/commerce/sync/jobs?location_id=${locationId}`));
  }, [locationId, request]);

  const loadConnector = useCallback(async (updateForm: boolean) => {
    if (!locationId) return;
    const data = await request<ConnectorResponse>(`/api/v1/commerce/connector?location_id=${locationId}`);
    setConnectorData(data);
    if (updateForm) {
      setPlatform(data.connector?.platform ?? 'custom');
      setWebhookUrl(data.connector?.webhook_url ?? '');
      setApiUrl(data.connector?.api_url ?? '');
      setApiKey('');
      setExternalLocationId(data.connector?.external_location_id ?? '');
      setEnabled(data.connector?.enabled ?? true);
      setAutoStockSync(data.connector?.auto_stock_sync ?? false);
      setSecret('');
    }
  }, [locationId, request]);

  useEffect(() => {
    if (!locationId) return;
    void run(async () => {
      await loadOrders();
    });
  }, [loadOrders]);

  useEffect(() => {
    if (!locationId) return;
    void run(async () => {
      await loadConnector(true);
      await loadJobs();
    });
  }, [locationId, loadConnector, loadJobs]);

  async function advance(order: Order, to: string) {
    if (!locationId) return;
    if (to === 'shipped') {
      setShippingOrderId(order.id);
      setCarrier(order.carrier ?? '');
      setTrackingNumber(order.tracking_number ?? '');
      setShipmentNote('');
      setNotice(null);
      return;
    }
    await run(async () => {
      setNotice(null);
      await request(`/api/v1/fulfillment/orders/${encodeURIComponent(order.id)}/advance?location_id=${locationId}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to }),
      });
      await loadOrders();
    });
  }

  async function confirmShip(event: FormEvent<HTMLFormElement>, order: Order) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      setNotice(null);
      const payload: Record<string, string> = { to: 'shipped' };
      if (carrier.trim() || trackingNumber.trim()) {
        payload.carrier = carrier.trim();
        payload.tracking_number = trackingNumber.trim();
        if (shipmentNote.trim()) payload.note = shipmentNote.trim();
      }
      await request(`/api/v1/fulfillment/orders/${encodeURIComponent(order.id)}/advance?location_id=${locationId}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      setShippingOrderId(null);
      await loadOrders();
      await loadJobs();
    });
  }

  async function markReturned(order: Order) {
    if (!locationId) return;
    await run(async () => {
      setNotice(null);
      await request(`/api/v1/fulfillment/orders/${encodeURIComponent(order.id)}/return?location_id=${locationId}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      });
      await loadOrders();
    });
  }

  async function saveConnector(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      setNotice(null);
      const body: Record<string, unknown> = {
        location_id: locationId, platform, webhook_url: webhookUrl.trim(), enabled, auto_stock_sync: autoStockSync,
      };
      if (platform !== 'custom') {
        body.api_url = apiUrl.trim();
        body.external_location_id = externalLocationId.trim();
      } else {
        body.api_url = '';
        body.external_location_id = '';
      }
      if (platform === 'woocommerce' && apiKey.trim()) body.api_key = apiKey.trim();
      if (secret.trim()) body.secret = secret.trim();
      await request<ConnectorResponse>('/api/v1/commerce/connector', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      await loadConnector(true);
      setNotice('Store connector saved.');
    });
  }

  async function queueStockSync() {
    if (!locationId) return;
    await run(async () => {
      setNotice(null);
      const result = await request<{ queued: boolean; reason: string | null }>('/api/v1/commerce/sync/stock', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ location_id: locationId }),
      });
      await loadJobs();
      setNotice(result.queued ? 'Stock sync job queued.' : (result.reason ?? 'Stock sync was not queued.'));
    });
  }

  async function runSync() {
    if (!locationId) return;
    await run(async () => {
      setNotice(null);
      const result = await request<SyncRun>('/api/v1/commerce/sync/run', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ location_id: locationId }),
      });
      await loadJobs();
      setNotice(`Sync run: ${result.processed} processed, ${result.sent} sent, ${result.failed} failed.`);
    });
  }

  if (!locationId) return <section aria-labelledby="fulfillment-heading"><h1 id="fulfillment-heading">Fulfillment</h1><p>Choose an active location to view online orders.</p></section>;
  const failedJobs = jobsData?.jobs.filter(job => job.status === 'failed') ?? [];

  return (
    <section aria-labelledby="fulfillment-heading">
      <h1 id="fulfillment-heading">Fulfillment</h1>
      <p>Online orders from connected stores. Open shows orders that are new, picking, or packed. Mark returned restocks the shipped items once. Add a carrier and tracking number when marking an order shipped to print a shipping label.</p>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      <div className="toolbar">
        <label className="field">Status
          <select value={status} disabled={busy} onChange={event => setStatus(event.target.value as StatusFilter)}>
            <option value="open">Open</option>
            <option value="new">New</option>
            <option value="picking">Picking</option>
            <option value="packed">Packed</option>
            <option value="shipped">Shipped</option>
            <option value="cancelled">Cancelled</option>
            <option value="all">All</option>
          </select>
        </label>
        <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
          await loadOrders();
          await loadJobs();
        })}>Refresh</button>
      </div>
      {!orders.length && <p>No online orders for this filter.</p>}
      {!!orders.length && <table>
        <thead><tr><th>Received</th><th>Source</th><th>Order</th><th>Customer</th><th>Lines</th><th>Total</th><th>Status</th>{canWrite && <th>Actions</th>}</tr></thead>
        <tbody>{orders.map(order => <tr key={order.id}>
          <td>{new Date(order.received_at).toLocaleString()}</td>
          <td>{order.source}</td>
          <td>{order.external_id}</td>
          <td>{order.customer_name}</td>
          <td>{order.line_count}</td>
          <td>{order.currency_code} {order.total}</td>
          <td>{order.status}{order.returned_at ? ' (returned)' : ''}
            {order.carrier && <div>{order.carrier} {order.tracking_number}
              {order.status === 'shipped' && <a href={`/api/v1/fulfillment/orders/${encodeURIComponent(order.id)}/shipping-label?location_id=${locationId}`} target="_blank" rel="noreferrer"> Shipping label</a>}
            </div>}
          </td>
          {canWrite && <td className="row-actions">
            {shippingOrderId === order.id ? <form onSubmit={event => void confirmShip(event, order)} aria-label={`Ship order ${order.external_id}`}>
              <label className="field">Carrier<input required maxLength={100} value={carrier} disabled={busy} onChange={event => setCarrier(event.target.value)} /></label>
              <label className="field">Tracking number<input required maxLength={200} value={trackingNumber} disabled={busy} onChange={event => setTrackingNumber(event.target.value)} /></label>
              <label className="field">Shipment note<input maxLength={4000} value={shipmentNote} disabled={busy} onChange={event => setShipmentNote(event.target.value)} /></label>
              <button type="submit" disabled={busy}>Confirm ship</button>
              <button type="button" className="secondary" disabled={busy} onClick={() => setShippingOrderId(null)}>Cancel ship</button>
            </form> : <>
              {(nextSteps[order.status] ?? []).map(step =>
                <button key={step.to} type="button" className={step.to === 'cancelled' ? 'secondary' : ''} disabled={busy}
                  aria-label={`${step.label}: order ${order.external_id}`} onClick={() => void advance(order, step.to)}>{step.label}</button>)}
              {order.status === 'shipped' && !order.returned_at && <button type="button" className="secondary" disabled={busy}
                aria-label={`Mark returned: order ${order.external_id}`} onClick={() => void markReturned(order)}>Mark returned</button>}
            </>}
          </td>}
        </tr>)}</tbody>
      </table>}

      <hr />
      <section aria-labelledby="store-connector-heading">
        <h2 id="store-connector-heading">Store connector</h2>
        {!connectorData && <p role="status">Loading store connector…</p>}
        {connectorData && <>
          <p>{connectorData.connector
            ? `Connected to ${connectorData.connector.platform} at ${connectorData.connector.api_url ?? connectorData.connector.webhook_url} (${connectorData.connector.enabled ? 'enabled' : 'disabled'}).`
            : 'No store connector is saved for this location.'}</p>
          {canWrite && <form onSubmit={event => void saveConnector(event)} aria-label="Save store connector">
            <label className="field">Platform
              <select value={platform} disabled={busy} onChange={event => setPlatform(event.target.value)}>
                <option value="custom">Custom webhook</option>
                <option value="woocommerce">WooCommerce</option>
                <option value="shopify">Shopify</option>
              </select>
            </label>
            <label className="field">{platform === 'custom' ? 'Outbound webhook URL' : 'Outbound webhook URL (tracking and fallback)'}
              <input type="url" required maxLength={500} placeholder="https://store.example.test/shopbear/sync" value={webhookUrl} disabled={busy} onChange={event => setWebhookUrl(event.target.value)} /></label>
            {platform !== 'custom' && <label className="field">Store API base URL
              <input type="url" maxLength={500} placeholder={platform === 'woocommerce' ? 'https://store.example.test' : 'https://store.myshopify.com'}
                value={apiUrl} disabled={busy} onChange={event => setApiUrl(event.target.value)} /></label>}
            {platform === 'woocommerce' && <label className="field">Consumer key
              <input type="password" autoComplete="off" maxLength={500} placeholder={connectorData.connector?.api_key_configured ? 'Leave blank to keep the saved key' : 'WooCommerce consumer key'}
                value={apiKey} disabled={busy} onChange={event => setApiKey(event.target.value)} /></label>}
            {platform === 'shopify' && <label className="field">Shopify location ID
              <input inputMode="numeric" maxLength={200} placeholder="Numeric inventory location ID" value={externalLocationId} disabled={busy}
                onChange={event => setExternalLocationId(event.target.value)} /></label>}
            <label className="field">{platform === 'custom' ? 'Shared secret' : platform === 'woocommerce' ? 'Consumer secret' : 'Admin API access token'}
              <input type="password" maxLength={500} minLength={8} autoComplete="new-password" placeholder={connectorData.connector?.secret_configured ? 'Leave blank to keep the saved secret' : 'At least 8 characters'}
                value={secret} disabled={busy} onChange={event => setSecret(event.target.value)} />
            </label>
            <label className="field"><input type="checkbox" checked={enabled} disabled={busy} onChange={event => setEnabled(event.target.checked)} /> Send outbound sync jobs</label>
            <label className="field"><input type="checkbox" checked={autoStockSync} disabled={busy} onChange={event => setAutoStockSync(event.target.checked)} /> Automatically queue stock snapshots when available stock changes</label>
            <button type="submit" disabled={busy}>Save connector</button>
          </form>}
          {connectorData.notes.map((note, index) => <p key={index}>{note}</p>)}
        </>}
      </section>

      <section aria-labelledby="sync-jobs-heading">
        <h2 id="sync-jobs-heading">Outbound sync queue</h2>
        {jobsData && <>
          {canWrite && <div className="toolbar">
            <button type="button" disabled={busy} onClick={() => void queueStockSync()}>Queue stock sync</button>
            <button type="button" className="secondary" disabled={busy} onClick={() => void runSync()}>Process due jobs</button>
          </div>}
          {failedJobs.length > 0 && <div className="alert error" role="alert">
            <p>{failedJobs.length} outbound sync {failedJobs.length === 1 ? 'job' : 'jobs'} stopped after the last attempt. Check the store connection, then click Process due jobs or Queue stock sync to try again. Stock sync also queues again automatically on the next scheduler run when its saved snapshot was cleared.</p>
            <ul>{failedJobs.map(job => <li key={job.id}>{new Date(job.created_at).toLocaleString()} · {job.job_type}: {job.last_error ?? 'No error text'}</li>)}</ul>
          </div>}
          {!jobsData.jobs.length ? <p>No outbound sync jobs for this location.</p> : <table>
            <thead><tr><th>Created</th><th>Type</th><th>Status</th><th>Attempts</th><th>Next attempt</th><th>Sent</th><th>Last error</th></tr></thead>
            <tbody>{jobsData.jobs.map(job => <tr key={job.id}>
              <td>{new Date(job.created_at).toLocaleString()}</td>
              <td>{job.job_type}</td>
              <td>{job.status}</td>
              <td>{job.attempts} / {job.max_attempts}</td>
              <td>{job.next_attempt_at ? new Date(job.next_attempt_at).toLocaleString() : '-'}</td>
              <td>{job.sent_at ? new Date(job.sent_at).toLocaleString() : '-'}</td>
              <td>{job.last_error ?? '-'}</td>
            </tr>)}</tbody>
          </table>}
          {jobsData.notes.map((note, index) => <p key={index}>{note}</p>)}
        </>}
      </section>
    </section>
  );
}
