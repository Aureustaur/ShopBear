import { useEffect, useState } from 'react';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type Tab = 'invoices' | 'tax';
type Level = 'state' | 'county' | 'city';
type ProductType = 'part_bulk' | 'part_serialized' | 'service' | 'non_inventory';
type InvoiceSummary = {
  id: string; number: string; customer_name: string; total: string; balance_due: string; voided: boolean; created_at: string;
};
type InvoiceLine = {
  id: string; line_no: number; product_type: ProductType; description: string; quantity: string; unit_price: string;
  unit_cost: string | null; line_subtotal: string; taxable: boolean; tax_amount: string;
};
type TaxLine = {
  id: string; jurisdiction_level: Level; jurisdiction_name: string; rate: string; taxable_amount: string; tax_amount: string;
};
type Payment = { id: string; amount: string; method: string; reference: string | null; created_at: string };
type DepositApplication = {
  id: string; deposit_id: string; invoice_id: string; amount: string; unapplied: string; method: string; reference: string | null;
  deposit_created_at: string; created_at: string;
};
type DepositRefund = {
  id: string; deposit_id: string; amount: string; method: string; reference: string | null; created_at: string;
};
type Deposit = {
  id: string; customer_id: string | null; amount: string; method: string; reference: string | null;
  applied: string; unapplied: string; refunded: string; remaining: string; refunds: DepositRefund[]; created_at: string;
};
type Delivery = {
  id: string; to_email: string; subject: string; status: 'pending' | 'sending' | 'sent' | 'failed'; attempts: number;
  last_error: string | null; note: string | null; created_at: string; sent_at: string | null;
};
type Invoice = Omit<InvoiceSummary, 'voided'> & {
  customer_id: string | null; customer_tax_exempt: boolean; location_name: string;
  location_jurisdiction: { state: string | null; county: string | null; city: string | null };
  subtotal: string; tax_total: string; lines: InvoiceLine[]; tax_lines: TaxLine[]; payments: Payment[]; deposits: DepositApplication[];
  voided: { reason: string | null; created_at: string } | boolean | null;
};
type Product = { id: string; name: string; sku: string; product_type: ProductType; default_sale_price: string; default_cost: string };
type Customer = { id: string; display_name: string; tax_exempt: boolean; email: string | null };
type RuleRow = { level: Level; name: string; rate: string; effective_from: string; effective_to: string };
type TaxRuleApi = { level: Level; name: string; rate: string; effective_from: string; effective_to: string | null };
type Taxability = { product_type: ProductType; taxable: boolean }[];
type LineDraft = { product_id: string; product_type: ProductType; description: string; quantity: string; unit_price: string; unit_cost: string };

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const msg = (error: unknown) => error instanceof Error ? error.message : 'Request failed.';
const emptyLine = (): LineDraft => ({ product_id: '', product_type: 'non_inventory', description: '', quantity: '1', unit_price: '', unit_cost: '' });

export function Invoices({ locationId, canWrite, canTax, request, onBusyChange }: {
  locationId: string | null; canWrite: boolean; canTax: boolean; request: Request; onBusyChange: (busy: boolean) => void;
}) {
  const [tab, setTab] = useState<Tab>('invoices');
  const [invoices, setInvoices] = useState<InvoiceSummary[]>([]);
  const [selected, setSelected] = useState<Invoice | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customerId, setCustomerId] = useState('');
  const [applyDeposits, setApplyDeposits] = useState(true);
  const [lines, setLines] = useState<LineDraft[]>([emptyLine()]);
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState('cash');
  const [payReference, setPayReference] = useState('');
  const [deposits, setDeposits] = useState<Deposit[]>([]);
  const [depositCustomerId, setDepositCustomerId] = useState('');
  const [depositAmount, setDepositAmount] = useState('');
  const [depositMethod, setDepositMethod] = useState('cash');
  const [depositReference, setDepositReference] = useState('');
  const [applyDepositId, setApplyDepositId] = useState('');
  const [applyDepositAmount, setApplyDepositAmount] = useState('');
  const [unapplyApplicationId, setUnapplyApplicationId] = useState('');
  const [unapplyAmount, setUnapplyAmount] = useState('');
  const [unapplyReason, setUnapplyReason] = useState('');
  const [refundDepositId, setRefundDepositId] = useState('');
  const [refundAmount, setRefundAmount] = useState('');
  const [refundMethod, setRefundMethod] = useState('cash');
  const [refundReference, setRefundReference] = useState('');
  const [voidReason, setVoidReason] = useState('');
  const [emailTo, setEmailTo] = useState('');
  const [emailNote, setEmailNote] = useState('');
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [taxability, setTaxability] = useState<Taxability>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const location = locationId ? `location_id=${encodeURIComponent(locationId)}` : '';

  async function reload(signal?: AbortSignal) {
    if (!locationId) return;
    const [inv, p, c, d] = await Promise.all([
      request<InvoiceSummary[]>(`/api/v1/invoices?${location}`, { signal }),
      request<Product[]>(`/api/v1/inventory/products?${location}`, { signal }),
      request<Customer[]>(`/api/v1/customers?${location}`, { signal }),
      request<Deposit[]>(`/api/v1/invoice-deposits?${location}`, { signal }),
    ]);
    setInvoices(inv);
    setProducts(p);
    setCustomers(c);
    setDeposits(d);
    if (canTax) {
      const [ruleRows, taxabilityRows] = await Promise.all([
        request<TaxRuleApi[]>(`/api/v1/tax/rules?${location}`, { signal }),
        request<Taxability>(`/api/v1/tax/taxability?${location}`, { signal }),
      ]);
      setRules(ruleRows.map(rule => ({
        level: rule.level, name: rule.name, rate: String(Number(rule.rate)), effective_from: rule.effective_from, effective_to: rule.effective_to ?? '',
      })));
      setTaxability(taxabilityRows);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    setSelected(null);
    setApplyDeposits(true);
    setDepositCustomerId('');
    setDepositAmount('');
    setDepositReference('');
    setRefundDepositId('');
    setRefundAmount('');
    setRefundReference('');
    setUnapplyApplicationId('');
    setUnapplyAmount('');
    setUnapplyReason('');
    reload(controller.signal).catch(err => { if (!controller.signal.aborted) setError(msg(err)); });
    return () => controller.abort();
  }, [locationId, canTax]);

  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);

  async function run(action: () => Promise<void>, done: string) {
    setBusy(true); setError(null); setMessage(null);
    try {
      await action();
      await reload();
      setMessage(done);
    } catch (err) { setError(msg(err)); } finally { setBusy(false); }
  }

  async function loadDeliveries(id: string): Promise<Delivery[]> {
    return request<Delivery[]>(`/api/v1/invoices/${encodeURIComponent(id)}/deliveries`);
  }

  async function openInvoice(id: string) {
    setError(null); setMessage(null);
    try {
      const [invoice, history] = await Promise.all([
        request<Invoice>(`/api/v1/invoices/${encodeURIComponent(id)}`),
        loadDeliveries(id),
      ]);
      setSelected(invoice);
      setPayAmount(invoice.balance_due);
      setApplyDepositId('');
      setApplyDepositAmount('');
      setUnapplyApplicationId('');
      setUnapplyAmount('');
      setUnapplyReason('');
      setVoidReason('');
      setEmailTo(customers.find(customer => customer.id === invoice.customer_id)?.email ?? '');
      setEmailNote('');
      setDeliveries(history);
    } catch (err) { setError(msg(err)); }
  }

  function pickProduct(index: number, productId: string) {
    const product = products.find(item => item.id === productId);
    setLines(current => current.map((line, i) => {
      if (i !== index) return line;
      if (!product) return { ...line, product_id: '' };
      return {
        ...line, product_id: product.id, product_type: product.product_type, description: product.name,
        unit_price: String(Number(product.default_sale_price)), unit_cost: String(Number(product.default_cost)),
      };
    }));
  }

  const tabButton = (name: Tab, label: string) =>
    <button type="button" className={tab === name ? '' : 'secondary'} aria-pressed={tab === name} onClick={() => setTab(name)}>{label}</button>;
  const customerName = (id: string | null) => id ? customers.find(customer => customer.id === id)?.display_name ?? 'Customer' : 'Walk-in customer';
  const applicableDeposits = selected
    ? deposits.filter(deposit => Number(deposit.remaining) > 0 && (deposit.customer_id === null || deposit.customer_id === selected.customer_id))
    : [];
  const netApplied = (deposit: DepositApplication) => Math.round((Number(deposit.amount) - Number(deposit.unapplied)) * 100);
  const appliedDepositTotal = selected
    ? (selected.deposits.reduce((sum, deposit) => sum + netApplied(deposit), 0) / 100).toFixed(2)
    : '0.00';
  const unapplicableDeposits = selected ? selected.deposits.filter(deposit => netApplied(deposit) > 0) : [];
  const refundableDeposits = deposits.filter(deposit => Number(deposit.remaining) > 0);
  const depositRefunds = deposits
    .flatMap(deposit => deposit.refunds.map(refund => ({ deposit, refund })))
    .sort((a, b) => new Date(b.refund.created_at).getTime() - new Date(a.refund.created_at).getTime());

  return <main className="page">
    <h1>Invoices and tax</h1>
    {error && <p className="error" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {canTax && <div className="shell-nav" aria-label="Invoice tabs">{tabButton('invoices', 'Invoices')}{tabButton('tax', 'Tax settings')}</div>}

    {tab === 'invoices' && <>
      <section>
        <h2>New invoice</h2>
        {!canWrite && <p>You can view invoices but not create them.</p>}
        {canWrite && <form onSubmit={(event) => { event.preventDefault(); if (!locationId) return; void run(async () => {
          const payload = {
            location_id: locationId,
            apply_deposits: applyDeposits,
            ...(customerId ? { customer_id: customerId } : {}),
            lines: lines.map(line => line.product_id
              ? {
                  product_id: line.product_id, quantity: line.quantity, unit_price: line.unit_price,
                  ...(line.description ? { description: line.description } : {}),
                  ...(line.unit_cost ? { unit_cost: line.unit_cost } : {}),
                }
              : {
                  product_type: line.product_type, description: line.description, quantity: line.quantity,
                  unit_price: line.unit_price, ...(line.unit_cost ? { unit_cost: line.unit_cost } : {}),
                }),
          };
          const created = await request<Invoice>('/api/v1/invoices', json('POST', payload));
          setLines([emptyLine()]); setCustomerId(''); setApplyDeposits(true);
          setSelected(created); setPayAmount(created.balance_due);
          setApplyDepositId(''); setApplyDepositAmount('');
          setEmailTo(customers.find(customer => customer.id === created.customer_id)?.email ?? '');
          setEmailNote(''); setDeliveries([]);
        }, 'Invoice created.'); }}>
          <label>Customer<select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
            <option value="">Walk-in customer</option>
            {customers.map(customer => <option key={customer.id} value={customer.id}>{customer.display_name}{customer.tax_exempt ? ' (tax exempt)' : ''}</option>)}
          </select></label>
          <label><input type="checkbox" checked={applyDeposits} onChange={(e) => setApplyDeposits(e.target.checked)} /> Apply available customer deposits automatically</label>
          <p>Uses this customer's deposits at this location, oldest first. Walk-in deposits are applied manually.</p>
          <table><thead><tr><th>Product</th><th>Type</th><th>Description</th><th>Qty</th><th>Unit price</th><th>Unit cost</th><th /></tr></thead><tbody>
            {lines.map((line, index) => <tr key={index}>
              <td><select aria-label="Product" value={line.product_id} onChange={(e) => pickProduct(index, e.target.value)}>
                <option value="">Manual line</option>
                {products.map(product => <option key={product.id} value={product.id}>{product.sku} {product.name}</option>)}
              </select></td>
              <td><select aria-label="Item type" value={line.product_type} disabled={line.product_id !== ''} onChange={(e) => setLines(current => current.map((x, i) => i === index ? { ...x, product_type: e.target.value as ProductType } : x))}>
                <option value="part_bulk">Part (bulk)</option><option value="part_serialized">Part (serialized)</option>
                <option value="service">Labor / service</option><option value="non_inventory">Non-inventory</option>
              </select></td>
              <td><input aria-label="Description" value={line.description} onChange={(e) => setLines(current => current.map((x, i) => i === index ? { ...x, description: e.target.value } : x))} /></td>
              <td><input aria-label="Quantity" inputMode="decimal" value={line.quantity} onChange={(e) => setLines(current => current.map((x, i) => i === index ? { ...x, quantity: e.target.value } : x))} /></td>
              <td><input aria-label="Unit price" inputMode="decimal" value={line.unit_price} onChange={(e) => setLines(current => current.map((x, i) => i === index ? { ...x, unit_price: e.target.value } : x))} /></td>
              <td><input aria-label="Unit cost" inputMode="decimal" value={line.unit_cost} onChange={(e) => setLines(current => current.map((x, i) => i === index ? { ...x, unit_cost: e.target.value } : x))} /></td>
              <td><button type="button" className="secondary" onClick={() => setLines(current => current.filter((_, i) => i !== index))}>Remove</button></td>
            </tr>)}
          </tbody></table>
          <button type="button" className="secondary" onClick={() => setLines(current => [...current, emptyLine()])}>Add line</button>
          <button type="submit" disabled={busy || !lines.length}>Create invoice</button>
        </form>}
      </section>

      {selected && <section aria-label="Invoice detail">
        <h2>Invoice No. {selected.number}{selected.voided ? ' (void)' : ''}</h2>
        <p>{selected.customer_name}{selected.customer_tax_exempt ? ' (tax exempt)' : ''} at {selected.location_name}.</p>
        <p>Jurisdiction: {Object.entries(selected.location_jurisdiction).map(([key, value]) => `${key} ${value ?? '-'}`).join(', ')}.</p>
        {selected.voided && typeof selected.voided === 'object' && <p role="status">Voided: {selected.voided.reason ?? 'No reason'}</p>}
        <table><thead><tr><th>Line</th><th>Description</th><th>Type</th><th>Qty</th><th>Unit price</th><th>Unit cost</th><th>Taxable</th><th>Subtotal</th><th>Tax</th></tr></thead><tbody>
          {selected.lines.map(line => <tr key={line.id}>
            <td>{line.line_no}</td><td>{line.description}</td><td>{line.product_type}</td><td>{line.quantity}</td>
            <td>{line.unit_price}</td><td>{line.unit_cost ?? '-'}</td><td>{line.taxable ? 'Yes' : 'No'}</td>
            <td>{line.line_subtotal}</td><td>{line.tax_amount}</td>
          </tr>)}
        </tbody></table>
        <h3>Tax breakdown</h3>
        {selected.tax_lines.length === 0 ? <p>No tax on this invoice.</p> :
          <table><thead><tr><th>Level</th><th>Jurisdiction</th><th>Rate</th><th>Taxable amount</th><th>Tax</th></tr></thead><tbody>
            {selected.tax_lines.map(line => <tr key={line.id}>
              <td>{line.jurisdiction_level}</td><td>{line.jurisdiction_name}</td><td>{line.rate}</td>
              <td>{line.taxable_amount}</td><td>{line.tax_amount}</td>
            </tr>)}
          </tbody></table>}
        <dl>
          <dt>Subtotal</dt><dd>{selected.subtotal}</dd>
          <dt>Tax</dt><dd>{selected.tax_total}</dd>
          <dt>Total</dt><dd>{selected.total}</dd>
          <dt>Deposits applied</dt><dd>{appliedDepositTotal}</dd>
          <dt>Balance due</dt><dd>{selected.balance_due}</dd>
        </dl>
        <div className="row-actions">
          <a href={`/api/v1/invoices/${encodeURIComponent(selected.id)}/pdf`}>Download PDF</a>
          <a href={`/api/v1/invoices/${encodeURIComponent(selected.id)}/print`} target="_blank" rel="noopener noreferrer">Print invoice</a>
        </div>
        {canWrite && <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
          await request<Delivery>(`/api/v1/invoices/${encodeURIComponent(selected.id)}/email`, json('POST', {
            ...(emailTo.trim() ? { to: emailTo.trim() } : {}),
            ...(emailNote.trim() ? { note: emailNote.trim() } : {}),
          }));
          setDeliveries(await loadDeliveries(selected.id));
          setEmailNote('');
        }, 'Email queued.'); }}>
          <h3>Email invoice</h3>
          <label>Recipient<input type="email" value={emailTo} placeholder="Customer email" onChange={(e) => setEmailTo(e.target.value)} /></label>
          <label>Note<input value={emailNote} maxLength={2000} onChange={(e) => setEmailNote(e.target.value)} /></label>
          <button type="submit" disabled={busy}>Email invoice</button>
        </form>}
        <h3>Email history</h3>
        {deliveries.length === 0 ? <p>No emails queued yet.</p> :
          <table><thead><tr><th>To</th><th>Status</th><th>Attempts</th><th>Created</th><th>Sent</th><th>Last error</th></tr></thead><tbody>
            {deliveries.map(delivery => <tr key={delivery.id}>
              <td>{delivery.to_email}</td><td>{delivery.status}</td><td>{delivery.attempts}</td>
              <td>{new Date(delivery.created_at).toLocaleString()}</td>
              <td>{delivery.sent_at ? new Date(delivery.sent_at).toLocaleString() : '-'}</td>
              <td>{delivery.last_error ?? '-'}</td>
            </tr>)}
          </tbody></table>}
        <button type="button" className="secondary" onClick={() => { void loadDeliveries(selected.id).then(setDeliveries).catch(err => setError(msg(err))); }}>Refresh email history</button>
        <h3>Payments</h3>
        {selected.payments.length === 0 ? <p>No payments yet.</p> :
          <table><thead><tr><th>Amount</th><th>Method</th><th>Reference</th></tr></thead><tbody>
            {selected.payments.map(payment => <tr key={payment.id}><td>{payment.amount}</td><td>{payment.method}</td><td>{payment.reference ?? '-'}</td></tr>)}
          </tbody></table>}
        <h3>Deposits applied</h3>
        {selected.deposits.length === 0 ? <p>No deposits applied.</p> :
          <table><thead><tr><th>Deposit date</th><th>Method</th><th>Reference</th><th>Applied</th><th>Unapplied</th></tr></thead><tbody>
            {selected.deposits.map(deposit => <tr key={deposit.id}>
              <td>{new Date(deposit.deposit_created_at).toLocaleDateString()}</td><td>{deposit.method}</td>
              <td>{deposit.reference ?? '-'}</td><td>{deposit.amount}</td><td>{deposit.unapplied}</td>
            </tr>)}
          </tbody></table>}
        {canWrite && unapplicableDeposits.length > 0 && <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
          const updated = await request<Invoice>(`/api/v1/invoices/${encodeURIComponent(selected.id)}/deposits/unapply`, json('POST', {
            application_id: unapplyApplicationId, amount: unapplyAmount,
            ...(unapplyReason.trim() ? { reason: unapplyReason.trim() } : {}),
          }));
          setSelected(updated); setUnapplyApplicationId(''); setUnapplyAmount(''); setUnapplyReason('');
        }, 'Deposit unapplied. The money is back on the deposit balance.'); }}>
          <h3>Unapply deposit</h3>
          <p>Unapplying raises the invoice balance due and returns the money to the deposit balance. Refund it from the Deposits section.</p>
          <label>Applied deposit<select required value={unapplyApplicationId} onChange={(e) => {
            const id = e.target.value;
            setUnapplyApplicationId(id);
            const chosen = unapplicableDeposits.find(deposit => deposit.id === id);
            if (chosen) setUnapplyAmount((netApplied(chosen) / 100).toFixed(2));
          }}>
            <option value="" disabled>Choose an applied deposit</option>
            {unapplicableDeposits.map(deposit => <option key={deposit.id} value={deposit.id}>
              {deposit.method} {deposit.amount} applied ({(netApplied(deposit) / 100).toFixed(2)} remaining applied)
            </option>)}
          </select></label>
          <label>Amount<input inputMode="decimal" value={unapplyAmount} onChange={(e) => setUnapplyAmount(e.target.value)} required /></label>
          <label>Reason<input value={unapplyReason} onChange={(e) => setUnapplyReason(e.target.value)} /></label>
          <button type="submit" className="secondary" disabled={busy || !unapplyApplicationId}>Unapply deposit</button>
        </form>}
        {canWrite && !selected.voided && <>
          <h3>Apply deposit</h3>
          {applicableDeposits.length === 0 ? <p>No deposits with a remaining balance for this customer.</p> :
            <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
              const updated = await request<Invoice>(`/api/v1/invoices/${encodeURIComponent(selected.id)}/deposits`, json('POST', {
                deposit_id: applyDepositId, amount: applyDepositAmount,
              }));
              setSelected(updated); setApplyDepositId(''); setApplyDepositAmount('');
            }, 'Deposit applied.'); }}>
              <label>Deposit<select required value={applyDepositId} onChange={(e) => {
                const id = e.target.value;
                setApplyDepositId(id);
                const chosen = deposits.find(deposit => deposit.id === id);
                if (chosen) {
                  const remainingCents = Math.round(Number(chosen.remaining) * 100);
                  const balanceCents = Math.round(Number(selected.balance_due) * 100);
                  setApplyDepositAmount((Math.min(remainingCents, balanceCents) / 100).toFixed(2));
                }
              }}>
                <option value="" disabled>Choose a deposit</option>
                {applicableDeposits.map(deposit => <option key={deposit.id} value={deposit.id}>
                  {customerName(deposit.customer_id)} - {deposit.method} {deposit.amount} ({deposit.remaining} remaining)
                </option>)}
              </select></label>
              <label>Amount<input inputMode="decimal" value={applyDepositAmount} onChange={(e) => setApplyDepositAmount(e.target.value)} required /></label>
              <button type="submit" disabled={busy || !applyDepositId || Number(selected.balance_due) <= 0}>Apply deposit</button>
            </form>}
        </>}
        {canWrite && !selected.voided && <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
          const updated = await request<Invoice>(`/api/v1/invoices/${encodeURIComponent(selected.id)}/payments`, json('POST', {
            amount: payAmount, method: payMethod, ...(payReference ? { reference: payReference } : {}),
          }));
          setSelected(updated); setPayAmount(updated.balance_due); setPayReference('');
        }, 'Payment recorded.'); }}>
          <label>Amount<input inputMode="decimal" value={payAmount} onChange={(e) => setPayAmount(e.target.value)} required /></label>
          <label>Method<select value={payMethod} onChange={(e) => setPayMethod(e.target.value)}>
            <option value="cash">Cash</option><option value="card">Card</option><option value="check">Check</option>
            <option value="bank_transfer">Bank transfer</option><option value="other">Other</option>
          </select></label>
          <label>Reference<input value={payReference} onChange={(e) => setPayReference(e.target.value)} /></label>
          <button type="submit" disabled={busy || Number(selected.balance_due) <= 0}>Record payment</button>
        </form>}
        {canWrite && !selected.voided && <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
          const updated = await request<Invoice>(`/api/v1/invoices/${encodeURIComponent(selected.id)}/void`, json('POST', { reason: voidReason || null }));
          setSelected(updated);
        }, 'Invoice voided.'); }}>
          <label>Void reason<input value={voidReason} onChange={(e) => setVoidReason(e.target.value)} /></label>
          <button type="submit" className="secondary" disabled={busy}>Void invoice</button>
        </form>}
      </section>}

      <section>
        <h2>Deposits</h2>
        <p>Record a deposit before or after an invoice. Apply it on an invoice to reduce the balance due. Refund any unapplied balance back to the customer.</p>
        {canWrite && <form onSubmit={(event) => { event.preventDefault(); if (!locationId) return; void run(async () => {
          await request<Deposit>('/api/v1/invoice-deposits', json('POST', {
            location_id: locationId, amount: depositAmount, method: depositMethod,
            ...(depositCustomerId ? { customer_id: depositCustomerId } : {}),
            ...(depositReference ? { reference: depositReference } : {}),
          }));
          setDepositCustomerId(''); setDepositAmount(''); setDepositReference('');
        }, 'Deposit recorded.'); }}>
          <label>Customer<select value={depositCustomerId} onChange={(e) => setDepositCustomerId(e.target.value)}>
            <option value="">Walk-in customer</option>
            {customers.map(customer => <option key={customer.id} value={customer.id}>{customer.display_name}</option>)}
          </select></label>
          <label>Amount<input inputMode="decimal" value={depositAmount} onChange={(e) => setDepositAmount(e.target.value)} required /></label>
          <label>Method<select value={depositMethod} onChange={(e) => setDepositMethod(e.target.value)}>
            <option value="cash">Cash</option><option value="card">Card</option><option value="check">Check</option>
            <option value="bank_transfer">Bank transfer</option><option value="other">Other</option>
          </select></label>
          <label>Reference<input value={depositReference} onChange={(e) => setDepositReference(e.target.value)} /></label>
          <button type="submit" disabled={busy}>Record deposit</button>
        </form>}
        {deposits.length === 0 ? <p>No deposits at this location.</p> :
          <table><thead><tr><th>Customer</th><th>Amount</th><th>Applied</th><th>Unapplied</th><th>Refunded</th><th>Remaining</th><th>Method</th><th>Reference</th><th>Created</th></tr></thead><tbody>
            {deposits.map(deposit => <tr key={deposit.id}>
              <td>{customerName(deposit.customer_id)}</td><td>{deposit.amount}</td><td>{deposit.applied}</td><td>{deposit.unapplied}</td><td>{deposit.refunded}</td><td>{deposit.remaining}</td>
              <td>{deposit.method}</td><td>{deposit.reference ?? '-'}</td><td>{new Date(deposit.created_at).toLocaleString()}</td>
            </tr>)}
          </tbody></table>}
        {canWrite && <>
          <h3>Refund unapplied deposit</h3>
          {refundableDeposits.length === 0 ? <p>No deposits with an unapplied balance to refund.</p> :
            <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
              await request<DepositRefund>(`/api/v1/invoice-deposits/${encodeURIComponent(refundDepositId)}/refunds`, json('POST', {
                amount: refundAmount, method: refundMethod,
                ...(refundReference ? { reference: refundReference } : {}),
              }));
              setRefundDepositId(''); setRefundAmount(''); setRefundReference('');
            }, 'Deposit refunded.'); }}>
              <label>Deposit<select required value={refundDepositId} onChange={(e) => {
                const id = e.target.value;
                setRefundDepositId(id);
                const chosen = deposits.find(deposit => deposit.id === id);
                if (chosen) setRefundAmount(chosen.remaining);
              }}>
                <option value="" disabled>Choose a deposit</option>
                {refundableDeposits.map(deposit => <option key={deposit.id} value={deposit.id}>
                  {customerName(deposit.customer_id)} - {deposit.method} {deposit.amount} ({deposit.remaining} unapplied)
                </option>)}
              </select></label>
              <label>Amount<input inputMode="decimal" value={refundAmount} onChange={(e) => setRefundAmount(e.target.value)} required /></label>
              <label>Refund method<select value={refundMethod} onChange={(e) => setRefundMethod(e.target.value)}>
                <option value="cash">Cash</option><option value="card">Card</option><option value="check">Check</option>
                <option value="bank_transfer">Bank transfer</option><option value="other">Other</option>
              </select></label>
              <label>Reference<input value={refundReference} onChange={(e) => setRefundReference(e.target.value)} /></label>
              <button type="submit" disabled={busy || !refundDepositId}>Refund deposit</button>
            </form>}
          <h3>Deposit refund ledger</h3>
          {depositRefunds.length === 0 ? <p>No deposit refunds at this location.</p> :
            <table><thead><tr><th>Refunded</th><th>Customer</th><th>Amount</th><th>Method</th><th>Reference</th></tr></thead><tbody>
              {depositRefunds.map(({ deposit, refund }) => <tr key={refund.id}>
                <td>{new Date(refund.created_at).toLocaleString()}</td><td>{customerName(deposit.customer_id)}</td>
                <td>{refund.amount}</td><td>{refund.method}</td><td>{refund.reference ?? '-'}</td>
              </tr>)}
            </tbody></table>}
        </>}
      </section>

      <section>
        <h2>Recent invoices</h2>
        <table><thead><tr><th>No.</th><th>Customer</th><th>Total</th><th>Balance due</th><th>Status</th><th /></tr></thead><tbody>
          {invoices.map(invoice => <tr key={invoice.id}>
            <td>{invoice.number}</td><td>{invoice.customer_name}</td><td>{invoice.total}</td><td>{invoice.balance_due}</td>
            <td>{invoice.voided ? 'Void' : 'Issued'}</td>
            <td><button type="button" className="secondary" onClick={() => void openInvoice(invoice.id)}>View</button></td>
          </tr>)}
        </tbody></table>
        <p>{invoices.length} invoice(s) at this location.</p>
      </section>
    </>}

    {tab === 'tax' && canTax && <>
      <section>
        <h2>Tax rules</h2>
        <p>Rules apply when the jurisdiction name matches the location's state (region), county, or city. Rates use 0 to 1, for example 0.0725.</p>
        <table><thead><tr><th>Level</th><th>Jurisdiction name</th><th>Rate</th><th>Effective from</th><th>Effective to</th><th /></tr></thead><tbody>
          {rules.map((rule, index) => <tr key={index}>
            <td><select aria-label="Level" value={rule.level} onChange={(e) => setRules(current => current.map((x, i) => i === index ? { ...x, level: e.target.value as Level } : x))}>
              <option value="state">State</option><option value="county">County</option><option value="city">City</option>
            </select></td>
            <td><input aria-label="Jurisdiction name" value={rule.name} onChange={(e) => setRules(current => current.map((x, i) => i === index ? { ...x, name: e.target.value } : x))} /></td>
            <td><input aria-label="Rate" inputMode="decimal" value={rule.rate} onChange={(e) => setRules(current => current.map((x, i) => i === index ? { ...x, rate: e.target.value } : x))} /></td>
            <td><input aria-label="Effective from" type="date" value={rule.effective_from} onChange={(e) => setRules(current => current.map((x, i) => i === index ? { ...x, effective_from: e.target.value } : x))} /></td>
            <td><input aria-label="Effective to" type="date" value={rule.effective_to} onChange={(e) => setRules(current => current.map((x, i) => i === index ? { ...x, effective_to: e.target.value } : x))} /></td>
            <td><button type="button" className="secondary" onClick={() => setRules(current => current.filter((_, i) => i !== index))}>Remove</button></td>
          </tr>)}
        </tbody></table>
        <button type="button" className="secondary" onClick={() => setRules(current => [...current, { level: 'state', name: '', rate: '', effective_from: new Date().toISOString().slice(0, 10), effective_to: '' }])}>Add rule</button>
        <button type="button" disabled={busy || !locationId} onClick={() => { void run(async () => {
          await request('/api/v1/tax/rules', json('PUT', {
            location_id: locationId,
            rules: rules.map(rule => ({
              level: rule.level, name: rule.name, rate: rule.rate, effective_from: rule.effective_from,
              ...(rule.effective_to ? { effective_to: rule.effective_to } : {}),
            })),
          }));
        }, 'Tax rules saved.'); }}>Save rules</button>
      </section>

      <section>
        <h2>Item taxability</h2>
        <p>Labor and non-inventory items are not taxable by default. Physical parts are taxable by default.</p>
        {taxability.map(item => <label key={item.product_type}>
          <input type="checkbox" checked={item.taxable} onChange={(e) => setTaxability(current => current.map(x => x.product_type === item.product_type ? { ...x, taxable: e.target.checked } : x))} />
          {' '}{item.product_type}
        </label>)}
        <button type="button" disabled={busy || !locationId} onClick={() => { void run(async () => {
          await request('/api/v1/tax/taxability', json('PUT', { location_id: locationId, items: taxability }));
        }, 'Taxability saved.'); }}>Save taxability</button>
      </section>
    </>}
  </main>;
}
