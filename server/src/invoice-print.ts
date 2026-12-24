import { createHash } from 'node:crypto';
import type { InvoiceView } from './invoices.js';

type Row = Record<string, unknown>;

const PRINT_SCRIPT = "document.getElementById('print-invoice').addEventListener('click',function(){window.print();});";
const PRINT_SCRIPT_HASH = `sha256-${createHash('sha256').update(PRINT_SCRIPT, 'utf8').digest('base64')}`;
export const invoicePrintCsp = `default-src 'none'; style-src 'unsafe-inline'; script-src '${PRINT_SCRIPT_HASH}'; base-uri 'none'; form-action 'none'`;

function clean(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r\n?/g, '\n');
}

function oneLine(value: unknown): string {
  return clean(value).replace(/\s*\n\s*/g, ' ').trim();
}

function dateOnly(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = oneLine(value);
  if (!text) return '';
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? text.slice(0, 10) : parsed.toISOString().slice(0, 10);
}

function esc(value: unknown): string {
  return clean(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function escLines(value: unknown): string {
  return esc(value).replace(/\n/g, '<br>');
}

function sumMoney(values: unknown[]): string {
  const cents = values.reduce<number>((sum, value) => sum + Math.round(Number(oneLine(value) || '0') * 100), 0);
  return (cents / 100).toFixed(2);
}

function netDepositAmount(row: Row): string {
  const cents = Math.round(Number(oneLine(row.amount) || '0') * 100) - Math.round(Number(oneLine(row.unapplied) || '0') * 100);
  return (cents / 100).toFixed(2);
}

function percent(rate: unknown): string {
  const number = Number(oneLine(rate));
  if (!Number.isFinite(number)) return oneLine(rate);
  return `${Number((number * 100).toFixed(4))}%`;
}

function footerParts(branding: Row): string[] {
  const parts: string[] = [];
  for (const value of [branding.invoice_footer, branding.email_footer]) {
    const text = clean(value).trim();
    if (text) parts.push(text);
  }
  const contact = [oneLine(branding.support_email), oneLine(branding.support_phone), oneLine(branding.website)].filter(Boolean);
  if (contact.length) parts.push(contact.join('  |  '));
  const taxId = oneLine(branding.tax_id);
  if (taxId) parts.push(`Tax ID: ${taxId}`);
  return parts;
}

export function invoicePrintHtml(invoice: InvoiceView, branding: Row, location: Row): string {
  const brand = oneLine(branding.brand_name) || oneLine(invoice.location_name) || 'Invoice';
  const number = oneLine(invoice.number);
  const invoiceHeader = clean(branding.invoice_header).trim();
  const primary = /^#[0-9a-fA-F]{6}$/.test(oneLine(branding.primary)) ? oneLine(branding.primary) : '#1f2937';
  const lines = (invoice.lines ?? []).map(row => ({
    description: clean(row.description), quantity: oneLine(row.quantity), unit_price: oneLine(row.unit_price),
    line_subtotal: oneLine(row.line_subtotal), tax_amount: oneLine(row.tax_amount),
  }));
  const taxLines = (invoice.tax_lines ?? []).map(row => ({
    level: oneLine(row.jurisdiction_level), name: oneLine(row.jurisdiction_name), rate: oneLine(row.rate),
    taxable_amount: oneLine(row.taxable_amount), tax_amount: oneLine(row.tax_amount),
  }));
  const payments = (invoice.payments ?? []).map(row => ({
    created_at: dateOnly(row.created_at), method: oneLine(row.method), reference: oneLine(row.reference), amount: oneLine(row.amount),
  }));
  const deposits = (invoice.deposits ?? []).map(row => ({
    created_at: dateOnly(row.deposit_created_at ?? row.created_at), method: oneLine(row.method), reference: oneLine(row.reference), amount: netDepositAmount(row),
  }));
  const voided = invoice.voided && typeof invoice.voided === 'object' ? invoice.voided : null;
  const footer = footerParts(branding);

  const locationName = oneLine(location.name) || oneLine(invoice.location_name);
  const cityLine = [oneLine(location.city), oneLine(location.region), oneLine(location.postal_code)].filter(Boolean).join(', ');
  const addressParts = [oneLine(location.address_line1), oneLine(location.address_line2), cityLine, oneLine(location.country)].filter(Boolean);
  const contactLine = [oneLine(location.phone), oneLine(location.email)].filter(Boolean).join('  |  ');

  const lineRows = lines.map(line =>
    `<tr><td>${escLines(line.description)}</td><td class="num">${esc(line.quantity)}</td>` +
    `<td class="num">${esc(line.unit_price)}</td><td class="num">${esc(line.tax_amount)}</td><td class="num">${esc(line.line_subtotal)}</td></tr>`).join('');
  const taxRows = taxLines.map(taxLine =>
    `<tr><td>${esc(taxLine.name)}${taxLine.level ? ` (${esc(taxLine.level)})` : ''}</td>` +
    `<td class="num">${esc(percent(taxLine.rate))}</td><td class="num">${esc(taxLine.taxable_amount)}</td>` +
    `<td class="num">${esc(taxLine.tax_amount)}</td></tr>`).join('');
  const paymentRows = payments.map(payment =>
    `<tr><td>${esc(payment.created_at)}</td><td>${esc(payment.method)}</td><td>${esc(payment.reference)}</td>` +
    `<td class="num">${esc(payment.amount)}</td></tr>`).join('');
  const depositRows = deposits.map(deposit =>
    `<tr><td>${esc(deposit.created_at)}</td><td>${esc(deposit.method)}</td><td>${esc(deposit.reference)}</td>` +
    `<td class="num">${esc(deposit.amount)}</td></tr>`).join('');

  const fromLines = [
    locationName ? `<div class="strong">${esc(locationName)}</div>` : '',
    ...addressParts.map(part => `<div>${esc(part)}</div>`),
    contactLine ? `<div>${esc(contactLine)}</div>` : '',
    oneLine(branding.tax_id) ? `<div>Tax ID: ${esc(oneLine(branding.tax_id))}</div>` : '',
  ].join('');

  const totalsRows = [
    `<tr><td>Subtotal</td><td class="num">${esc(oneLine(invoice.subtotal))}</td></tr>`,
    `<tr><td>Tax</td><td class="num">${esc(oneLine(invoice.tax_total))}</td></tr>`,
    `<tr class="strong"><td>Total</td><td class="num">${esc(oneLine(invoice.total))}</td></tr>`,
    payments.length > 0 ? `<tr><td>Payments</td><td class="num">${esc(sumMoney(payments.map(payment => payment.amount)))}</td></tr>` : '',
    deposits.length > 0 ? `<tr><td>Deposits</td><td class="num">${esc(sumMoney(deposits.map(deposit => deposit.amount)))}</td></tr>` : '',
    `<tr class="strong"><td>Balance due</td><td class="num">${esc(oneLine(invoice.balance_due))}</td></tr>`,
  ].join('');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Invoice No. ${esc(number)} - ${esc(brand)}</title>
<style>
  :root { color-scheme: light; --invoice-primary: ${esc(primary)}; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: #f3f4f6; color: #111827; font-family: Arial, Helvetica, sans-serif; font-size: 13px; line-height: 1.45; }
  .toolbar { max-width: 820px; margin: 0 auto 14px; text-align: right; }
  .toolbar button { padding: 9px 16px; border: 0; border-radius: 6px; background: var(--invoice-primary); color: #ffffff; font: inherit; font-weight: 700; cursor: pointer; }
  .invoice { max-width: 820px; margin: 0 auto; padding: 32px; background: #ffffff; border-top: 4px solid var(--invoice-primary); box-shadow: 0 4px 18px rgba(0, 0, 0, 0.08); }
  .doc-head { display: flex; justify-content: space-between; gap: 24px; align-items: flex-start; }
  .doc-head h1 { margin: 0 0 6px; font-size: 22px; }
  .doc-head .label { font-size: 20px; font-weight: 800; letter-spacing: 0.04em; }
  .doc-head .number { font-weight: 700; margin-top: 2px; }
  .doc-id { text-align: right; white-space: nowrap; }
  .muted { color: #4b5563; }
  .strong { font-weight: 700; }
  .preline { white-space: pre-line; }
  .rule { height: 2px; margin: 16px 0; background: var(--invoice-primary); border: 0; }
  .parties { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-bottom: 18px; }
  .parties h2 { margin: 0 0 4px; color: #6b7280; font-size: 10px; letter-spacing: 0.06em; text-transform: uppercase; }
  .void { margin-top: 4px; color: #b91c1c; font-size: 14px; font-weight: 800; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th { padding: 6px 8px; border-bottom: 1px solid #d1d5db; background: #f3f4f6; color: #4b5563; font-size: 10px; letter-spacing: 0.04em; text-align: left; text-transform: uppercase; }
  td { padding: 6px 8px; border-bottom: 1px solid #e5e7eb; vertical-align: top; }
  tbody tr:last-child td { border-bottom: 0; }
  .num { text-align: right; white-space: nowrap; }
  .totals { width: 260px; margin: 14px 0 0 auto; }
  .totals td { padding: 3px 8px; border-bottom: 0; }
  .section { margin-top: 22px; }
  .section h2 { margin: 0 0 8px; font-size: 13px; }
  .void-note { margin-top: 14px; color: #b91c1c; font-weight: 700; }
  footer { margin-top: 28px; padding-top: 12px; border-top: 1px solid #e5e7eb; color: #6b7280; font-size: 11px; line-height: 1.5; }
  @media print {
    @page { size: auto; margin: 14mm; }
    body { padding: 0; background: #ffffff; font-size: 11pt; }
    .no-print { display: none !important; }
    .invoice { max-width: none; margin: 0; padding: 0; border: 0; box-shadow: none; }
    .invoice, .invoice * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    tr, .parties, .section { break-inside: avoid; }
    thead { display: table-header-group; }
  }
</style>
</head>
<body>
<div class="toolbar no-print"><button id="print-invoice" type="button">Print invoice</button></div>
<article class="invoice">
  <header class="doc-head">
    <div>
      <h1>${esc(brand)}</h1>
      ${invoiceHeader ? `<div class="muted preline">${escLines(invoiceHeader)}</div>` : ''}
    </div>
    <div class="doc-id">
      <div class="label">INVOICE</div>
      <div class="number">No. ${esc(number)}</div>
      <div class="muted">Date ${esc(dateOnly(invoice.created_at))}</div>
      ${voided ? '<div class="void">VOID</div>' : ''}
    </div>
  </header>
  <hr class="rule">
  <section class="parties">
    <div>
      <h2>Bill to</h2>
      <div class="strong">${esc(oneLine(invoice.customer_name) || 'Walk-in customer')}</div>
      ${invoice.customer_tax_exempt === true ? '<div class="muted">Tax exempt</div>' : ''}
    </div>
    <div>
      <h2>From</h2>
      ${fromLines}
    </div>
  </section>
  <table>
    <thead><tr><th>Description</th><th class="num">Qty</th><th class="num">Unit price</th><th class="num">Tax</th><th class="num">Amount</th></tr></thead>
    <tbody>${lineRows}</tbody>
  </table>
  <table class="totals"><tbody>${totalsRows}</tbody></table>
  ${voided ? `<div class="void-note">VOID${oneLine(voided.reason) ? `: ${esc(oneLine(voided.reason))}` : ''}</div>` : ''}
  ${taxLines.length > 0 ? `<section class="section"><h2>Tax breakdown</h2><table>` +
    `<thead><tr><th>Jurisdiction</th><th class="num">Rate</th><th class="num">Taxable</th><th class="num">Tax</th></tr></thead>` +
    `<tbody>${taxRows}</tbody></table></section>` : ''}
  ${payments.length > 0 ? `<section class="section"><h2>Payments</h2><table>` +
    `<thead><tr><th>Date</th><th>Method</th><th>Reference</th><th class="num">Amount</th></tr></thead>` +
    `<tbody>${paymentRows}</tbody></table></section>` : ''}
  ${deposits.length > 0 ? `<section class="section"><h2>Deposits</h2><table>` +
    `<thead><tr><th>Date</th><th>Method</th><th>Reference</th><th class="num">Amount</th></tr></thead>` +
    `<tbody>${depositRows}</tbody></table></section>` : ''}
  ${footer.length > 0 ? `<footer>${footer.map(part => escLines(part)).join('<br>')}</footer>` : ''}
</article>
<script>${PRINT_SCRIPT}</script>
</body>
</html>
`;
}
