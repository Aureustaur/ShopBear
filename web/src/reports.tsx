import { useEffect, useState } from 'react';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type Expense = {
  id: string; expense_date: string; vendor_name: string | null; category: string; description: string;
  amount: string; tax_amount: string; voided: boolean; void_reason: string | null;
};
type Vendor = { id: string; name: string };
type Pnl = {
  revenue: string; cogs: string; expenses: string; net: string; notes: string[];
  expenses_by_category: { category: string; amount: string; count: number }[];
};
type TaxRow = {
  jurisdiction_level: string; jurisdiction_name: string; rate: string; taxable_base: string; tax_collected: string; invoice_count: number;
  invoice_taxable_base: string; invoice_tax_collected: string; pos_taxable_base: string; pos_tax_collected: string; pos_sale_count: number;
};
type TaxReport = { rows: TaxRow[]; total_tax_collected: string; note: string };
type ValuationRow = { sku: string; name: string; bulk_quantity: string; average_cost: string; serialized_units: number; value: string };
type Valuation = { rows: ValuationRow[]; total_value: string; method: string };

const categories = ['rent', 'utilities', 'insurance', 'supplies', 'parts_purchase', 'fees', 'other'] as const;
const msg = (error: unknown) => error instanceof Error ? error.message : 'Request failed.';
const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const today = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${today().slice(0, 8)}01`;

export function Reports({ locationId, canExpenseWrite, canExpenseManage, canReports, request, onBusyChange }: {
  locationId: string | null; canExpenseWrite: boolean; canExpenseManage: boolean; canReports: boolean; request: Request; onBusyChange: (busy: boolean) => void;
}) {
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [draft, setDraft] = useState({ expense_date: today(), vendor_id: '', category: 'other', description: '', amount: '', tax_amount: '' });
  const [pnl, setPnl] = useState<Pnl | null>(null);
  const [tax, setTax] = useState<TaxReport | null>(null);
  const [valuation, setValuation] = useState<Valuation | null>(null);
  const [asOf, setAsOf] = useState(today());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [voidingId, setVoidingId] = useState<string | null>(null);
  const [voidReason, setVoidReason] = useState('');

  async function run(action: () => Promise<void>) {
    setBusy(true); onBusyChange(true); setError(null);
    try { await action(); } catch (caught) { setError(msg(caught)); } finally { setBusy(false); onBusyChange(false); }
  }

  useEffect(() => {
    if (!locationId) return;
    void run(async () => {
      if (canExpenseWrite || canExpenseManage) {
        setExpenses(await request<Expense[]>(`/api/v1/expenses?location_id=${locationId}&from=${from}&to=${to}`));
        setVendors(await request<Vendor[]>(`/api/v1/procurement/vendors?location_id=${locationId}`).catch(() => []));
      }
    });
  }, [locationId, from, to]);

  async function addExpense(event: React.FormEvent) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      await request('/api/v1/expenses', json('POST', {
        location_id: locationId, expense_date: draft.expense_date, category: draft.category, description: draft.description,
        amount: draft.amount, ...(draft.tax_amount ? { tax_amount: draft.tax_amount } : {}), ...(draft.vendor_id ? { vendor_id: draft.vendor_id } : {}),
      }));
      setDraft({ ...draft, description: '', amount: '', tax_amount: '' });
      setExpenses(await request<Expense[]>(`/api/v1/expenses?location_id=${locationId}&from=${from}&to=${to}`));
    });
  }

  async function voidExpense(event: React.FormEvent, expense: Expense) {
    event.preventDefault();
    const reason = voidReason.trim();
    if (!reason) return;
    await run(async () => {
      await request(`/api/v1/expenses/${expense.id}/void`, json('POST', { reason }));
      setVoidingId(null); setVoidReason('');
      setExpenses(await request<Expense[]>(`/api/v1/expenses?location_id=${locationId}&from=${from}&to=${to}`));
    });
  }

  async function loadReports() {
    if (!locationId) return;
    await run(async () => {
      const [p, t] = await Promise.all([
        request<Pnl>(`/api/v1/reports/pnl?location_id=${locationId}&from=${from}&to=${to}`),
        request<TaxReport>(`/api/v1/reports/tax-liability?location_id=${locationId}&from=${from}&to=${to}`),
      ]);
      setPnl(p); setTax(t);
      setValuation(await request<Valuation>(`/api/v1/reports/inventory-valuation?location_id=${locationId}&as_of=${asOf}`));
    });
  }

  return (
    <section aria-labelledby="reports-heading">
      <h1 id="reports-heading">Expenses and reports</h1>
      {error && <p role="alert">{error}</p>}
      <div className="toolbar">
        <label className="field">From<input type="date" value={from} onChange={event => setFrom(event.target.value)} /></label>
        <label className="field">To<input type="date" value={to} onChange={event => setTo(event.target.value)} /></label>
      </div>

      {(canExpenseWrite || canExpenseManage) && <>
        <h2>Expenses</h2>
        {canExpenseWrite && <form onSubmit={addExpense} aria-label="Add expense">
          <label className="field">Date<input type="date" required value={draft.expense_date} onChange={event => setDraft({ ...draft, expense_date: event.target.value })} /></label>
          <label className="field">Vendor<select value={draft.vendor_id} onChange={event => setDraft({ ...draft, vendor_id: event.target.value })}><option value="">None</option>{vendors.map(vendor => <option key={vendor.id} value={vendor.id}>{vendor.name}</option>)}</select></label>
          <label className="field">Category<select value={draft.category} onChange={event => setDraft({ ...draft, category: event.target.value })}>{categories.map(item => <option key={item} value={item}>{item.replace('_', ' ')}</option>)}</select></label>
          <label className="field">Description<input required maxLength={400} value={draft.description} onChange={event => setDraft({ ...draft, description: event.target.value })} /></label>
          <label className="field">Amount<input required inputMode="decimal" value={draft.amount} onChange={event => setDraft({ ...draft, amount: event.target.value })} /></label>
          <label className="field">Tax amount<input inputMode="decimal" value={draft.tax_amount} onChange={event => setDraft({ ...draft, tax_amount: event.target.value })} /></label>
          <button type="submit" disabled={busy}>Add expense</button>
        </form>}
        <table>
          <thead><tr><th>Date</th><th>Vendor</th><th>Category</th><th>Description</th><th>Amount</th><th>Tax</th><th>Status</th><th></th></tr></thead>
          <tbody>{expenses.map(expense => <tr key={expense.id}>
            <td>{expense.expense_date}</td><td>{expense.vendor_name ?? '-'}</td><td>{expense.category}</td><td>{expense.description}</td>
            <td>{expense.amount}</td><td>{expense.tax_amount}</td>
            <td>{expense.voided ? `Voided: ${expense.void_reason ?? ''}` : 'Active'}</td>
            <td>{canExpenseManage && !expense.voided && (voidingId === expense.id
              ? <form onSubmit={event => void voidExpense(event, expense)} aria-label={`Void expense ${expense.description}`} className="row-actions">
                <label className="field">Reason for voiding<input required maxLength={400} value={voidReason} disabled={busy} onChange={event => setVoidReason(event.target.value)} /></label>
                <button disabled={busy || !voidReason.trim()}>Confirm void</button>
                <button type="button" className="secondary" disabled={busy} onClick={() => { setVoidingId(null); setVoidReason(''); }}>Cancel</button>
              </form>
              : <button type="button" className="secondary" disabled={busy} onClick={() => { setVoidingId(expense.id); setVoidReason(''); }}>Void</button>)}</td>
          </tr>)}</tbody>
        </table>
      </>}

      {canReports && <>
        <h2>Reports</h2>
        <button type="button" onClick={() => void loadReports()} disabled={busy}>Run P&amp;L and tax report</button>
        {pnl && <section aria-label="P and L summary">
          <h3>P&amp;L summary</h3>
          <dl>
            <dt>Revenue</dt><dd>{pnl.revenue}</dd>
            <dt>COGS</dt><dd>{pnl.cogs}</dd>
            <dt>Expenses</dt><dd>{pnl.expenses}</dd>
            <dt>Net</dt><dd>{pnl.net}</dd>
          </dl>
          <p>{pnl.notes.join(' ')}</p>
        </section>}
        {tax && <section aria-label="Tax liability">
          <h3>Tax liability by jurisdiction</h3>
          <table>
            <thead><tr><th>Level</th><th>Jurisdiction</th><th>Rate</th><th>Invoice tax</th><th>POS tax (net)</th><th>Taxable base</th><th>Tax collected</th><th>Invoices</th><th>POS sales</th></tr></thead>
            <tbody>{tax.rows.map(row => <tr key={`${row.jurisdiction_level}-${row.jurisdiction_name}-${row.rate}`}>
              <td>{row.jurisdiction_level}</td><td>{row.jurisdiction_name}</td><td>{row.rate}</td><td>{row.invoice_tax_collected}</td><td>{row.pos_tax_collected}</td><td>{row.taxable_base}</td><td>{row.tax_collected}</td><td>{row.invoice_count}</td><td>{row.pos_sale_count}</td>
            </tr>)}</tbody>
          </table>
          <p>Total: {tax.total_tax_collected}. {tax.note}</p>
        </section>}
        <h3>Inventory valuation</h3>
        <label className="field">As of<input type="date" value={asOf} onChange={event => setAsOf(event.target.value)} /></label>
        <button type="button" onClick={() => void loadReports()} disabled={busy}>Refresh valuation</button>
        {valuation && <section aria-label="Inventory valuation">
          <table>
            <thead><tr><th>SKU</th><th>Name</th><th>Quantity</th><th>Average cost</th><th>Serialized units</th><th>Value</th></tr></thead>
            <tbody>{valuation.rows.map(row => <tr key={row.sku}>
              <td>{row.sku}</td><td>{row.name}</td><td>{row.bulk_quantity}</td><td>{row.average_cost}</td><td>{row.serialized_units}</td><td>{row.value}</td>
            </tr>)}</tbody>
          </table>
          <p>Total value: {valuation.total_value}. {valuation.method}</p>
        </section>}
      </>}
    </section>
  );
}
