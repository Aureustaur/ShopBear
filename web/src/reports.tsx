import { Fragment, useCallback, useEffect, useState } from 'react';
import { loadIndependentReports } from './report-loading.js';

type Request = <T>(url: string, init?: RequestInit) => Promise<T>;
type Expense = {
  id: string; expense_date: string; vendor_id: string | null; vendor_name: string | null; category: string; description: string;
  amount: string; tax_amount: string; voided: boolean; void_reason: string | null; receipt_count: number;
};
type ExpenseHistory = {
  id: string; sequence: string; event_type: 'baseline' | 'created' | 'updated' | 'voided'; expense_date: string;
  vendor_id: string | null; category: string; description: string; amount: string; tax_amount: string;
  void_reason: string | null; recorded_at: string;
};
type HistoricalExpenseRow = {
  expense_id: string; expense_date: string; category: string; description: string; amount: string; tax_amount: string;
  event_type: string; recorded_at: string; order_uncertain: boolean;
};
type HistoricalExpenses = {
  location_id: string; from: string | null; to: string | null; as_of: string; rows: HistoricalExpenseRow[];
  total_amount: string; expense_count: number; missing_baseline_count: number; order_uncertain_count: number; notes: string[];
};
type Receipt = { id: string; filename: string; mime_type: string; byte_size: number; created_at: string };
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
type TaxActivityRow = {
  jurisdiction_level: string; jurisdiction_name: string; rate: string; invoice_tax: string; pos_tax: string;
  voided_invoice_tax: string; pos_refund_tax: string; net_tax: string;
};
type TaxActivity = {
  location_id: string; from: string | null; to: string | null; rows: TaxActivityRow[]; total_net_tax: string; notes: string[];
};
type CashFlowRow = { category: string; method: string; amount: string; count: number };
type CashFlow = {
  inflows: CashFlowRow[]; outflows: CashFlowRow[]; inflow_total: string; outflow_total: string; net_cash_flow: string; notes: string[];
};
type EcommerceRevenueRow = {
  source?: string; currency_code: string; order_count: number; gross_revenue: string;
  returned_count: number; returned_revenue: string; net_revenue: string;
};
type EcommerceRevenue = { rows: EcommerceRevenueRow[]; by_currency: EcommerceRevenueRow[]; notes: string[] };
type StoreCredit = {
  opening_balance: string; issued: string; redeemed: string; closing_balance: string;
  issued_count: number; redeemed_count: number; notes: string[];
};
type CustomerDeposits = {
  opening_balance: string; received: string; applied: string; unapplied: string; refunded: string; closing_balance: string;
  received_count: number; applied_count: number; unapplied_count: number; refunded_count: number; notes: string[];
};
type FilingForms = {
  location_name: string; from: string; to: string; form_count: number;
  forms: TaxRow[]; total_tax_collected: string; note: string;
};
type ValuationRow = { sku: string; name: string; bulk_quantity: string; average_cost: string; serialized_units: number; value: string; cost_uncertain: boolean };
type Valuation = { rows: ValuationRow[]; total_value: string; method: string };
type InvoiceReceivableRow = {
  invoice_id: string; number: string; customer_name: string | null; issued_date: string; total: string;
  payments: string; applied: string; unapplied: string; balance_due: string;
};
type InvoiceReceivables = {
  location_id: string; as_of: string; rows: InvoiceReceivableRow[]; outstanding_balance: string; invoice_count: number; notes: string[];
};
type InvoiceAgeRow = {
  invoice_id: string; number: string; customer_name: string | null; issued_date: string;
  age_days: number; bucket: string; balance_due: string;
};
type InvoiceAge = {
  location_id: string; as_of: string; rows: InvoiceAgeRow[]; buckets: { bucket: string; amount: string; count: number }[];
  positive_total: string; negative_total: string; net_total: string; notes: string[];
};
type LiabilityBalances = {
  location_id: string; as_of: string; store_credit_balance: string;
  deposit_balance: string; total_balance: string; notes: string[];
};
type BalanceSheetOpening = {
  location_id: string;
  opening: {
    location_id: string; as_of: string; cash_amount: string; owner_equity_amount: string;
    entered_by: string | null; entered_at: string;
  } | null;
  notes: string[];
};
type BalanceSheet = {
  location_id: string; as_of: string; opening_as_of: string | null;
  opening_cash: string; pos_cash_sales: string; pos_cash_refunds: string;
  owner_contributions: string; owner_draws: string; cash: string;
  invoice_receivables: string; inventory: string; fixed_assets: string; bank_balances: string; total_assets: string;
  store_credit: string; customer_deposits: string;
  sales_tax_collected: string; sales_tax_remitted: string; sales_tax_owed: string;
  vendor_bills_total: string; vendor_bill_payments: string; accounts_payable: string; total_liabilities: string;
  opening_owner_equity: string; owner_equity: string; check: string; notes: string[];
};
type VendorBill = {
  id: string; location_id: string; vendor_id: string; vendor_name: string; bill_date: string; due_date: string | null;
  bill_number: string | null; amount: string; paid_amount: string; balance: string; note: string | null;
  entered_by: string | null; entered_at: string; voided: boolean; void_reason: string | null;
};
type VendorBills = { location_id: string; bills: VendorBill[]; notes: string[] };
type HistoricalVendorBills = {
  location_id: string; as_of: string; total_owed: string; notes: string[];
  bills: { id: string; vendor_id: string; vendor_name: string; bill_date: string; due_date: string | null;
    bill_number: string | null; amount: string; paid: string; balance: string }[];
};
type VendorBillPayment = {
  id: string; location_id: string; bill_id: string; bill_date: string; vendor_name: string; payment_date: string;
  amount: string; note: string | null; entered_by: string | null; entered_at: string;
  voided: boolean; void_reason: string | null;
};
type VendorBillPayments = { location_id: string; payments: VendorBillPayment[]; notes: string[] };
type FixedAsset = {
  id: string; location_id: string; name: string; asset_tag: string | null; acquired_date: string; cost: string;
  note: string | null; entered_by: string | null; entered_at: string; voided: boolean; void_reason: string | null;
};
type FixedAssets = { location_id: string; assets: FixedAsset[]; notes: string[] };
type BankAccount = {
  id: string; location_id: string; name: string; account_reference: string | null; note: string | null;
  entered_by: string | null; entered_at: string; voided: boolean; void_reason: string | null;
  latest_balance: string | null; latest_date: string | null;
};
type BankAccounts = { location_id: string; accounts: BankAccount[]; notes: string[] };
type BankReconciliation = {
  id: string; location_id: string; account_id: string; account_name: string; reconciliation_date: string;
  statement_balance: string; note: string | null; entered_by: string | null; entered_at: string;
  voided: boolean; void_reason: string | null;
};
type BankReconciliations = { location_id: string; reconciliations: BankReconciliation[]; notes: string[] };
type ManualAccount = { code: string; name: string; type: string; debits: string; credits: string; balance: string };
type ManualAccounts = { location_id: string; as_of: string; accounts: ManualAccount[]; notes: string[] };
type ManualLine = { account_code: string; debit: string; credit: string };
type ManualEntry = {
  id: string; location_id: string; entry_date: string; note: string | null; entered_by: string | null; entered_at: string;
  reversal_of: string | null; reversal_reason: string | null; lines: ManualLine[];
};
type ManualEntries = { location_id: string; entries: ManualEntry[] };
type ManualPeriodEvent = {
  id: string; location_id: string; event_type: 'close' | 'reopen'; closed_through: string | null;
  note: string | null; reason: string | null; entered_by: string | null; entered_at: string;
};
type ManualPeriod = { location_id: string; closed_through: string | null; events: ManualPeriodEvent[]; notes: string[] };
type TaxRemittance = {
  id: string; location_id: string; remittance_date: string; jurisdiction_level: 'state' | 'county' | 'city';
  jurisdiction_name: string; amount: string; note: string | null; entered_by: string | null; entered_at: string;
  voided: boolean; void_reason: string | null;
};
type TaxRemittances = { location_id: string; remittances: TaxRemittance[]; notes: string[] };
type OwnerMovement = {
  id: string; location_id: string; movement_date: string; kind: 'contribution' | 'draw'; amount: string; note: string | null;
  entered_by: string | null; entered_at: string; voided: boolean; void_reason: string | null;
};
type OwnerMovements = { location_id: string; movements: OwnerMovement[]; notes: string[] };
type RecurringExpense = {
  id: string; vendor_name: string | null; category: string; description: string; amount: string; tax_amount: string;
  frequency: string; next_due_date: string; is_active: boolean;
};

const cashFlowLabels: Record<string, string> = {
  pos_sales: 'POS sales', invoice_payments: 'Invoice payments', deposits_received: 'Customer deposits received',
  pos_refunds: 'POS refunds', deposit_refunds: 'Deposit refunds', expenses: 'Expenses',
};
const categories = ['rent', 'utilities', 'insurance', 'supplies', 'parts_purchase', 'fees', 'other'] as const;
const frequencies = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;
const msg = (error: unknown) => error instanceof Error ? error.message : 'Request failed.';
const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
const today = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${today().slice(0, 8)}01`;
const nextDay = (date: string) => {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString().slice(0, 10);
};

function ExpenseReceiptPanel({ expenseId, canWrite, request, onUploaded }: {
  expenseId: string; canWrite: boolean; request: Request; onUploaded: () => void;
}) {
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [file, setFile] = useState<File | null>(null);
  const [fileKey, setFileKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const load = useCallback(async (signal?: AbortSignal) => {
    setReceipts(await request<Receipt[]>(`/api/v1/expenses/${encodeURIComponent(expenseId)}/receipts`, { signal }));
  }, [expenseId, request]);
  useEffect(() => {
    const controller = new AbortController();
    setReceipts([]); setError(''); setFile(null); setFileKey(value => value + 1);
    void load(controller.signal).catch((reason: unknown) => { if (!controller.signal.aborted) setError(msg(reason)); });
    return () => controller.abort();
  }, [load]);
  async function upload(event: React.FormEvent) {
    event.preventDefault();
    if (!file) return;
    setBusy(true); setError('');
    try {
      if (!['image/png', 'image/jpeg', 'image/webp', 'application/pdf'].includes(file.type)) throw new Error('Choose a PNG, JPEG, WebP, or PDF file.');
      if (file.size > 2 * 1024 * 1024) throw new Error('The receipt must be 2 MiB or smaller.');
      const data = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error('Could not read the receipt.'));
        reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Could not read the receipt.'));
        reader.readAsDataURL(file);
      });
      await request(`/api/v1/expenses/${encodeURIComponent(expenseId)}/receipts`, json('POST', {
        filename: file.name, mime_type: file.type, data_base64: data.split(',')[1],
      }));
      setFile(null); setFileKey(value => value + 1);
      await load();
      onUploaded();
    } catch (reason) { setError(msg(reason)); } finally { setBusy(false); }
  }
  return <div className="photo-section">
    <h3>Receipts</h3>
    {error && <p className="alert error" role="alert">{error}</p>}
    {receipts.length === 0 ? <p>No receipts.</p> : <ul className="photo-list">{receipts.map(receipt => <li key={receipt.id}>
      <a href={`/api/v1/expense-receipts/${encodeURIComponent(receipt.id)}/content`} target="_blank" rel="noreferrer">
        {receipt.mime_type.startsWith('image/') ? <img src={`/api/v1/expense-receipts/${encodeURIComponent(receipt.id)}/content`} alt={receipt.filename} /> : receipt.filename}
      </a>
      <span>{receipt.filename} ({Math.ceil(receipt.byte_size / 1024)} KB)</span>
    </li>)}</ul>}
    {canWrite && <form className="location-form" onSubmit={event => void upload(event)}>
      <label className="field">Receipt (PNG, JPEG, WebP, or PDF; maximum 2 MiB)
        <input key={fileKey} type="file" accept="image/png,image/jpeg,image/webp,application/pdf" required onChange={event => setFile(event.target.files?.[0] ?? null)} />
      </label>
      <div><button disabled={busy || !file}>Upload receipt</button></div>
    </form>}
  </div>;
}

function ExpenseHistoryPanel({ expenseId, request, revision }: { expenseId: string; request: Request; revision: number }) {
  const [history, setHistory] = useState<ExpenseHistory[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setHistory([]); setLoading(true); setError('');
    void request<ExpenseHistory[]>(`/api/v1/expenses/${encodeURIComponent(expenseId)}/history`, { signal: controller.signal })
      .then(rows => { if (!controller.signal.aborted) setHistory(rows); })
      .catch((reason: unknown) => { if (!controller.signal.aborted) setError(msg(reason)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [expenseId, request, revision]);
  return <div id={`expense-history-${expenseId}`}>
    <h3>Expense history</h3>
    <p>A baseline is the first snapshot of an existing expense. It does not show earlier changes.</p>
    {loading && <p role="status">Loading history…</p>}
    {error && <p className="alert error" role="alert">{error}</p>}
    {!loading && !error && (history.length === 0 ? <p>No history.</p> :
      <div className="table-wrap" role="region" aria-label="Expense history table" tabIndex={0}><table>
        <thead><tr><th>Sequence</th><th>Recorded at</th><th>Change</th><th>Expense date</th><th>Vendor ID</th><th>Category</th><th>Description</th><th>Amount</th><th>Tax</th><th>Void reason</th></tr></thead>
        <tbody>{history.map(row => <tr key={row.id}>
          <td>{row.sequence}</td><td>{row.recorded_at}</td><td>{row.event_type}</td><td>{row.expense_date}</td>
          <td>{row.vendor_id ?? '-'}</td><td>{row.category}</td><td>{row.description}</td><td>{row.amount}</td>
          <td>{row.tax_amount}</td><td>{row.void_reason ?? '-'}</td>
        </tr>)}</tbody>
      </table></div>)}
  </div>;
}

function ManualAccounting({ locationId, asOf, canManage, busy, request, onBusyChange }: {
  locationId: string; asOf: string; canManage: boolean; busy: boolean; request: Request; onBusyChange: (busy: boolean) => void;
}) {
  const [accounts, setAccounts] = useState<ManualAccounts | null>(null);
  const [entries, setEntries] = useState<ManualEntries | null>(null);
  const [period, setPeriod] = useState<ManualPeriod | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [entryDate, setEntryDate] = useState(today());
  const [note, setNote] = useState('');
  const [lines, setLines] = useState([{ account_code: '', side: 'debit', amount: '' }, { account_code: '', side: 'credit', amount: '' }]);
  const [reversingId, setReversingId] = useState<string | null>(null);
  const [reversalDate, setReversalDate] = useState(today());
  const [reason, setReason] = useState('');
  const [closeDate, setCloseDate] = useState(today());
  const [closeNote, setCloseNote] = useState('');
  const [reopenReason, setReopenReason] = useState('');
  const [revision, setRevision] = useState(0);
  const closedThrough = period?.location_id === locationId ? period.closed_through : null;
  const minimumOpenDate = closedThrough ? nextDay(closedThrough) : undefined;
  const dateLocked = (date: string) => closedThrough !== null && date !== '' && date <= closedThrough;
  const minimumReversalDate = (entryDate: string) => minimumOpenDate && minimumOpenDate > entryDate ? minimumOpenDate : entryDate;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(null); setAccounts(null); setEntries(null); setPeriod(null);
    const query = `location_id=${encodeURIComponent(locationId)}`;
    void Promise.all([
      request<ManualAccounts>(`/api/v1/reports/manual-accounts?${query}${asOf ? `&as_of=${encodeURIComponent(asOf)}` : ''}`, { signal: controller.signal }),
      request<ManualEntries>(`/api/v1/reports/manual-entries?${query}`, { signal: controller.signal }),
      request<ManualPeriod>(`/api/v1/reports/manual-period-closes?${query}`, { signal: controller.signal }),
    ]).then(([accountRows, entryRows, periodRow]) => {
      if (!controller.signal.aborted) { setAccounts(accountRows); setEntries(entryRows); setPeriod(periodRow); }
    }).catch((caught: unknown) => {
      if (!controller.signal.aborted) setError(msg(caught));
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [locationId, asOf, request, revision]);

  async function saveEntry(event: React.FormEvent) {
    event.preventDefault();
    if (dateLocked(entryDate) && closedThrough) {
      setError(`Entries on or before ${closedThrough} are locked by the period close. Choose a later date.`); return;
    }
    const amounts = lines.map(line => {
      const amount = line.amount.trim();
      if (!/^\d{1,10}(?:\.\d{1,2})?$/.test(amount)) return null;
      const [whole, fraction = ''] = amount.split('.');
      return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
    });
    if (lines.length < 2 || lines.some((line, index) => !line.account_code || amounts[index] === null || amounts[index] === 0n)) {
      setError('Choose an account and enter a positive amount with up to 10 digits before and two digits after the decimal point for each line.'); return;
    }
    const debit = amounts.reduce<bigint>((sum, amount, index) => sum + (lines[index].side === 'debit' ? amount ?? 0n : 0n), 0n);
    const credit = amounts.reduce<bigint>((sum, amount, index) => sum + (lines[index].side === 'credit' ? amount ?? 0n : 0n), 0n);
    if (debit !== credit) { setError('Debit and credit totals must be equal.'); return; }
    setWorking(true); onBusyChange(true); setError(null); setMessage(null);
    try {
      await request('/api/v1/reports/manual-entries', json('POST', {
        location_id: locationId, entry_date: entryDate, ...(note.trim() ? { note: note.trim() } : {}),
        lines: lines.map(line => ({ account_code: line.account_code, [line.side]: line.amount.trim() })),
      }));
      setNote(''); setLines([{ account_code: '', side: 'debit', amount: '' }, { account_code: '', side: 'credit', amount: '' }]);
      setMessage('Accounting entry saved.'); setRevision(value => value + 1);
    } catch (caught) { setError(msg(caught)); } finally { setWorking(false); onBusyChange(false); }
  }

  async function reverseEntry(event: React.FormEvent, entry: ManualEntry) {
    event.preventDefault();
    if (!reason.trim() || !reversalDate) return;
    if (dateLocked(reversalDate) && closedThrough) {
      setError(`Reversals on or before ${closedThrough} are locked by the period close. Choose a later date.`); return;
    }
    setWorking(true); onBusyChange(true); setError(null); setMessage(null);
    try {
      await request(`/api/v1/reports/manual-entries/${encodeURIComponent(entry.id)}/reverse`, json('POST', { reversal_date: reversalDate, reason: reason.trim() }));
      setReversingId(null); setReason(''); setMessage('Reversing entry saved.'); setRevision(value => value + 1);
    } catch (caught) { setError(msg(caught)); } finally { setWorking(false); onBusyChange(false); }
  }

  async function closePeriod(event: React.FormEvent) {
    event.preventDefault();
    if (closedThrough && (!closeDate || closeDate <= closedThrough)) {
      setError(`Manual accounting is already closed through ${closedThrough}. Choose a later date or reopen it first.`); return;
    }
    setWorking(true); onBusyChange(true); setError(null); setMessage(null);
    try {
      await request('/api/v1/reports/manual-period-closes', json('POST', {
        location_id: locationId, closed_through: closeDate, ...(closeNote.trim() ? { note: closeNote.trim() } : {}),
      }));
      setCloseNote(''); setMessage('Manual accounting period closed.'); setRevision(value => value + 1);
    } catch (caught) { setError(msg(caught)); } finally { setWorking(false); onBusyChange(false); }
  }

  async function reopenPeriod(event: React.FormEvent) {
    event.preventDefault();
    if (!reopenReason.trim()) return;
    setWorking(true); onBusyChange(true); setError(null); setMessage(null);
    try {
      await request('/api/v1/reports/manual-period-closes/reopen', json('POST', {
        location_id: locationId, reason: reopenReason.trim(),
      }));
      setReopenReason(''); setMessage('Manual accounting period reopened.'); setRevision(value => value + 1);
    } catch (caught) { setError(msg(caught)); } finally { setWorking(false); onBusyChange(false); }
  }

  const disabled = busy || working;
  return <section aria-label="Manual accounting entries">
    <h3>Manual accounting entries</h3>
    <p>These entries are separate from the existing balance sheet and P&amp;L. Existing transactions are not posted here automatically.</p>
    <p>Each entry needs at least two lines. Debit and credit totals must be equal. A reversing entry swaps the two sides to correct an earlier entry.</p>
    {loading && <p role="status">Loading accounting entries…</p>}
    {error && <p className="alert error" role="alert">{error}</p>}
    {message && <p role="status">{message}</p>}
    {accounts && accounts.location_id === locationId && <>
      <h4>Account balances as of {accounts.as_of}</h4>
      <p>The report as-of date sets these balances. The entry list includes all dates. Asset and expense balances are debits minus credits. Other balances are credits minus debits.</p>
      <div className="table-wrap" role="region" aria-label="Manual account balances table" tabIndex={0}><table>
        <thead><tr><th>Code</th><th>Account</th><th>Type</th><th>Debits</th><th>Credits</th><th>Balance</th></tr></thead>
        <tbody>{accounts.accounts.map(account => <tr key={account.code}><td>{account.code}</td><td>{account.name}</td><td>{account.type}</td>
          <td>{account.debits}</td><td>{account.credits}</td><td>{account.balance}</td></tr>)}</tbody>
      </table></div>
      <p>{accounts.notes.join(' ')}</p>
      {period && period.location_id === locationId && <>
        <h4>Period close</h4>
        {period.closed_through
          ? <p>Manual entries dated on or before {period.closed_through} are locked. Later dates are open.</p>
          : <p>No period close is saved for this location. Manual accounting is open.</p>}
        {canManage && <>
          <form onSubmit={event => void closePeriod(event)} aria-label="Close manual accounting period">
            <h5>{period.closed_through ? 'Close through a later date' : 'Close the period'}</h5>
            <label className="field">Closed-through date<input type="date" required min={period.closed_through ? nextDay(period.closed_through) : undefined}
              value={closeDate} disabled={disabled} onChange={event => setCloseDate(event.target.value)} /></label>
            <label className="field">Note (optional)<input maxLength={400} value={closeNote} disabled={disabled}
              onChange={event => setCloseNote(event.target.value)} /></label>
            <button type="submit" disabled={disabled || (!!period.closed_through && (!closeDate || closeDate <= period.closed_through))}>Close period</button>
          </form>
          {period.closed_through && <form onSubmit={event => void reopenPeriod(event)} aria-label="Reopen manual accounting period">
            <h5>Reopen the period</h5>
            <label className="field">Reason<input required maxLength={400} value={reopenReason} disabled={disabled}
              onChange={event => setReopenReason(event.target.value)} /></label>
            <button type="submit" disabled={disabled || !reopenReason.trim()}>Reopen period</button>
          </form>}
        </>}
        {period.events.length === 0 ? <p>No period close or reopen records are saved for this location.</p> :
          <div className="table-wrap" role="region" aria-label="Manual period close records table" tabIndex={0}><table>
            <thead><tr><th>Event</th><th>Closed through</th><th>Note</th><th>Reason</th><th>Entered by user ID</th><th>Entered at</th></tr></thead>
            <tbody>{period.events.map(event => <tr key={event.id}>
              <td>{event.event_type === 'close' ? 'Close' : 'Reopen'}</td><td>{event.closed_through ?? '-'}</td>
              <td>{event.note ?? '-'}</td><td>{event.reason ?? '-'}</td>
              <td>{event.entered_by ?? 'Not recorded'}</td><td>{event.entered_at}</td>
            </tr>)}</tbody>
          </table></div>}
        <p>{period.notes.join(' ')}</p>
      </>}
      {canManage && <form onSubmit={event => void saveEntry(event)} aria-label="Add manual accounting entry">
        <h4>Add an entry</h4>
        <label className="field">Entry date<input type="date" required min={minimumOpenDate} value={entryDate} disabled={disabled} onChange={event => setEntryDate(event.target.value)} /></label>
        <label className="field">Note (optional)<input maxLength={400} value={note} disabled={disabled} onChange={event => setNote(event.target.value)} /></label>
        {lines.map((line, index) => <fieldset key={index}>
          <legend>Line {index + 1}</legend>
          <label className="field">Account<select required value={line.account_code} disabled={disabled} onChange={event => setLines(current => current.map((item, i) => i === index ? { ...item, account_code: event.target.value } : item))}>
            <option value="">Choose an account</option>{accounts.accounts.map(account => <option key={account.code} value={account.code}>{account.code} — {account.name}</option>)}
          </select></label>
          <label className="field">Side<select value={line.side} disabled={disabled} onChange={event => setLines(current => current.map((item, i) => i === index ? { ...item, side: event.target.value } : item))}>
            <option value="debit">Debit</option><option value="credit">Credit</option>
          </select></label>
          <label className="field">Amount<input required inputMode="decimal" value={line.amount} disabled={disabled} onChange={event => setLines(current => current.map((item, i) => i === index ? { ...item, amount: event.target.value } : item))} /></label>
          <button type="button" className="secondary" disabled={disabled || lines.length <= 2} onClick={() => setLines(current => current.filter((_, i) => i !== index))}>Remove line</button>
        </fieldset>)}
        <button type="button" className="secondary" disabled={disabled} onClick={() => setLines(current => [...current, { account_code: '', side: 'debit', amount: '' }])}>Add line</button>
        {dateLocked(entryDate) && <p className="alert error" role="alert">This entry date is locked by the period close through {closedThrough}. Choose a later date.</p>}
        <button type="submit" disabled={disabled || dateLocked(entryDate)}>Save entry</button>
      </form>}
    </>}
    {entries && entries.location_id === locationId && <>
      <h4>Entries</h4>
      {entries.entries.length === 0 ? <p>No accounting entries are saved for this location.</p> :
        <div className="table-wrap" role="region" aria-label="Manual accounting entries table" tabIndex={0}><table>
          <thead><tr><th>Date</th><th>Entry ID</th><th>Note</th><th>Lines</th><th>Entered by user ID</th><th>Entered at</th><th>Reversal</th><th></th></tr></thead>
          <tbody>{entries.entries.map(entry => {
            const reversal = entries.entries.find(item => item.reversal_of === entry.id);
            return <tr key={entry.id}><td>{entry.entry_date}</td><td>{entry.id}</td><td>{entry.note ?? '-'}</td>
              <td>{entry.lines.map((line, index) => <div key={index}>{accounts?.accounts.find(account => account.code === line.account_code)?.name ?? line.account_code}: debit {line.debit}, credit {line.credit}</div>)}</td>
              <td>{entry.entered_by ?? 'Not recorded'}</td><td>{entry.entered_at}</td>
              <td>{entry.reversal_of ? `Reverses ${entry.reversal_of}: ${entry.reversal_reason ?? ''}` : reversal ? `Reversed by ${reversal.id}` : '-'}</td>
              <td>{canManage && !entry.reversal_of && !reversal && (reversingId === entry.id
                ? <form onSubmit={event => void reverseEntry(event, entry)} aria-label={`Reverse accounting entry ${entry.id}`} className="row-actions">
                  <label className="field">Reversal date<input type="date" required min={minimumReversalDate(entry.entry_date)} value={reversalDate} disabled={disabled} onChange={event => setReversalDate(event.target.value)} /></label>
                  <label className="field">Reason<input required maxLength={400} value={reason} disabled={disabled} onChange={event => setReason(event.target.value)} /></label>
                  {dateLocked(reversalDate) && <p className="alert error" role="alert">This reversal date is locked by the period close through {closedThrough}. Choose a later date.</p>}
                  <button disabled={disabled || !reason.trim() || dateLocked(reversalDate)}>Confirm reversal</button>
                  <button type="button" className="secondary" disabled={disabled} onClick={() => { setReversingId(null); setReason(''); }}>Cancel</button>
                </form>
                : <button type="button" className="secondary" disabled={disabled} onClick={() => { setReversingId(entry.id); setReason(''); setReversalDate(entry.entry_date > today() ? entry.entry_date : today()); }}>Reverse</button>)}</td>
            </tr>;
          })}</tbody>
        </table></div>}
    </>}
  </section>;
}

export function Reports({ locationId, canExpenseWrite, canExpenseManage, canReportsManage, canReports, request, onBusyChange }: {
  locationId: string | null; canExpenseWrite: boolean; canExpenseManage: boolean; canReportsManage: boolean; canReports: boolean; request: Request; onBusyChange: (busy: boolean) => void;
}) {
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [draft, setDraft] = useState({ expense_date: today(), vendor_id: '', category: 'other', description: '', amount: '', tax_amount: '' });
  const [pnl, setPnl] = useState<Pnl | null>(null);
  const [accrualPnl, setAccrualPnl] = useState<Pnl | null>(null);
  const [tax, setTax] = useState<TaxReport | null>(null);
  const [taxActivity, setTaxActivity] = useState<TaxActivity | null>(null);
  const [cashFlow, setCashFlow] = useState<CashFlow | null>(null);
  const [ecommerce, setEcommerce] = useState<EcommerceRevenue | null>(null);
  const [storeCredit, setStoreCredit] = useState<StoreCredit | null>(null);
  const [customerDeposits, setCustomerDeposits] = useState<CustomerDeposits | null>(null);
  const [filings, setFilings] = useState<FilingForms | null>(null);
  const [valuation, setValuation] = useState<Valuation | null>(null);
  const [receivables, setReceivables] = useState<InvoiceReceivables | null>(null);
  const [invoiceAge, setInvoiceAge] = useState<InvoiceAge | null>(null);
  const [liabilities, setLiabilities] = useState<LiabilityBalances | null>(null);
  const [balanceSheet, setBalanceSheet] = useState<BalanceSheet | null>(null);
  const [historicalExpenses, setHistoricalExpenses] = useState<HistoricalExpenses | null>(null);
  const [historicalVendorBills, setHistoricalVendorBills] = useState<HistoricalVendorBills | null>(null);
  const [historicalBillsError, setHistoricalBillsError] = useState<string | null>(null);
  const [opening, setOpening] = useState<BalanceSheetOpening | null>(null);
  const [openingLoading, setOpeningLoading] = useState(false);
  const [openingError, setOpeningError] = useState<string | null>(null);
  const [openingDraft, setOpeningDraft] = useState({ as_of: today(), cash_amount: '', owner_equity_amount: '' });
  const [openingMessage, setOpeningMessage] = useState<string | null>(null);
  const [ownerMovements, setOwnerMovements] = useState<OwnerMovements | null>(null);
  const [movementsLoading, setMovementsLoading] = useState(false);
  const [movementsError, setMovementsError] = useState<string | null>(null);
  const [movementDraft, setMovementDraft] = useState<{ movement_date: string; kind: 'contribution' | 'draw'; amount: string; note: string }>({ movement_date: today(), kind: 'contribution', amount: '', note: '' });
  const [movementMessage, setMovementMessage] = useState<string | null>(null);
  const [voidingMovementId, setVoidingMovementId] = useState<string | null>(null);
  const [movementVoidReason, setMovementVoidReason] = useState('');
  const [taxRemittances, setTaxRemittances] = useState<TaxRemittances | null>(null);
  const [remittancesLoading, setRemittancesLoading] = useState(false);
  const [remittancesError, setRemittancesError] = useState<string | null>(null);
  const [remittanceDraft, setRemittanceDraft] = useState<{ remittance_date: string; jurisdiction_level: 'state' | 'county' | 'city'; jurisdiction_name: string; amount: string; note: string }>({ remittance_date: today(), jurisdiction_level: 'state', jurisdiction_name: '', amount: '', note: '' });
  const [remittanceMessage, setRemittanceMessage] = useState<string | null>(null);
  const [voidingRemittanceId, setVoidingRemittanceId] = useState<string | null>(null);
  const [remittanceVoidReason, setRemittanceVoidReason] = useState('');
  const [vendorBills, setVendorBills] = useState<VendorBills | null>(null);
  const [billsLoading, setBillsLoading] = useState(false);
  const [billsError, setBillsError] = useState<string | null>(null);
  const [billDraft, setBillDraft] = useState({ bill_date: today(), due_date: '', vendor_id: '', bill_number: '', amount: '', note: '' });
  const [billMessage, setBillMessage] = useState<string | null>(null);
  const [voidingBillId, setVoidingBillId] = useState<string | null>(null);
  const [billVoidReason, setBillVoidReason] = useState('');
  const [billPayments, setBillPayments] = useState<VendorBillPayments | null>(null);
  const [paymentsLoading, setPaymentsLoading] = useState(false);
  const [paymentsError, setPaymentsError] = useState<string | null>(null);
  const [paymentDraft, setPaymentDraft] = useState({ bill_id: '', payment_date: today(), amount: '', note: '' });
  const [paymentMessage, setPaymentMessage] = useState<string | null>(null);
  const [voidingPaymentId, setVoidingPaymentId] = useState<string | null>(null);
  const [paymentVoidReason, setPaymentVoidReason] = useState('');
  const [fixedAssets, setFixedAssets] = useState<FixedAssets | null>(null);
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [assetsError, setAssetsError] = useState<string | null>(null);
  const [assetDraft, setAssetDraft] = useState({ acquired_date: today(), name: '', asset_tag: '', cost: '', note: '' });
  const [assetMessage, setAssetMessage] = useState<string | null>(null);
  const [voidingAssetId, setVoidingAssetId] = useState<string | null>(null);
  const [assetVoidReason, setAssetVoidReason] = useState('');
  const [bankAccounts, setBankAccounts] = useState<BankAccounts | null>(null);
  const [bankAccountsLoading, setBankAccountsLoading] = useState(false);
  const [bankAccountsError, setBankAccountsError] = useState<string | null>(null);
  const [bankAccountDraft, setBankAccountDraft] = useState({ name: '', account_reference: '', note: '' });
  const [bankAccountMessage, setBankAccountMessage] = useState<string | null>(null);
  const [voidingBankAccountId, setVoidingBankAccountId] = useState<string | null>(null);
  const [bankAccountVoidReason, setBankAccountVoidReason] = useState('');
  const [bankReconciliations, setBankReconciliations] = useState<BankReconciliations | null>(null);
  const [reconciliationsLoading, setReconciliationsLoading] = useState(false);
  const [reconciliationsError, setReconciliationsError] = useState<string | null>(null);
  const [reconciliationDraft, setReconciliationDraft] = useState({ account_id: '', reconciliation_date: today(), statement_balance: '', note: '' });
  const [reconciliationMessage, setReconciliationMessage] = useState<string | null>(null);
  const [voidingReconciliationId, setVoidingReconciliationId] = useState<string | null>(null);
  const [reconciliationVoidReason, setReconciliationVoidReason] = useState('');
  const [asOf, setAsOf] = useState(today());
  const [asOfError, setAsOfError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [voidingId, setVoidingId] = useState<string | null>(null);
  const [voidReason, setVoidReason] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState({ expense_date: '', vendor_id: '', category: 'other', description: '', amount: '', tax_amount: '' });
  const [openReceiptsId, setOpenReceiptsId] = useState<string | null>(null);
  const [openHistoryId, setOpenHistoryId] = useState<string | null>(null);
  const [historyRevision, setHistoryRevision] = useState(0);
  const [recurring, setRecurring] = useState<RecurringExpense[]>([]);
  const [recurringMessage, setRecurringMessage] = useState<string | null>(null);
  const [recurringDraft, setRecurringDraft] = useState({
    next_due_date: today(), vendor_id: '', category: 'other', description: '', amount: '', tax_amount: '', frequency: 'monthly',
  });

  async function run(action: () => Promise<void>) {
    setBusy(true); onBusyChange(true); setError(null);
    try { await action(); } catch (caught) { setError(msg(caught)); } finally { setBusy(false); onBusyChange(false); }
  }

  async function loadOpening() {
    if (!locationId) return;
    setOpeningLoading(true); setOpeningError(null); setOpeningMessage(null);
    try {
      setOpening(await request<BalanceSheetOpening>(`/api/v1/reports/balance-sheet-openings?location_id=${encodeURIComponent(locationId)}`));
    } catch (caught) {
      setOpening(null); setOpeningError(msg(caught));
    } finally { setOpeningLoading(false); }
  }

  useEffect(() => {
    setOpeningDraft(opening?.opening
      ? { as_of: opening.opening.as_of, cash_amount: opening.opening.cash_amount, owner_equity_amount: opening.opening.owner_equity_amount }
      : { as_of: today(), cash_amount: '', owner_equity_amount: '' });
  }, [opening]);

  async function saveOpening(event: React.FormEvent) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      setOpeningMessage(null);
      const saved = await request<BalanceSheetOpening>(
        `/api/v1/reports/balance-sheet-openings?location_id=${encodeURIComponent(locationId)}`,
        json('PUT', { as_of: openingDraft.as_of, cash_amount: openingDraft.cash_amount, owner_equity_amount: openingDraft.owner_equity_amount }),
      );
      setOpening(saved);
      setOpeningMessage('Opening amounts saved.');
    });
  }

  async function loadOwnerMovements() {
    if (!locationId) return;
    setMovementsLoading(true); setMovementsError(null);
    try {
      setOwnerMovements(await request<OwnerMovements>(`/api/v1/reports/balance-sheet-owner-movements?location_id=${encodeURIComponent(locationId)}`));
    } catch (caught) {
      setOwnerMovements(null); setMovementsError(msg(caught));
    } finally { setMovementsLoading(false); }
  }

  async function addOwnerMovement(event: React.FormEvent) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      setMovementMessage(null);
      const note = movementDraft.note.trim();
      await request(`/api/v1/reports/balance-sheet-owner-movements?location_id=${encodeURIComponent(locationId)}`, json('POST', {
        movement_date: movementDraft.movement_date, kind: movementDraft.kind, amount: movementDraft.amount,
        ...(note ? { note } : {}),
      }));
      setMovementDraft({ ...movementDraft, amount: '', note: '' });
      setMovementMessage('Owner movement saved.');
      await loadOwnerMovements();
    });
  }

  async function voidOwnerMovement(event: React.FormEvent, movement: OwnerMovement) {
    event.preventDefault();
    const reason = movementVoidReason.trim();
    if (!reason) return;
    await run(async () => {
      await request(`/api/v1/reports/balance-sheet-owner-movements/${encodeURIComponent(movement.id)}/void`, json('POST', { reason }));
      setVoidingMovementId(null); setMovementVoidReason('');
      setMovementMessage('Owner movement voided.');
      await loadOwnerMovements();
    });
  }

  async function loadTaxRemittances() {
    if (!locationId) return;
    setRemittancesLoading(true); setRemittancesError(null);
    try {
      setTaxRemittances(await request<TaxRemittances>(`/api/v1/reports/sales-tax-remittances?location_id=${encodeURIComponent(locationId)}`));
    } catch (caught) {
      setTaxRemittances(null); setRemittancesError(msg(caught));
    } finally { setRemittancesLoading(false); }
  }

  async function addTaxRemittance(event: React.FormEvent) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      setRemittanceMessage(null);
      const note = remittanceDraft.note.trim();
      await request(`/api/v1/reports/sales-tax-remittances?location_id=${encodeURIComponent(locationId)}`, json('POST', {
        remittance_date: remittanceDraft.remittance_date, jurisdiction_level: remittanceDraft.jurisdiction_level,
        jurisdiction_name: remittanceDraft.jurisdiction_name, amount: remittanceDraft.amount,
        ...(note ? { note } : {}),
      }));
      setRemittanceDraft({ ...remittanceDraft, jurisdiction_name: '', amount: '', note: '' });
      setRemittanceMessage('Sales tax remittance saved.');
      await loadTaxRemittances();
    });
  }

  async function voidTaxRemittance(event: React.FormEvent, remittance: TaxRemittance) {
    event.preventDefault();
    const reason = remittanceVoidReason.trim();
    if (!reason) return;
    await run(async () => {
      await request(`/api/v1/reports/sales-tax-remittances/${encodeURIComponent(remittance.id)}/void`, json('POST', { reason }));
      setVoidingRemittanceId(null); setRemittanceVoidReason('');
      setRemittanceMessage('Sales tax remittance voided.');
      await loadTaxRemittances();
    });
  }

  async function loadVendorBills() {
    if (!locationId) return;
    setBillsLoading(true); setBillsError(null);
    try {
      setVendorBills(await request<VendorBills>(`/api/v1/reports/vendor-bills?location_id=${encodeURIComponent(locationId)}`));
    } catch (caught) {
      setVendorBills(null); setBillsError(msg(caught));
    } finally { setBillsLoading(false); }
  }

  async function addVendorBill(event: React.FormEvent) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      setBillMessage(null);
      const billNumber = billDraft.bill_number.trim();
      const note = billDraft.note.trim();
      await request(`/api/v1/reports/vendor-bills?location_id=${encodeURIComponent(locationId)}`, json('POST', {
        bill_date: billDraft.bill_date, vendor_id: billDraft.vendor_id, amount: billDraft.amount,
        ...(billDraft.due_date ? { due_date: billDraft.due_date } : {}),
        ...(billNumber ? { bill_number: billNumber } : {}),
        ...(note ? { note } : {}),
      }));
      setBillDraft({ ...billDraft, bill_number: '', amount: '', note: '' });
      setBillMessage('Vendor bill saved.');
      await loadVendorBills();
    });
  }

  async function voidVendorBill(event: React.FormEvent, bill: VendorBill) {
    event.preventDefault();
    const reason = billVoidReason.trim();
    if (!reason) return;
    await run(async () => {
      await request(`/api/v1/reports/vendor-bills/${encodeURIComponent(bill.id)}/void`, json('POST', { reason }));
      setVoidingBillId(null); setBillVoidReason('');
      setBillMessage('Vendor bill voided.');
      await loadVendorBills();
    });
  }

  async function loadBillPayments() {
    if (!locationId) return;
    setPaymentsLoading(true); setPaymentsError(null);
    try {
      setBillPayments(await request<VendorBillPayments>(`/api/v1/reports/vendor-bill-payments?location_id=${encodeURIComponent(locationId)}`));
    } catch (caught) {
      setBillPayments(null); setPaymentsError(msg(caught));
    } finally { setPaymentsLoading(false); }
  }

  async function addBillPayment(event: React.FormEvent) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      setPaymentMessage(null);
      const note = paymentDraft.note.trim();
      await request(`/api/v1/reports/vendor-bill-payments?location_id=${encodeURIComponent(locationId)}`, json('POST', {
        bill_id: paymentDraft.bill_id, payment_date: paymentDraft.payment_date, amount: paymentDraft.amount,
        ...(note ? { note } : {}),
      }));
      setPaymentDraft({ ...paymentDraft, amount: '', note: '' });
      setPaymentMessage('Vendor bill payment saved.');
      await Promise.all([loadBillPayments(), loadVendorBills()]);
    });
  }

  async function voidBillPayment(event: React.FormEvent, payment: VendorBillPayment) {
    event.preventDefault();
    const reason = paymentVoidReason.trim();
    if (!reason) return;
    await run(async () => {
      await request(`/api/v1/reports/vendor-bill-payments/${encodeURIComponent(payment.id)}/void`, json('POST', { reason }));
      setVoidingPaymentId(null); setPaymentVoidReason('');
      setPaymentMessage('Vendor bill payment voided.');
      await Promise.all([loadBillPayments(), loadVendorBills()]);
    });
  }

  async function loadFixedAssets() {
    if (!locationId) return;
    setAssetsLoading(true); setAssetsError(null);
    try {
      setFixedAssets(await request<FixedAssets>(`/api/v1/reports/fixed-assets?location_id=${encodeURIComponent(locationId)}`));
    } catch (caught) {
      setFixedAssets(null); setAssetsError(msg(caught));
    } finally { setAssetsLoading(false); }
  }

  async function addFixedAsset(event: React.FormEvent) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      setAssetMessage(null);
      const assetTag = assetDraft.asset_tag.trim();
      const note = assetDraft.note.trim();
      await request(`/api/v1/reports/fixed-assets?location_id=${encodeURIComponent(locationId)}`, json('POST', {
        acquired_date: assetDraft.acquired_date, name: assetDraft.name, cost: assetDraft.cost,
        ...(assetTag ? { asset_tag: assetTag } : {}),
        ...(note ? { note } : {}),
      }));
      setAssetDraft({ ...assetDraft, name: '', asset_tag: '', cost: '', note: '' });
      setAssetMessage('Fixed asset saved.');
      await loadFixedAssets();
    });
  }

  async function voidFixedAsset(event: React.FormEvent, asset: FixedAsset) {
    event.preventDefault();
    const reason = assetVoidReason.trim();
    if (!reason) return;
    await run(async () => {
      await request(`/api/v1/reports/fixed-assets/${encodeURIComponent(asset.id)}/void`, json('POST', { reason }));
      setVoidingAssetId(null); setAssetVoidReason('');
      setAssetMessage('Fixed asset voided.');
      await loadFixedAssets();
    });
  }

  async function loadBankAccounts() {
    if (!locationId) return;
    setBankAccountsLoading(true); setBankAccountsError(null);
    try {
      setBankAccounts(await request<BankAccounts>(`/api/v1/reports/bank-accounts?location_id=${encodeURIComponent(locationId)}`));
    } catch (caught) {
      setBankAccounts(null); setBankAccountsError(msg(caught));
    } finally { setBankAccountsLoading(false); }
  }

  async function addBankAccount(event: React.FormEvent) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      setBankAccountMessage(null);
      const reference = bankAccountDraft.account_reference.trim();
      const note = bankAccountDraft.note.trim();
      await request(`/api/v1/reports/bank-accounts?location_id=${encodeURIComponent(locationId)}`, json('POST', {
        name: bankAccountDraft.name,
        ...(reference ? { account_reference: reference } : {}),
        ...(note ? { note } : {}),
      }));
      setBankAccountDraft({ ...bankAccountDraft, name: '', account_reference: '', note: '' });
      setBankAccountMessage('Bank account saved.');
      await loadBankAccounts();
    });
  }

  async function voidBankAccount(event: React.FormEvent, account: BankAccount) {
    event.preventDefault();
    const reason = bankAccountVoidReason.trim();
    if (!reason) return;
    await run(async () => {
      await request(`/api/v1/reports/bank-accounts/${encodeURIComponent(account.id)}/void`, json('POST', { reason }));
      setVoidingBankAccountId(null); setBankAccountVoidReason('');
      setBankAccountMessage('Bank account voided.');
      await loadBankAccounts();
    });
  }

  async function loadBankReconciliations() {
    if (!locationId) return;
    setReconciliationsLoading(true); setReconciliationsError(null);
    try {
      setBankReconciliations(await request<BankReconciliations>(`/api/v1/reports/bank-reconciliations?location_id=${encodeURIComponent(locationId)}`));
    } catch (caught) {
      setBankReconciliations(null); setReconciliationsError(msg(caught));
    } finally { setReconciliationsLoading(false); }
  }

  async function addBankReconciliation(event: React.FormEvent) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      setReconciliationMessage(null);
      const note = reconciliationDraft.note.trim();
      await request(`/api/v1/reports/bank-reconciliations?location_id=${encodeURIComponent(locationId)}`, json('POST', {
        account_id: reconciliationDraft.account_id, reconciliation_date: reconciliationDraft.reconciliation_date,
        statement_balance: reconciliationDraft.statement_balance,
        ...(note ? { note } : {}),
      }));
      setReconciliationDraft({ ...reconciliationDraft, statement_balance: '', note: '' });
      setReconciliationMessage('Bank reconciliation saved.');
      await Promise.all([loadBankReconciliations(), loadBankAccounts()]);
    });
  }

  async function voidBankReconciliation(event: React.FormEvent, reconciliation: BankReconciliation) {
    event.preventDefault();
    const reason = reconciliationVoidReason.trim();
    if (!reason) return;
    await run(async () => {
      await request(`/api/v1/reports/bank-reconciliations/${encodeURIComponent(reconciliation.id)}/void`, json('POST', { reason }));
      setVoidingReconciliationId(null); setReconciliationVoidReason('');
      setReconciliationMessage('Bank reconciliation voided.');
      await Promise.all([loadBankReconciliations(), loadBankAccounts()]);
    });
  }

  useEffect(() => {
    if (!locationId || !canReports) return;
    void loadOpening();
    void loadOwnerMovements();
    void loadTaxRemittances();
    void loadVendorBills();
    void loadBillPayments();
    void loadFixedAssets();
    void loadBankAccounts();
    void loadBankReconciliations();
    if (canReportsManage) void request<Vendor[]>(`/api/v1/procurement/vendors?location_id=${encodeURIComponent(locationId)}`).then(setVendors).catch(() => setVendors([]));
  }, [locationId, canReports]);

  useEffect(() => {
    if (!locationId) return;
    void run(async () => {
      if (canExpenseWrite || canExpenseManage) {
        setExpenses(await request<Expense[]>(`/api/v1/expenses?location_id=${locationId}&from=${from}&to=${to}`));
        setVendors(await request<Vendor[]>(`/api/v1/procurement/vendors?location_id=${locationId}`).catch(() => []));
        setRecurring(await request<RecurringExpense[]>(`/api/v1/recurring-expenses?location_id=${locationId}`));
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
      setVoidingId(null); setVoidReason(''); setHistoryRevision(value => value + 1);
      setExpenses(await request<Expense[]>(`/api/v1/expenses?location_id=${locationId}&from=${from}&to=${to}`));
    });
  }

  function startEdit(expense: Expense) {
    setEditingId(expense.id);
    setEditDraft({
      expense_date: expense.expense_date, vendor_id: expense.vendor_id ?? '', category: expense.category,
      description: expense.description, amount: expense.amount, tax_amount: expense.tax_amount,
    });
  }

  async function saveEdit(event: React.FormEvent, expense: Expense) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      await request(`/api/v1/expenses/${encodeURIComponent(expense.id)}`, json('PATCH', {
        expense_date: editDraft.expense_date, vendor_id: editDraft.vendor_id || null, category: editDraft.category,
        description: editDraft.description, amount: editDraft.amount, tax_amount: editDraft.tax_amount || '0',
      }));
      setEditingId(null); setHistoryRevision(value => value + 1);
      setExpenses(await request<Expense[]>(`/api/v1/expenses?location_id=${locationId}&from=${from}&to=${to}`));
    });
  }

  async function reloadRecurring() {
    if (!locationId) return;
    setRecurring(await request<RecurringExpense[]>(`/api/v1/recurring-expenses?location_id=${locationId}`));
  }

  async function addRecurring(event: React.FormEvent) {
    event.preventDefault();
    if (!locationId) return;
    await run(async () => {
      await request('/api/v1/recurring-expenses', json('POST', {
        location_id: locationId, next_due_date: recurringDraft.next_due_date, category: recurringDraft.category,
        description: recurringDraft.description, amount: recurringDraft.amount, frequency: recurringDraft.frequency,
        ...(recurringDraft.tax_amount ? { tax_amount: recurringDraft.tax_amount } : {}),
        ...(recurringDraft.vendor_id ? { vendor_id: recurringDraft.vendor_id } : {}),
      }));
      setRecurringDraft({ ...recurringDraft, description: '', amount: '', tax_amount: '' });
      setRecurringMessage('Recurring expense saved.');
      await reloadRecurring();
    });
  }

  async function toggleRecurring(schedule: RecurringExpense) {
    await run(async () => {
      await request(`/api/v1/recurring-expenses/${encodeURIComponent(schedule.id)}`, json('PATCH', { is_active: !schedule.is_active }));
      setRecurringMessage(schedule.is_active ? 'Recurring expense paused.' : 'Recurring expense resumed.');
      await reloadRecurring();
    });
  }

  async function postDueRecurring() {
    if (!locationId) return;
    await run(async () => {
      const result = await request<{ posted_count: number }>('/api/v1/recurring-expenses/post-due', json('POST', { location_id: locationId, as_of: today() }));
      setRecurringMessage(result.posted_count === 1 ? 'Posted 1 due expense.' : `Posted ${result.posted_count} due expenses.`);
      await reloadRecurring();
      setExpenses(await request<Expense[]>(`/api/v1/expenses?location_id=${locationId}&from=${from}&to=${to}`));
    });
  }

  async function loadReports() {
    if (!locationId) return;
    if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(asOf)) {
      setAsOfError('Enter a valid as-of date before refreshing reports.');
      return;
    }
    setAsOfError(null);
    setHistoricalBillsError(null);
    await run(async () => {
      const { reports, historicalVendorBills: bills } = await loadIndependentReports(
        Promise.all([
          request<Pnl>(`/api/v1/reports/pnl?location_id=${locationId}&from=${from}&to=${to}`),
          request<Pnl>(`/api/v1/reports/accrual-pnl?location_id=${locationId}&from=${from}&to=${to}`),
          request<TaxReport>(`/api/v1/reports/tax-liability?location_id=${locationId}&from=${from}&to=${to}`),
          request<FilingForms>(`/api/v1/reports/tax-filings?location_id=${locationId}&from=${from}&to=${to}`),
          request<CashFlow>(`/api/v1/reports/cash-flow?location_id=${locationId}&from=${from}&to=${to}`),
          request<EcommerceRevenue>(`/api/v1/reports/ecommerce-revenue?location_id=${locationId}&from=${from}&to=${to}`),
          request<StoreCredit>(`/api/v1/reports/store-credit?location_id=${locationId}&from=${from}&to=${to}`),
          request<CustomerDeposits>(`/api/v1/reports/customer-deposits?location_id=${locationId}&from=${from}&to=${to}`),
          request<InvoiceReceivables>(`/api/v1/reports/invoice-receivables?location_id=${locationId}&as_of=${asOf}`),
          request<TaxActivity>(`/api/v1/reports/tax-activity?location_id=${locationId}&from=${from}&to=${to}`),
          request<InvoiceAge>(`/api/v1/reports/invoice-age?location_id=${locationId}&as_of=${asOf}`),
          request<LiabilityBalances>(`/api/v1/reports/liability-balances?location_id=${locationId}&as_of=${asOf}`),
          request<BalanceSheet>(`/api/v1/reports/balance-sheet?location_id=${locationId}&as_of=${asOf}`),
          request<HistoricalExpenses>(`/api/v1/reports/expense-history?location_id=${locationId}&from=${from}&to=${to}&as_of=${asOf}`),
        ]),
        request<HistoricalVendorBills>(`/api/v1/reports/historical-vendor-bills?location_id=${encodeURIComponent(locationId)}&as_of=${encodeURIComponent(asOf)}`),
      );
      if (bills.ok) setHistoricalVendorBills(bills.value);
      else { setHistoricalVendorBills(null); setHistoricalBillsError(msg(bills.error)); }
      if (!reports.ok) throw reports.error;
      const [p, a, t, f, c, e, s, d, r, activity, age, liability, balance, history] = reports.value;
      setPnl(p); setAccrualPnl(a); setTax(t); setFilings(f); setCashFlow(c); setEcommerce(e); setStoreCredit(s); setCustomerDeposits(d); setReceivables(r); setTaxActivity(activity); setInvoiceAge(age); setLiabilities(liability); setBalanceSheet(balance); setHistoricalExpenses(history);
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
        <div className="table-wrap" role="region" aria-label="Expenses table" tabIndex={0}><table>
          <thead><tr><th>Date</th><th>Vendor</th><th>Category</th><th>Description</th><th>Amount</th><th>Tax</th><th>Status</th><th></th></tr></thead>
          <tbody>{expenses.map(expense => <Fragment key={expense.id}>
            <tr>
              <td>{expense.expense_date}</td><td>{expense.vendor_name ?? '-'}</td><td>{expense.category}</td><td>{expense.description}</td>
              <td>{expense.amount}</td><td>{expense.tax_amount}</td>
              <td>{expense.voided ? `Voided: ${expense.void_reason ?? ''}` : 'Active'}</td>
              <td><div className="row-actions">
                <button type="button" className="secondary" disabled={busy} onClick={() => setOpenReceiptsId(openReceiptsId === expense.id ? null : expense.id)}>
                  Receipts ({expense.receipt_count})
                </button>
                <button type="button" className="secondary" disabled={busy} aria-expanded={openHistoryId === expense.id}
                  aria-controls={`expense-history-${expense.id}`} onClick={() => setOpenHistoryId(openHistoryId === expense.id ? null : expense.id)}>
                  History
                </button>
                {canExpenseWrite && !expense.voided && <button type="button" className="secondary" disabled={busy} onClick={() => startEdit(expense)}>Edit</button>}
                {canExpenseManage && !expense.voided && (voidingId === expense.id
                  ? <form onSubmit={event => void voidExpense(event, expense)} aria-label={`Void expense ${expense.description}`} className="row-actions">
                    <label className="field">Reason for voiding<input required maxLength={400} value={voidReason} disabled={busy} onChange={event => setVoidReason(event.target.value)} /></label>
                    <button disabled={busy || !voidReason.trim()}>Confirm void</button>
                    <button type="button" className="secondary" disabled={busy} onClick={() => { setVoidingId(null); setVoidReason(''); }}>Cancel</button>
                  </form>
                  : <button type="button" className="secondary" disabled={busy} onClick={() => { setVoidingId(expense.id); setVoidReason(''); }}>Void</button>)}
              </div></td>
            </tr>
            {canExpenseWrite && editingId === expense.id && <tr><td colSpan={8}>
              <form onSubmit={event => void saveEdit(event, expense)} aria-label={`Edit expense ${expense.description}`}>
                <label className="field">Date<input type="date" required value={editDraft.expense_date} onChange={event => setEditDraft({ ...editDraft, expense_date: event.target.value })} /></label>
                <label className="field">Vendor<select value={editDraft.vendor_id} onChange={event => setEditDraft({ ...editDraft, vendor_id: event.target.value })}><option value="">None</option>{vendors.map(vendor => <option key={vendor.id} value={vendor.id}>{vendor.name}</option>)}</select></label>
                <label className="field">Category<select value={editDraft.category} onChange={event => setEditDraft({ ...editDraft, category: event.target.value })}>{categories.map(item => <option key={item} value={item}>{item.replace('_', ' ')}</option>)}</select></label>
                <label className="field">Description<input required maxLength={400} value={editDraft.description} onChange={event => setEditDraft({ ...editDraft, description: event.target.value })} /></label>
                <label className="field">Amount<input required inputMode="decimal" value={editDraft.amount} onChange={event => setEditDraft({ ...editDraft, amount: event.target.value })} /></label>
                <label className="field">Tax amount<input inputMode="decimal" value={editDraft.tax_amount} onChange={event => setEditDraft({ ...editDraft, tax_amount: event.target.value })} /></label>
                <button type="submit" disabled={busy}>Save changes</button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setEditingId(null)}>Cancel</button>
              </form>
            </td></tr>}
            {openHistoryId === expense.id && <tr><td colSpan={8}>
              <ExpenseHistoryPanel expenseId={expense.id} request={request} revision={historyRevision} />
            </td></tr>}
            {openReceiptsId === expense.id && <tr><td colSpan={8}>
              <ExpenseReceiptPanel expenseId={expense.id} canWrite={canExpenseWrite} request={request} onUploaded={() => {
                if (locationId) void request<Expense[]>(`/api/v1/expenses?location_id=${locationId}&from=${from}&to=${to}`).then(setExpenses).catch(caught => setError(msg(caught)));
              }} />
            </td></tr>}
          </Fragment>)}</tbody>
        </table></div>
      </>}

      {canExpenseWrite && <>
        <h2>Recurring expenses</h2>
        <p>Post due recurring expenses to create expense rows and advance each next due date. Paused schedules do not post.</p>
        {recurringMessage && <p role="status">{recurringMessage}</p>}
        <form onSubmit={addRecurring} aria-label="Add recurring expense">
          <label className="field">Next due<input type="date" required value={recurringDraft.next_due_date} onChange={event => setRecurringDraft({ ...recurringDraft, next_due_date: event.target.value })} /></label>
          <label className="field">Frequency<select value={recurringDraft.frequency} onChange={event => setRecurringDraft({ ...recurringDraft, frequency: event.target.value })}>{frequencies.map(item => <option key={item} value={item}>{item}</option>)}</select></label>
          <label className="field">Vendor<select value={recurringDraft.vendor_id} onChange={event => setRecurringDraft({ ...recurringDraft, vendor_id: event.target.value })}><option value="">None</option>{vendors.map(vendor => <option key={vendor.id} value={vendor.id}>{vendor.name}</option>)}</select></label>
          <label className="field">Category<select value={recurringDraft.category} onChange={event => setRecurringDraft({ ...recurringDraft, category: event.target.value })}>{categories.map(item => <option key={item} value={item}>{item.replace('_', ' ')}</option>)}</select></label>
          <label className="field">Description<input required maxLength={400} value={recurringDraft.description} onChange={event => setRecurringDraft({ ...recurringDraft, description: event.target.value })} /></label>
          <label className="field">Amount<input required inputMode="decimal" value={recurringDraft.amount} onChange={event => setRecurringDraft({ ...recurringDraft, amount: event.target.value })} /></label>
          <label className="field">Tax amount<input inputMode="decimal" value={recurringDraft.tax_amount} onChange={event => setRecurringDraft({ ...recurringDraft, tax_amount: event.target.value })} /></label>
          <button type="submit" disabled={busy}>Add recurring expense</button>
        </form>
        <div className="toolbar">
          <button type="button" disabled={busy || !locationId} onClick={() => void postDueRecurring()}>Post due expenses</button>
        </div>
        {recurring.length === 0 ? <p>No recurring expenses.</p> : <div className="table-wrap" role="region" aria-label="Recurring expenses table" tabIndex={0}><table>
          <thead><tr><th>Next due</th><th>Frequency</th><th>Vendor</th><th>Category</th><th>Description</th><th>Amount</th><th>Tax</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody>{recurring.map(schedule => <tr key={schedule.id}>
            <td>{schedule.next_due_date}</td><td>{schedule.frequency}</td><td>{schedule.vendor_name ?? '-'}</td><td>{schedule.category}</td>
            <td>{schedule.description}</td><td>{schedule.amount}</td><td>{schedule.tax_amount}</td>
            <td>{schedule.is_active ? 'Active' : 'Paused'}</td>
            <td><button type="button" className="secondary" disabled={busy} onClick={() => void toggleRecurring(schedule)}>{schedule.is_active ? 'Pause' : 'Resume'}</button></td>
          </tr>)}</tbody>
        </table></div>}
      </>}

      {canReports && <>
        <h2>Reports</h2>
        <div className="toolbar">
          <button type="button" onClick={() => { void loadOpening(); void loadOwnerMovements(); void loadTaxRemittances(); void loadVendorBills(); void loadBillPayments(); void loadFixedAssets(); void loadBankAccounts(); void loadBankReconciliations(); void loadReports(); }} disabled={busy}>Run reports</button>
          {locationId && <a href={`/api/v1/reports/pnl.csv?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download payment-based invoice P&amp;L CSV</a>}
          {locationId && <a href={`/api/v1/reports/accrual-pnl.csv?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download accrual P&amp;L CSV</a>}
          {locationId && <a href={`/api/v1/reports/cash-flow.csv?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download cash flow CSV</a>}
          {locationId && <a href={`/api/v1/reports/store-credit.csv?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download store credit CSV</a>}
          {locationId && <a href={`/api/v1/reports/customer-deposits.csv?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download customer deposits CSV</a>}
          {locationId && <a href={`/api/v1/reports/invoice-receivables.csv?location_id=${encodeURIComponent(locationId)}&as_of=${asOf}`}>Download invoice receivables CSV</a>}
          {locationId && <a href={`/api/v1/reports/invoice-age.csv?location_id=${encodeURIComponent(locationId)}&as_of=${asOf}`}>Download invoice age CSV</a>}
          {locationId && <a href={`/api/v1/reports/liability-balances.csv?location_id=${encodeURIComponent(locationId)}&as_of=${asOf}`}>Download liability balances CSV</a>}
          {locationId && <a href={`/api/v1/reports/balance-sheet.csv?location_id=${encodeURIComponent(locationId)}&as_of=${asOf}`}>Download balance sheet CSV</a>}
          {locationId && <a href={`/api/v1/reports/expense-history.csv?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}&as_of=${asOf}`}>Download historical expenses CSV</a>}
          {locationId && <a href={`/api/v1/reports/ecommerce-revenue.csv?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download e-commerce CSV</a>}
          {locationId && <a href={`/api/v1/reports/tax-liability.csv?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download tax CSV</a>}
          {locationId && <a href={`/api/v1/reports/tax-activity.csv?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download tax activity CSV</a>}
          {locationId && <a href={`/api/v1/reports/tax-filings/print?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`} target="_blank" rel="noopener noreferrer">Open tax filing forms</a>}
          {locationId && <a href={`/api/v1/reports/pnl.pdf?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download payment-based invoice P&amp;L PDF</a>}
          {locationId && <a href={`/api/v1/reports/accrual-pnl.pdf?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download accrual P&amp;L PDF</a>}
          {locationId && <a href={`/api/v1/reports/cash-flow.pdf?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download cash flow PDF</a>}
          {locationId && <a href={`/api/v1/reports/store-credit.pdf?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download store credit PDF</a>}
          {locationId && <a href={`/api/v1/reports/customer-deposits.pdf?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download customer deposits PDF</a>}
          {locationId && <a href={`/api/v1/reports/invoice-receivables.pdf?location_id=${encodeURIComponent(locationId)}&as_of=${asOf}`}>Download invoice receivables PDF</a>}
          {locationId && <a href={`/api/v1/reports/invoice-age.pdf?location_id=${encodeURIComponent(locationId)}&as_of=${asOf}`}>Download invoice age PDF</a>}
          {locationId && <a href={`/api/v1/reports/liability-balances.pdf?location_id=${encodeURIComponent(locationId)}&as_of=${asOf}`}>Download liability balances PDF</a>}
          {locationId && <a href={`/api/v1/reports/balance-sheet.pdf?location_id=${encodeURIComponent(locationId)}&as_of=${asOf}`}>Download balance sheet PDF</a>}
          {locationId && <a href={`/api/v1/reports/expense-history.pdf?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}&as_of=${asOf}`}>Download historical expenses PDF</a>}
          {locationId && <a href={`/api/v1/reports/ecommerce-revenue.pdf?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download e-commerce PDF</a>}
          {locationId && <a href={`/api/v1/reports/tax-liability.pdf?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download tax PDF</a>}
          {locationId && <a href={`/api/v1/reports/tax-activity.pdf?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download tax activity PDF</a>}
          {locationId && <a href={`/api/v1/reports/inventory-valuation.pdf?location_id=${encodeURIComponent(locationId)}&as_of=${asOf}`}>Download valuation PDF</a>}
          {locationId && <a href={`/api/v1/reports/tax-filings.pdf?location_id=${encodeURIComponent(locationId)}&from=${from}&to=${to}`}>Download tax forms PDF</a>}
        </div>
        {openingLoading && <p role="status">Loading opening cash and owner equity…</p>}
        {openingError && <p className="alert error" role="alert">{openingError}</p>}
        {opening && opening.location_id === locationId && <section aria-label="Opening cash and owner equity">
          <h3>Opening cash and owner equity</h3>
          {opening.opening === null ? <p>No opening cash or owner equity amounts are saved for this location.</p> : <>
            <dl>
              <dt>As of</dt><dd>{opening.opening.as_of}</dd>
              <dt>Opening cash</dt><dd>{opening.opening.cash_amount}</dd>
              <dt>Owner equity</dt><dd>{opening.opening.owner_equity_amount}</dd>
              <dt>Entered by user ID</dt><dd>{opening.opening.entered_by ?? 'Not recorded'}</dd>
              <dt>Entered at</dt><dd>{opening.opening.entered_at}</dd>
            </dl>
          </>}
          {canReportsManage && <form onSubmit={event => void saveOpening(event)} aria-label="Save opening cash and owner equity">
            <label className="field">As of date<input type="date" required value={openingDraft.as_of} disabled={busy}
              onChange={event => setOpeningDraft({ ...openingDraft, as_of: event.target.value })} /></label>
            <label className="field">Opening cash<input required inputMode="decimal" value={openingDraft.cash_amount} disabled={busy}
              onChange={event => setOpeningDraft({ ...openingDraft, cash_amount: event.target.value })} /></label>
            <label className="field">Owner equity<input required inputMode="decimal" value={openingDraft.owner_equity_amount} disabled={busy}
              onChange={event => setOpeningDraft({ ...openingDraft, owner_equity_amount: event.target.value })} /></label>
            <button type="submit" disabled={busy}>{opening.opening === null ? 'Save opening amounts' : 'Update opening amounts'}</button>
            {openingMessage && <p role="status">{openingMessage}</p>}
          </form>}
          <p>{opening.notes.join(' ')}</p>
        </section>}
        {(movementsLoading || movementsError || ownerMovements) && <section aria-label="Owner contributions and draws">
          <h3>Owner contributions and draws</h3>
          {movementsLoading && <p role="status">Loading owner contributions and draws…</p>}
          {movementsError && <p className="alert error" role="alert">{movementsError}</p>}
          {movementMessage && <p role="status">{movementMessage}</p>}
          {canReportsManage && <form onSubmit={event => void addOwnerMovement(event)} aria-label="Add owner contribution or draw">
            <label className="field">Date<input type="date" required value={movementDraft.movement_date} disabled={busy}
              onChange={event => setMovementDraft({ ...movementDraft, movement_date: event.target.value })} /></label>
            <label className="field">Type<select value={movementDraft.kind} disabled={busy}
              onChange={event => setMovementDraft({ ...movementDraft, kind: event.target.value === 'draw' ? 'draw' : 'contribution' })}>
              <option value="contribution">Contribution (owner puts money in)</option>
              <option value="draw">Draw (owner takes money out)</option>
            </select></label>
            <label className="field">Amount<input required inputMode="decimal" value={movementDraft.amount} disabled={busy}
              onChange={event => setMovementDraft({ ...movementDraft, amount: event.target.value })} /></label>
            <label className="field">Note (optional)<input maxLength={400} value={movementDraft.note} disabled={busy}
              onChange={event => setMovementDraft({ ...movementDraft, note: event.target.value })} /></label>
            <button type="submit" disabled={busy}>Add owner movement</button>
          </form>}
          {ownerMovements && ownerMovements.location_id === locationId && <>
            {ownerMovements.movements.length === 0 ? <p>No owner contributions or draws are saved for this location.</p> :
              <div className="table-wrap" role="region" aria-label="Owner contributions and draws table" tabIndex={0}><table>
                <thead><tr><th>Date</th><th>Type</th><th>Amount</th><th>Note</th><th>Entered by user ID</th><th>Entered at</th><th>Status</th><th></th></tr></thead>
                <tbody>{ownerMovements.movements.map(movement => <tr key={movement.id}>
                  <td>{movement.movement_date}</td><td>{movement.kind === 'contribution' ? 'Contribution' : 'Draw'}</td>
                  <td>{movement.amount}</td><td>{movement.note ?? '-'}</td><td>{movement.entered_by ?? 'Not recorded'}</td>
                  <td>{movement.entered_at}</td><td>{movement.voided ? `Voided: ${movement.void_reason ?? ''}` : 'Active'}</td>
                  <td>{canReportsManage && !movement.voided && (voidingMovementId === movement.id
                    ? <form onSubmit={event => void voidOwnerMovement(event, movement)} aria-label={`Void owner movement ${movement.movement_date}`} className="row-actions">
                      <label className="field">Reason for voiding<input required maxLength={400} value={movementVoidReason} disabled={busy}
                        onChange={event => setMovementVoidReason(event.target.value)} /></label>
                      <button disabled={busy || !movementVoidReason.trim()}>Confirm void</button>
                      <button type="button" className="secondary" disabled={busy}
                        onClick={() => { setVoidingMovementId(null); setMovementVoidReason(''); }}>Cancel</button>
                    </form>
                    : <button type="button" className="secondary" disabled={busy}
                      onClick={() => { setVoidingMovementId(movement.id); setMovementVoidReason(''); }}>Void</button>)}</td>
                </tr>)}</tbody>
              </table></div>}
            <p>{ownerMovements.notes.join(' ')}</p>
          </>}
        </section>}
        {(remittancesLoading || remittancesError || taxRemittances) && <section aria-label="Sales tax remittances">
          <h3>Sales tax remittances</h3>
          {remittancesLoading && <p role="status">Loading sales tax remittances…</p>}
          {remittancesError && <p className="alert error" role="alert">{remittancesError}</p>}
          {remittanceMessage && <p role="status">{remittanceMessage}</p>}
          {canReportsManage && <form onSubmit={event => void addTaxRemittance(event)} aria-label="Add sales tax remittance">
            <label className="field">Date paid<input type="date" required value={remittanceDraft.remittance_date} disabled={busy}
              onChange={event => setRemittanceDraft({ ...remittanceDraft, remittance_date: event.target.value })} /></label>
            <label className="field">Level<select value={remittanceDraft.jurisdiction_level} disabled={busy}
              onChange={event => setRemittanceDraft({ ...remittanceDraft, jurisdiction_level: event.target.value === 'county' ? 'county' : event.target.value === 'city' ? 'city' : 'state' })}>
              <option value="state">State</option>
              <option value="county">County</option>
              <option value="city">City</option>
            </select></label>
            <label className="field">Tax authority name<input required maxLength={200} value={remittanceDraft.jurisdiction_name} disabled={busy}
              onChange={event => setRemittanceDraft({ ...remittanceDraft, jurisdiction_name: event.target.value })} /></label>
            <label className="field">Amount paid<input required inputMode="decimal" value={remittanceDraft.amount} disabled={busy}
              onChange={event => setRemittanceDraft({ ...remittanceDraft, amount: event.target.value })} /></label>
            <label className="field">Note (optional)<input maxLength={400} value={remittanceDraft.note} disabled={busy}
              onChange={event => setRemittanceDraft({ ...remittanceDraft, note: event.target.value })} /></label>
            <button type="submit" disabled={busy}>Add tax remittance</button>
          </form>}
          {taxRemittances && taxRemittances.location_id === locationId && <>
            {taxRemittances.remittances.length === 0 ? <p>No sales tax remittances are saved for this location.</p> :
              <div className="table-wrap" role="region" aria-label="Sales tax remittances table" tabIndex={0}><table>
                <thead><tr><th>Date paid</th><th>Level</th><th>Tax authority</th><th>Amount</th><th>Note</th><th>Entered by user ID</th><th>Entered at</th><th>Status</th><th></th></tr></thead>
                <tbody>{taxRemittances.remittances.map(remittance => <tr key={remittance.id}>
                  <td>{remittance.remittance_date}</td><td>{remittance.jurisdiction_level}</td><td>{remittance.jurisdiction_name}</td>
                  <td>{remittance.amount}</td><td>{remittance.note ?? '-'}</td><td>{remittance.entered_by ?? 'Not recorded'}</td>
                  <td>{remittance.entered_at}</td><td>{remittance.voided ? `Voided: ${remittance.void_reason ?? ''}` : 'Active'}</td>
                  <td>{canReportsManage && !remittance.voided && (voidingRemittanceId === remittance.id
                    ? <form onSubmit={event => void voidTaxRemittance(event, remittance)} aria-label={`Void sales tax remittance ${remittance.remittance_date}`} className="row-actions">
                      <label className="field">Reason for voiding<input required maxLength={400} value={remittanceVoidReason} disabled={busy}
                        onChange={event => setRemittanceVoidReason(event.target.value)} /></label>
                      <button disabled={busy || !remittanceVoidReason.trim()}>Confirm void</button>
                      <button type="button" className="secondary" disabled={busy}
                        onClick={() => { setVoidingRemittanceId(null); setRemittanceVoidReason(''); }}>Cancel</button>
                    </form>
                    : <button type="button" className="secondary" disabled={busy}
                      onClick={() => { setVoidingRemittanceId(remittance.id); setRemittanceVoidReason(''); }}>Void</button>)}</td>
                </tr>)}</tbody>
              </table></div>}
            <p>{taxRemittances.notes.join(' ')}</p>
          </>}
        </section>}
        {(billsLoading || billsError || vendorBills) && <section aria-label="Vendor bills">
          <h3>Vendor bills</h3>
          {billsLoading && <p role="status">Loading vendor bills…</p>}
          {billsError && <p className="alert error" role="alert">{billsError}</p>}
          {billMessage && <p role="status">{billMessage}</p>}
          {canReportsManage && <form onSubmit={event => void addVendorBill(event)} aria-label="Add vendor bill">
            <label className="field">Vendor<select required value={billDraft.vendor_id} disabled={busy}
              onChange={event => setBillDraft({ ...billDraft, vendor_id: event.target.value })}>
              <option value="">Choose a vendor</option>{vendors.map(vendor => <option key={vendor.id} value={vendor.id}>{vendor.name}</option>)}
            </select></label>
            <label className="field">Bill date<input type="date" required value={billDraft.bill_date} disabled={busy}
              onChange={event => setBillDraft({ ...billDraft, bill_date: event.target.value })} /></label>
            <label className="field">Due date (optional)<input type="date" value={billDraft.due_date} disabled={busy}
              onChange={event => setBillDraft({ ...billDraft, due_date: event.target.value })} /></label>
            <label className="field">Bill number (optional)<input maxLength={100} value={billDraft.bill_number} disabled={busy}
              onChange={event => setBillDraft({ ...billDraft, bill_number: event.target.value })} /></label>
            <label className="field">Amount<input required inputMode="decimal" value={billDraft.amount} disabled={busy}
              onChange={event => setBillDraft({ ...billDraft, amount: event.target.value })} /></label>
            <label className="field">Note (optional)<input maxLength={400} value={billDraft.note} disabled={busy}
              onChange={event => setBillDraft({ ...billDraft, note: event.target.value })} /></label>
            <button type="submit" disabled={busy || !billDraft.vendor_id}>Add vendor bill</button>
          </form>}
          {vendorBills && vendorBills.location_id === locationId && <>
            {vendorBills.bills.length === 0 ? <p>No vendor bills are saved for this location.</p> :
              <div className="table-wrap" role="region" aria-label="Vendor bills table" tabIndex={0}><table>
                <thead><tr><th>Bill date</th><th>Vendor</th><th>Due date</th><th>Bill number</th><th>Amount</th><th>Paid</th><th>Balance</th><th>Note</th><th>Entered by user ID</th><th>Entered at</th><th>Status</th><th></th></tr></thead>
                <tbody>{vendorBills.bills.map(bill => <tr key={bill.id}>
                  <td>{bill.bill_date}</td><td>{bill.vendor_name}</td><td>{bill.due_date ?? '-'}</td><td>{bill.bill_number ?? '-'}</td>
                  <td>{bill.amount}</td><td>{bill.paid_amount}</td><td>{bill.balance}</td><td>{bill.note ?? '-'}</td>
                  <td>{bill.entered_by ?? 'Not recorded'}</td><td>{bill.entered_at}</td>
                  <td>{bill.voided ? `Voided: ${bill.void_reason ?? ''}` : 'Active'}</td>
                  <td>{canReportsManage && !bill.voided && (voidingBillId === bill.id
                    ? <form onSubmit={event => void voidVendorBill(event, bill)} aria-label={`Void vendor bill ${bill.bill_date}`} className="row-actions">
                      <label className="field">Reason for voiding<input required maxLength={400} value={billVoidReason} disabled={busy}
                        onChange={event => setBillVoidReason(event.target.value)} /></label>
                      <button disabled={busy || !billVoidReason.trim()}>Confirm void</button>
                      <button type="button" className="secondary" disabled={busy}
                        onClick={() => { setVoidingBillId(null); setBillVoidReason(''); }}>Cancel</button>
                    </form>
                    : <button type="button" className="secondary" disabled={busy}
                      onClick={() => { setVoidingBillId(bill.id); setBillVoidReason(''); }}>Void</button>)}</td>
                </tr>)}</tbody>
              </table></div>}
            <p>{vendorBills.notes.join(' ')}</p>
          </>}
        </section>}
        {(paymentsLoading || paymentsError || billPayments) && <section aria-label="Vendor bill payments">
          <h3>Vendor bill payments</h3>
          {paymentsLoading && <p role="status">Loading vendor bill payments…</p>}
          {paymentsError && <p className="alert error" role="alert">{paymentsError}</p>}
          {paymentMessage && <p role="status">{paymentMessage}</p>}
          {canReportsManage && <form onSubmit={event => void addBillPayment(event)} aria-label="Add vendor bill payment">
            <label className="field">Bill<select required value={paymentDraft.bill_id} disabled={busy}
              onChange={event => setPaymentDraft({ ...paymentDraft, bill_id: event.target.value })}>
              <option value="">Choose a bill</option>{(vendorBills?.bills ?? []).filter(bill => !bill.voided && bill.balance !== '0.00').map(bill =>
                <option key={bill.id} value={bill.id}>{bill.bill_date} · {bill.vendor_name} · {bill.amount} (balance {bill.balance})</option>)}
            </select></label>
            <label className="field">Date paid<input type="date" required value={paymentDraft.payment_date} disabled={busy}
              onChange={event => setPaymentDraft({ ...paymentDraft, payment_date: event.target.value })} /></label>
            <label className="field">Amount paid<input required inputMode="decimal" value={paymentDraft.amount} disabled={busy}
              onChange={event => setPaymentDraft({ ...paymentDraft, amount: event.target.value })} /></label>
            <label className="field">Note (optional)<input maxLength={400} value={paymentDraft.note} disabled={busy}
              onChange={event => setPaymentDraft({ ...paymentDraft, note: event.target.value })} /></label>
            <button type="submit" disabled={busy || !paymentDraft.bill_id}>Record bill payment</button>
          </form>}
          {billPayments && billPayments.location_id === locationId && <>
            {billPayments.payments.length === 0 ? <p>No vendor bill payments are saved for this location.</p> :
              <div className="table-wrap" role="region" aria-label="Vendor bill payments table" tabIndex={0}><table>
                <thead><tr><th>Date paid</th><th>Bill date</th><th>Vendor</th><th>Amount</th><th>Note</th><th>Entered by user ID</th><th>Entered at</th><th>Status</th><th></th></tr></thead>
                <tbody>{billPayments.payments.map(payment => <tr key={payment.id}>
                  <td>{payment.payment_date}</td><td>{payment.bill_date}</td><td>{payment.vendor_name}</td>
                  <td>{payment.amount}</td><td>{payment.note ?? '-'}</td><td>{payment.entered_by ?? 'Not recorded'}</td>
                  <td>{payment.entered_at}</td><td>{payment.voided ? `Voided: ${payment.void_reason ?? ''}` : 'Active'}</td>
                  <td>{canReportsManage && !payment.voided && (voidingPaymentId === payment.id
                    ? <form onSubmit={event => void voidBillPayment(event, payment)} aria-label={`Void vendor bill payment ${payment.payment_date}`} className="row-actions">
                      <label className="field">Reason for voiding<input required maxLength={400} value={paymentVoidReason} disabled={busy}
                        onChange={event => setPaymentVoidReason(event.target.value)} /></label>
                      <button disabled={busy || !paymentVoidReason.trim()}>Confirm void</button>
                      <button type="button" className="secondary" disabled={busy}
                        onClick={() => { setVoidingPaymentId(null); setPaymentVoidReason(''); }}>Cancel</button>
                    </form>
                    : <button type="button" className="secondary" disabled={busy}
                      onClick={() => { setVoidingPaymentId(payment.id); setPaymentVoidReason(''); }}>Void</button>)}</td>
                </tr>)}</tbody>
              </table></div>}
            <p>{billPayments.notes.join(' ')}</p>
          </>}
        </section>}
        {(assetsLoading || assetsError || fixedAssets) && <section aria-label="Fixed assets">
          <h3>Fixed assets</h3>
          {assetsLoading && <p role="status">Loading fixed assets…</p>}
          {assetsError && <p className="alert error" role="alert">{assetsError}</p>}
          {assetMessage && <p role="status">{assetMessage}</p>}
          {canReportsManage && <form onSubmit={event => void addFixedAsset(event)} aria-label="Add fixed asset">
            <label className="field">Name<input required maxLength={200} value={assetDraft.name} disabled={busy}
              onChange={event => setAssetDraft({ ...assetDraft, name: event.target.value })} /></label>
            <label className="field">Asset tag (optional)<input maxLength={100} value={assetDraft.asset_tag} disabled={busy}
              onChange={event => setAssetDraft({ ...assetDraft, asset_tag: event.target.value })} /></label>
            <label className="field">Acquired date<input type="date" required value={assetDraft.acquired_date} disabled={busy}
              onChange={event => setAssetDraft({ ...assetDraft, acquired_date: event.target.value })} /></label>
            <label className="field">Cost<input required inputMode="decimal" value={assetDraft.cost} disabled={busy}
              onChange={event => setAssetDraft({ ...assetDraft, cost: event.target.value })} /></label>
            <label className="field">Note (optional)<input maxLength={400} value={assetDraft.note} disabled={busy}
              onChange={event => setAssetDraft({ ...assetDraft, note: event.target.value })} /></label>
            <button type="submit" disabled={busy}>Add fixed asset</button>
          </form>}
          {fixedAssets && fixedAssets.location_id === locationId && <>
            {fixedAssets.assets.length === 0 ? <p>No fixed assets are saved for this location.</p> :
              <div className="table-wrap" role="region" aria-label="Fixed assets table" tabIndex={0}><table>
                <thead><tr><th>Acquired date</th><th>Name</th><th>Asset tag</th><th>Cost</th><th>Note</th><th>Entered by user ID</th><th>Entered at</th><th>Status</th><th></th></tr></thead>
                <tbody>{fixedAssets.assets.map(asset => <tr key={asset.id}>
                  <td>{asset.acquired_date}</td><td>{asset.name}</td><td>{asset.asset_tag ?? '-'}</td><td>{asset.cost}</td>
                  <td>{asset.note ?? '-'}</td><td>{asset.entered_by ?? 'Not recorded'}</td><td>{asset.entered_at}</td>
                  <td>{asset.voided ? `Voided: ${asset.void_reason ?? ''}` : 'Active'}</td>
                  <td>{canReportsManage && !asset.voided && (voidingAssetId === asset.id
                    ? <form onSubmit={event => void voidFixedAsset(event, asset)} aria-label={`Void fixed asset ${asset.name}`} className="row-actions">
                      <label className="field">Reason for voiding<input required maxLength={400} value={assetVoidReason} disabled={busy}
                        onChange={event => setAssetVoidReason(event.target.value)} /></label>
                      <button disabled={busy || !assetVoidReason.trim()}>Confirm void</button>
                      <button type="button" className="secondary" disabled={busy}
                        onClick={() => { setVoidingAssetId(null); setAssetVoidReason(''); }}>Cancel</button>
                    </form>
                    : <button type="button" className="secondary" disabled={busy}
                      onClick={() => { setVoidingAssetId(asset.id); setAssetVoidReason(''); }}>Void</button>)}</td>
                </tr>)}</tbody>
              </table></div>}
            <p>{fixedAssets.notes.join(' ')}</p>
          </>}
        </section>}
        {(bankAccountsLoading || bankAccountsError || bankAccounts) && <section aria-label="Bank accounts">
          <h3>Bank accounts</h3>
          {bankAccountsLoading && <p role="status">Loading bank accounts…</p>}
          {bankAccountsError && <p className="alert error" role="alert">{bankAccountsError}</p>}
          {bankAccountMessage && <p role="status">{bankAccountMessage}</p>}
          {canReportsManage && <form onSubmit={event => void addBankAccount(event)} aria-label="Add bank account">
            <label className="field">Name<input required maxLength={200} value={bankAccountDraft.name} disabled={busy}
              onChange={event => setBankAccountDraft({ ...bankAccountDraft, name: event.target.value })} /></label>
            <label className="field">Account reference (optional)<input maxLength={40} value={bankAccountDraft.account_reference} disabled={busy}
              onChange={event => setBankAccountDraft({ ...bankAccountDraft, account_reference: event.target.value })} /></label>
            <label className="field">Note (optional)<input maxLength={400} value={bankAccountDraft.note} disabled={busy}
              onChange={event => setBankAccountDraft({ ...bankAccountDraft, note: event.target.value })} /></label>
            <button type="submit" disabled={busy}>Add bank account</button>
          </form>}
          {bankAccounts && bankAccounts.location_id === locationId && <>
            {bankAccounts.accounts.length === 0 ? <p>No bank accounts are saved for this location.</p> :
              <div className="table-wrap" role="region" aria-label="Bank accounts table" tabIndex={0}><table>
                <thead><tr><th>Name</th><th>Reference</th><th>Note</th><th>Latest statement date</th><th>Latest statement balance</th><th>Entered by user ID</th><th>Entered at</th><th>Status</th><th></th></tr></thead>
                <tbody>{bankAccounts.accounts.map(account => <tr key={account.id}>
                  <td>{account.name}</td><td>{account.account_reference ?? '-'}</td><td>{account.note ?? '-'}</td>
                  <td>{account.latest_date ?? '-'}</td><td>{account.latest_balance ?? '-'}</td>
                  <td>{account.entered_by ?? 'Not recorded'}</td><td>{account.entered_at}</td>
                  <td>{account.voided ? `Voided: ${account.void_reason ?? ''}` : 'Active'}</td>
                  <td>{canReportsManage && !account.voided && (voidingBankAccountId === account.id
                    ? <form onSubmit={event => void voidBankAccount(event, account)} aria-label={`Void bank account ${account.name}`} className="row-actions">
                      <label className="field">Reason for voiding<input required maxLength={400} value={bankAccountVoidReason} disabled={busy}
                        onChange={event => setBankAccountVoidReason(event.target.value)} /></label>
                      <button disabled={busy || !bankAccountVoidReason.trim()}>Confirm void</button>
                      <button type="button" className="secondary" disabled={busy}
                        onClick={() => { setVoidingBankAccountId(null); setBankAccountVoidReason(''); }}>Cancel</button>
                    </form>
                    : <button type="button" className="secondary" disabled={busy}
                      onClick={() => { setVoidingBankAccountId(account.id); setBankAccountVoidReason(''); }}>Void</button>)}</td>
                </tr>)}</tbody>
              </table></div>}
            <p>{bankAccounts.notes.join(' ')}</p>
          </>}
        </section>}
        {(reconciliationsLoading || reconciliationsError || bankReconciliations) && <section aria-label="Bank reconciliations">
          <h3>Bank reconciliations</h3>
          {reconciliationsLoading && <p role="status">Loading bank reconciliations…</p>}
          {reconciliationsError && <p className="alert error" role="alert">{reconciliationsError}</p>}
          {reconciliationMessage && <p role="status">{reconciliationMessage}</p>}
          {canReportsManage && <form onSubmit={event => void addBankReconciliation(event)} aria-label="Add bank reconciliation">
            <label className="field">Bank account<select required value={reconciliationDraft.account_id} disabled={busy}
              onChange={event => setReconciliationDraft({ ...reconciliationDraft, account_id: event.target.value })}>
              <option value="">Choose an account</option>{(bankAccounts?.accounts ?? []).filter(account => !account.voided).map(account =>
                <option key={account.id} value={account.id}>{account.name}{account.account_reference ? ` (${account.account_reference})` : ''}</option>)}
            </select></label>
            <label className="field">Statement date<input type="date" required value={reconciliationDraft.reconciliation_date} disabled={busy}
              onChange={event => setReconciliationDraft({ ...reconciliationDraft, reconciliation_date: event.target.value })} /></label>
            <label className="field">Statement balance<input required inputMode="decimal" value={reconciliationDraft.statement_balance} disabled={busy}
              onChange={event => setReconciliationDraft({ ...reconciliationDraft, statement_balance: event.target.value })} /></label>
            <label className="field">Note (optional)<input maxLength={400} value={reconciliationDraft.note} disabled={busy}
              onChange={event => setReconciliationDraft({ ...reconciliationDraft, note: event.target.value })} /></label>
            <button type="submit" disabled={busy || !reconciliationDraft.account_id}>Add bank reconciliation</button>
          </form>}
          {bankReconciliations && bankReconciliations.location_id === locationId && <>
            {bankReconciliations.reconciliations.length === 0 ? <p>No bank reconciliations are saved for this location.</p> :
              <div className="table-wrap" role="region" aria-label="Bank reconciliations table" tabIndex={0}><table>
                <thead><tr><th>Statement date</th><th>Bank account</th><th>Statement balance</th><th>Note</th><th>Entered by user ID</th><th>Entered at</th><th>Status</th><th></th></tr></thead>
                <tbody>{bankReconciliations.reconciliations.map(reconciliation => <tr key={reconciliation.id}>
                  <td>{reconciliation.reconciliation_date}</td><td>{reconciliation.account_name}</td>
                  <td>{reconciliation.statement_balance}</td><td>{reconciliation.note ?? '-'}</td>
                  <td>{reconciliation.entered_by ?? 'Not recorded'}</td><td>{reconciliation.entered_at}</td>
                  <td>{reconciliation.voided ? `Voided: ${reconciliation.void_reason ?? ''}` : 'Active'}</td>
                  <td>{canReportsManage && !reconciliation.voided && (voidingReconciliationId === reconciliation.id
                    ? <form onSubmit={event => void voidBankReconciliation(event, reconciliation)} aria-label={`Void bank reconciliation ${reconciliation.reconciliation_date}`} className="row-actions">
                      <label className="field">Reason for voiding<input required maxLength={400} value={reconciliationVoidReason} disabled={busy}
                        onChange={event => setReconciliationVoidReason(event.target.value)} /></label>
                      <button disabled={busy || !reconciliationVoidReason.trim()}>Confirm void</button>
                      <button type="button" className="secondary" disabled={busy}
                        onClick={() => { setVoidingReconciliationId(null); setReconciliationVoidReason(''); }}>Cancel</button>
                    </form>
                    : <button type="button" className="secondary" disabled={busy}
                      onClick={() => { setVoidingReconciliationId(reconciliation.id); setReconciliationVoidReason(''); }}>Void</button>)}</td>
                </tr>)}</tbody>
              </table></div>}
            <p>{bankReconciliations.notes.join(' ')}</p>
          </>}
        </section>}
        {locationId && <ManualAccounting key={locationId} locationId={locationId} asOf={asOf} canManage={canReportsManage} busy={busy} request={request} onBusyChange={onBusyChange} />}
        {pnl && <section aria-label="Payment-based invoice P and L summary">
          <h3>P&amp;L summary: invoice payments</h3>
          <dl>
            <dt>Revenue</dt><dd>{pnl.revenue}</dd>
            <dt>COGS</dt><dd>{pnl.cogs}</dd>
            <dt>Expenses</dt><dd>{pnl.expenses}</dd>
            <dt>Net</dt><dd>{pnl.net}</dd>
          </dl>
          <p>{pnl.notes.join(' ')}</p>
        </section>}
        {accrualPnl && <section aria-label="Accrual P and L summary">
          <h3>Accrual P&amp;L summary</h3>
          <dl>
            <dt>Revenue</dt><dd>{accrualPnl.revenue}</dd>
            <dt>COGS</dt><dd>{accrualPnl.cogs}</dd>
            <dt>Expenses</dt><dd>{accrualPnl.expenses}</dd>
            <dt>Net</dt><dd>{accrualPnl.net}</dd>
          </dl>
          <h4>Expenses by category</h4>
          {accrualPnl.expenses_by_category.length === 0 ? <p>No expenses in this period.</p> : <div className="table-wrap" role="region" aria-label="Expenses by category table" tabIndex={0}><table>
            <thead><tr><th>Category</th><th>Amount</th><th>Count</th></tr></thead>
            <tbody>{accrualPnl.expenses_by_category.map(row => <tr key={row.category}>
              <td>{row.category}</td><td>{row.amount}</td><td>{row.count}</td>
            </tr>)}</tbody>
          </table></div>}
          <p>{accrualPnl.notes.join(' ')}</p>
        </section>}
        {cashFlow && <section aria-label="Cash flow">
          <h3>Cash flow</h3>
          <dl>
            <dt>Cash inflows</dt><dd>{cashFlow.inflow_total}</dd>
            <dt>Cash outflows</dt><dd>{cashFlow.outflow_total}</dd>
            <dt>Net cash flow</dt><dd>{cashFlow.net_cash_flow}</dd>
          </dl>
          {[['Inflows', cashFlow.inflows], ['Outflows', cashFlow.outflows]].map(([label, rows]) => <Fragment key={String(label)}>
            <h4>{String(label)}</h4>
            {(rows as CashFlowRow[]).length === 0 ? <p>None in this period.</p> : <div className="table-wrap" role="region" aria-label={`${String(label)} table`} tabIndex={0}><table>
              <thead><tr><th>Category</th><th>Method</th><th>Amount</th><th>Count</th></tr></thead>
              <tbody>{(rows as CashFlowRow[]).map(row => <tr key={`${row.category}-${row.method}`}>
                <td>{cashFlowLabels[row.category] ?? row.category.replaceAll('_', ' ')}</td><td>{row.method.replaceAll('_', ' ')}</td><td>{row.amount}</td><td>{row.count}</td>
              </tr>)}</tbody>
            </table></div>}
          </Fragment>)}
          <p>{cashFlow.notes.join(' ')}</p>
        </section>}
        {storeCredit && <section aria-label="Store credit">
          <h3>Store credit</h3>
          <dl>
            <dt>Opening balance</dt><dd>{storeCredit.opening_balance}</dd>
            <dt>Credit issued</dt><dd>{storeCredit.issued}</dd>
            <dt>Issues</dt><dd>{storeCredit.issued_count}</dd>
            <dt>Credit redeemed</dt><dd>{storeCredit.redeemed}</dd>
            <dt>Redemptions</dt><dd>{storeCredit.redeemed_count}</dd>
            <dt>Closing balance</dt><dd>{storeCredit.closing_balance}</dd>
          </dl>
          <p>{storeCredit.notes.join(' ')}</p>
        </section>}
        {customerDeposits && <section aria-label="Customer deposit activity">
          <h3>Customer deposit activity</h3>
          <dl>
            <dt>Opening deposit balance</dt><dd>{customerDeposits.opening_balance}</dd>
            <dt>Deposits received</dt><dd>{customerDeposits.received}</dd>
            <dt>Deposit receipt transactions</dt><dd>{customerDeposits.received_count}</dd>
            <dt>Deposits applied</dt><dd>{customerDeposits.applied}</dd>
            <dt>Deposit application transactions</dt><dd>{customerDeposits.applied_count}</dd>
            <dt>Deposits unapplied</dt><dd>{customerDeposits.unapplied}</dd>
            <dt>Deposit unapplication transactions</dt><dd>{customerDeposits.unapplied_count}</dd>
            <dt>Deposits refunded</dt><dd>{customerDeposits.refunded}</dd>
            <dt>Deposit refund transactions</dt><dd>{customerDeposits.refunded_count}</dd>
            <dt>Closing deposit balance</dt><dd>{customerDeposits.closing_balance}</dd>
          </dl>
          <p>{customerDeposits.notes.join(' ')}</p>
        </section>}
        {ecommerce && <section aria-label="E-commerce revenue">
          <h3>E-commerce revenue</h3>
          {ecommerce.rows.length === 0 ? <p>No shipped online orders in this period.</p> : <div className="table-wrap" role="region" aria-label="E-commerce revenue table" tabIndex={0}><table>
            <thead><tr><th>Source</th><th>Currency</th><th>Orders</th><th>Gross</th><th>Returns</th><th>Returned</th><th>Net</th></tr></thead>
            <tbody>{ecommerce.rows.map(row => <tr key={`${row.source}-${row.currency_code}`}>
              <td>{row.source}</td><td>{row.currency_code}</td><td>{row.order_count}</td><td>{row.gross_revenue}</td>
              <td>{row.returned_count}</td><td>{row.returned_revenue}</td><td>{row.net_revenue}</td>
            </tr>)}</tbody>
          </table></div>}
          {ecommerce.by_currency.map(row => <p key={row.currency_code}>
            {row.currency_code} total: gross {row.gross_revenue}, returned {row.returned_revenue}, net {row.net_revenue}.
          </p>)}
          <p>{ecommerce.notes.join(' ')}</p>
        </section>}
        {taxActivity && taxActivity.location_id === locationId && <section aria-label="Tax activity">
          <h3>Tax activity by jurisdiction</h3>
          {taxActivity.rows.length === 0 ? <p>No tax activity in this period.</p> : <div className="table-wrap" role="region" aria-label="Tax activity table" tabIndex={0}><table>
            <thead><tr><th>Level</th><th>Jurisdiction</th><th>Rate</th><th>Invoice tax</th><th>POS tax</th><th>Voided invoice tax</th><th>POS refund tax</th><th>Net tax</th></tr></thead>
            <tbody>{taxActivity.rows.map(row => <tr key={JSON.stringify([row.jurisdiction_level, row.jurisdiction_name, row.rate])}>
              <td>{row.jurisdiction_level}</td><td>{row.jurisdiction_name}</td><td>{row.rate}</td>
              <td>{row.invoice_tax}</td><td>{row.pos_tax}</td><td>{row.voided_invoice_tax}</td><td>{row.pos_refund_tax}</td><td>{row.net_tax}</td>
            </tr>)}</tbody>
          </table></div>}
          <p>Total net tax: {taxActivity.total_net_tax}.</p>
          <p>{taxActivity.notes.join(' ')}</p>
        </section>}
        {tax && <section aria-label="Tax liability">
          <h3>Tax liability by jurisdiction</h3>
          <div className="table-wrap" role="region" aria-label="Tax liability table" tabIndex={0}><table>
            <thead><tr><th>Level</th><th>Jurisdiction</th><th>Rate</th><th>Invoice tax</th><th>POS tax (net)</th><th>Taxable base</th><th>Tax collected</th><th>Invoices</th><th>POS sales</th></tr></thead>
            <tbody>{tax.rows.map(row => <tr key={`${row.jurisdiction_level}-${row.jurisdiction_name}-${row.rate}`}>
              <td>{row.jurisdiction_level}</td><td>{row.jurisdiction_name}</td><td>{row.rate}</td><td>{row.invoice_tax_collected}</td><td>{row.pos_tax_collected}</td><td>{row.taxable_base}</td><td>{row.tax_collected}</td><td>{row.invoice_count}</td><td>{row.pos_sale_count}</td>
            </tr>)}</tbody>
          </table></div>
          <p>Total: {tax.total_tax_collected}. {tax.note}</p>
        </section>}
        {filings && <section aria-label="Tax filing forms">
          <h3>Sales tax filing forms</h3>
          {filings.forms.length === 0 ? <p>No tax collected in this period.</p> :
            <div className="table-wrap" role="region" aria-label="Sales tax filing forms table" tabIndex={0}><table>
              <thead><tr><th>Level</th><th>Jurisdiction</th><th>Rate</th><th>Invoice taxable sales</th><th>Invoice tax</th><th>POS taxable sales (net)</th><th>POS tax (net)</th><th>Total taxable sales</th><th>Total tax due</th></tr></thead>
              <tbody>{filings.forms.map(form => <tr key={`${form.jurisdiction_level}-${form.jurisdiction_name}-${form.rate}`}>
                <td>{form.jurisdiction_level}</td><td>{form.jurisdiction_name}</td><td>{form.rate}</td>
                <td>{form.invoice_taxable_base}</td><td>{form.invoice_tax_collected}</td>
                <td>{form.pos_taxable_base}</td><td>{form.pos_tax_collected}</td>
                <td>{form.taxable_base}</td><td>{form.tax_collected}</td>
              </tr>)}</tbody>
            </table></div>}
          <p>{filings.form_count} filing form(s). Total tax due: {filings.total_tax_collected}. {filings.note}</p>
        </section>}
        <h3>Reports as of a date</h3>
        <label className="field">As of<input type="date" required value={asOf} aria-invalid={!!asOfError} aria-describedby={asOfError ? 'reports-as-of-error' : undefined} onChange={event => { setAsOf(event.target.value); setAsOfError(null); }} /></label>
        {asOfError && <p id="reports-as-of-error" role="alert">{asOfError}</p>}
        <button type="button" onClick={() => void loadReports()} disabled={busy}>Refresh reports</button>
        {historicalBillsError && <p className="alert error" role="alert">Could not load historical vendor bill balances: {historicalBillsError}</p>}
        {balanceSheet && balanceSheet.location_id === locationId && <section aria-label="Balance sheet">
          <h3>Balance sheet</h3>
          <p>As of {balanceSheet.as_of}</p>
          <dl>
            <dt>Opening cash{balanceSheet.opening_as_of ? ` (at ${balanceSheet.opening_as_of})` : ''}</dt><dd>{balanceSheet.opening_cash}</dd>
            <dt>POS cash sales {balanceSheet.opening_as_of ? 'after opening date' : 'through as-of date'}</dt><dd>{balanceSheet.pos_cash_sales}</dd>
            <dt>POS cash refunds {balanceSheet.opening_as_of ? 'after opening date' : 'through as-of date'}</dt><dd>{balanceSheet.pos_cash_refunds}</dd>
            <dt>Owner contributions {balanceSheet.opening_as_of ? 'after opening date' : 'through as-of date'}</dt><dd>{balanceSheet.owner_contributions}</dd>
            <dt>Owner draws {balanceSheet.opening_as_of ? 'after opening date' : 'through as-of date'}</dt><dd>{balanceSheet.owner_draws}</dd>
            <dt>Cash</dt><dd>{balanceSheet.cash}</dd>
            <dt>Invoice receivables</dt><dd>{balanceSheet.invoice_receivables}</dd>
            <dt>Inventory at cost</dt><dd>{balanceSheet.inventory}</dd>
            <dt>Fixed assets at cost</dt><dd>{balanceSheet.fixed_assets}</dd>
            <dt>Bank balances</dt><dd>{balanceSheet.bank_balances}</dd>
            <dt>Total assets</dt><dd>{balanceSheet.total_assets}</dd>
            <dt>Store credit</dt><dd>{balanceSheet.store_credit}</dd>
            <dt>Customer deposits</dt><dd>{balanceSheet.customer_deposits}</dd>
            <dt>Sales tax collected</dt><dd>{balanceSheet.sales_tax_collected}</dd>
            <dt>Sales tax remitted</dt><dd>{balanceSheet.sales_tax_remitted}</dd>
            <dt>Sales tax owed</dt><dd>{balanceSheet.sales_tax_owed}</dd>
            <dt>Vendor bills</dt><dd>{balanceSheet.vendor_bills_total}</dd>
            <dt>Vendor bill payments</dt><dd>{balanceSheet.vendor_bill_payments}</dd>
            <dt>Accounts payable</dt><dd>{balanceSheet.accounts_payable}</dd>
            <dt>Total liabilities</dt><dd>{balanceSheet.total_liabilities}</dd>
            <dt>Opening owner equity</dt><dd>{balanceSheet.opening_owner_equity}</dd>
            <dt>Owner equity</dt><dd>{balanceSheet.owner_equity}</dd>
            <dt>Check line (assets minus liabilities minus equity)</dt><dd>{balanceSheet.check}</dd>
          </dl>
          <p>{balanceSheet.notes.join(' ')}</p>
        </section>}
        {historicalVendorBills && historicalVendorBills.location_id === locationId && <section aria-label="Historical vendor bill balances">
          <h3>Historical vendor bill balances</h3>
          <p>Recorded as of {historicalVendorBills.as_of}.</p>
          <dl><dt>Total owed</dt><dd>{historicalVendorBills.total_owed}</dd></dl>
          {historicalVendorBills.bills.length === 0 ? <p>No vendor bills are included as of this date.</p> :
            <div className="table-wrap" role="region" aria-label="Historical vendor bill balances table" tabIndex={0}><table>
              <thead><tr><th>Bill date</th><th>Vendor</th><th>Due date</th><th>Bill number</th><th>Amount</th><th>Paid</th><th>Balance</th></tr></thead>
              <tbody>{historicalVendorBills.bills.map(bill => <tr key={bill.id}>
                <td>{bill.bill_date}</td><td>{bill.vendor_name}</td><td>{bill.due_date ?? '-'}</td><td>{bill.bill_number ?? '-'}</td>
                <td>{bill.amount}</td><td>{bill.paid}</td><td>{bill.balance}</td>
              </tr>)}</tbody>
            </table></div>}
          <p>{historicalVendorBills.notes.join(' ')}</p>
        </section>}
        {historicalExpenses && historicalExpenses.location_id === locationId && <section aria-label="Historical expenses">
          <h3>Historical expenses</h3>
          <p>Expense dates: {historicalExpenses.from ?? 'all'} to {historicalExpenses.to ?? 'all'}. Recorded as of {historicalExpenses.as_of}.</p>
          <dl>
            <dt>Total recorded expenses</dt><dd>{historicalExpenses.total_amount}</dd>
            <dt>Expenses in date range</dt><dd>{historicalExpenses.expense_count}</dd>
            <dt>Starting snapshots unavailable as of this date (whole location)</dt><dd>{historicalExpenses.missing_baseline_count}</dd>
            <dt>Expenses with uncertain record order (whole location)</dt><dd>{historicalExpenses.order_uncertain_count}</dd>
          </dl>
          {historicalExpenses.rows.length === 0 ? <p>No recorded expenses in this date range.</p> : <div className="table-wrap" role="region" aria-label="Historical expenses table" tabIndex={0}><table>
            <thead><tr><th>Expense date</th><th>Category</th><th>Description</th><th>Amount</th><th>Tax</th><th>Snapshot source</th><th>Recorded at</th><th>Record order</th></tr></thead>
            <tbody>{historicalExpenses.rows.map(row => <tr key={row.expense_id}>
              <td>{row.expense_date}</td><td>{row.category}</td><td>{row.description}</td><td>{row.amount}</td><td>{row.tax_amount}</td>
              <td>{row.event_type}</td><td>{row.recorded_at}</td><td>{row.order_uncertain ? 'Uncertain' : 'Not flagged'}</td>
            </tr>)}</tbody>
          </table></div>}
          <p>{historicalExpenses.notes.join(' ')}</p>
        </section>}
        {receivables && receivables.location_id === locationId && <section aria-label="Invoice receivables">
          <h3>Invoice receivables</h3>
          <p>As of {receivables.as_of}</p>
          <dl>
            <dt>Outstanding balance</dt><dd>{receivables.outstanding_balance}</dd>
            <dt>Invoices</dt><dd>{receivables.invoice_count}</dd>
          </dl>
          {receivables.rows.length === 0 ? <p>No outstanding invoices as of this date.</p> : <div className="table-wrap" role="region" aria-label="Invoice receivables table" tabIndex={0}><table>
            <thead><tr><th>Invoice</th><th>Customer</th><th>Issued</th><th>Total</th><th>Payments</th><th>Deposits applied</th><th>Deposits unapplied</th><th>Balance due</th></tr></thead>
            <tbody>{receivables.rows.map(row => <tr key={row.invoice_id}>
              <td>{row.number}</td><td>{row.customer_name ?? 'Walk-in'}</td><td>{row.issued_date}</td><td>{row.total}</td>
              <td>{row.payments}</td><td>{row.applied}</td><td>{row.unapplied}</td><td>{row.balance_due}</td>
            </tr>)}</tbody>
          </table></div>}
          <p>{receivables.notes.join(' ')}</p>
        </section>}
        {invoiceAge && invoiceAge.location_id === locationId && <section aria-label="Invoice balances by age">
          <h3>Invoice balances by age</h3>
          <p>As of {invoiceAge.as_of}</p>
          <div className="table-wrap" role="region" aria-label="Invoice age summary table" tabIndex={0}><table>
            <thead><tr><th>Days since issue</th><th>Amount</th><th>Invoices</th></tr></thead>
            <tbody>{invoiceAge.buckets.map(bucket => <tr key={bucket.bucket}>
              <td>{bucket.bucket === 'negative' ? 'Negative balances' : bucket.bucket}</td><td>{bucket.amount}</td><td>{bucket.count}</td>
            </tr>)}</tbody>
          </table></div>
          <dl>
            <dt>Positive balances</dt><dd>{invoiceAge.positive_total}</dd>
            <dt>Negative balances</dt><dd>{invoiceAge.negative_total}</dd>
            <dt>Net balance</dt><dd>{invoiceAge.net_total}</dd>
          </dl>
          {invoiceAge.rows.length === 0 ? <p>No invoice balances as of this date.</p> : <div className="table-wrap" role="region" aria-label="Invoice age detail table" tabIndex={0}><table>
            <thead><tr><th>Invoice</th><th>Customer</th><th>Issued</th><th>Days since issue</th><th>Group</th><th>Balance</th></tr></thead>
            <tbody>{invoiceAge.rows.map(row => <tr key={row.invoice_id}>
              <td>{row.number}</td><td>{row.customer_name ?? 'Walk-in'}</td><td>{row.issued_date}</td>
              <td>{row.age_days}</td><td>{row.bucket === 'negative' ? 'Negative balance' : row.bucket}</td><td>{row.balance_due}</td>
            </tr>)}</tbody>
          </table></div>}
          <p>{invoiceAge.notes.join(' ')}</p>
        </section>}
        {liabilities && liabilities.location_id === locationId && <section aria-label="Liability balances">
          <h3>Liability balances</h3>
          <p>As of {liabilities.as_of}</p>
          <dl>
            <dt>Store credit balance</dt><dd>{liabilities.store_credit_balance}</dd>
            <dt>Customer deposit balance</dt><dd>{liabilities.deposit_balance}</dd>
            <dt>Total balance</dt><dd>{liabilities.total_balance}</dd>
          </dl>
          <p>{liabilities.notes.join(' ')}</p>
        </section>}
        <h3>Inventory valuation</h3>
        {valuation && <section aria-label="Inventory valuation">
          <div className="table-wrap" role="region" aria-label="Inventory valuation table" tabIndex={0}><table>
            <thead><tr><th>SKU</th><th>Name</th><th>Quantity</th><th>Average cost</th><th>Serialized units</th><th>Value</th></tr></thead>
            <tbody>{valuation.rows.map(row => <tr key={row.sku}>
              <td>{row.sku}</td><td>{row.name}</td><td>{row.bulk_quantity}</td><td>{row.average_cost}{row.cost_uncertain && ' (Cost uncertain)'}</td><td>{row.serialized_units}</td><td>{row.value}</td>
            </tr>)}</tbody>
          </table></div>
          {valuation.rows.some(row => row.cost_uncertain) && <p>Cost uncertain: the recorded average cost may include stock movements outside the selected date.</p>}
          <p>Total value: {valuation.total_value}. {valuation.method}</p>
        </section>}
      </>}
    </section>
  );
}
