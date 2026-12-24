import { useEffect, useState } from 'react';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type Order = {
  id: string; source: string; external_id: string; status: string; customer_name: string; currency_code: string;
  total: string; received_at: string; shipped_at: string | null; returned_at: string | null; line_count: number;
};
type StatusFilter = 'open' | 'new' | 'picking' | 'packed' | 'shipped' | 'cancelled' | 'all';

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
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>) {
    setBusy(true); onBusyChange(true); setError(null);
    try { await action(); } catch (caught) { setError(msg(caught)); } finally { setBusy(false); onBusyChange(false); }
  }

  useEffect(() => {
    if (!locationId) return;
    void run(async () => {
      setOrders(await request<Order[]>(`/api/v1/fulfillment/orders?location_id=${locationId}&status=${status}`));
    });
  }, [locationId, status]);

  async function advance(order: Order, to: string) {
    if (!locationId) return;
    await run(async () => {
      await request(`/api/v1/fulfillment/orders/${encodeURIComponent(order.id)}/advance?location_id=${locationId}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to }),
      });
      setOrders(await request<Order[]>(`/api/v1/fulfillment/orders?location_id=${locationId}&status=${status}`));
    });
  }

  async function markReturned(order: Order) {
    if (!locationId) return;
    await run(async () => {
      await request(`/api/v1/fulfillment/orders/${encodeURIComponent(order.id)}/return?location_id=${locationId}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      });
      setOrders(await request<Order[]>(`/api/v1/fulfillment/orders?location_id=${locationId}&status=${status}`));
    });
  }

  if (!locationId) return <section aria-labelledby="fulfillment-heading"><h1 id="fulfillment-heading">Fulfillment</h1><p>Choose an active location to view online orders.</p></section>;

  return (
    <section aria-labelledby="fulfillment-heading">
      <h1 id="fulfillment-heading">Fulfillment</h1>
      <p>Online orders from connected stores. Open shows orders that are new, picking, or packed. Mark returned restocks the shipped items once.</p>
      {error && <p role="alert">{error}</p>}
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
          setOrders(await request<Order[]>(`/api/v1/fulfillment/orders?location_id=${locationId}&status=${status}`));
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
          <td>{order.status}{order.returned_at ? ' (returned)' : ''}</td>
          {canWrite && <td className="row-actions">{(nextSteps[order.status] ?? []).map(step =>
            <button key={step.to} type="button" className={step.to === 'cancelled' ? 'secondary' : ''} disabled={busy}
              aria-label={`${step.label}: order ${order.external_id}`} onClick={() => void advance(order, step.to)}>{step.label}</button>)}
            {order.status === 'shipped' && !order.returned_at && <button type="button" className="secondary" disabled={busy}
              aria-label={`Mark returned: order ${order.external_id}`} onClick={() => void markReturned(order)}>Mark returned</button>}</td>}
        </tr>)}</tbody>
      </table>}
    </section>
  );
}
