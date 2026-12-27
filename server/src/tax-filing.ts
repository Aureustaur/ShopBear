import { createHash } from 'node:crypto';

type Row = Record<string, unknown>;

const PRINT_SCRIPT = "document.getElementById('print-tax-filing').addEventListener('click',function(){window.print();});";
const PRINT_SCRIPT_HASH = `sha256-${createHash('sha256').update(PRINT_SCRIPT, 'utf8').digest('base64')}`;
export const taxFilingCsp = `default-src 'none'; style-src 'unsafe-inline'; script-src '${PRINT_SCRIPT_HASH}'; base-uri 'none'; form-action 'none'`;

function clean(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r\n?/g, '\n');
}

function oneLine(value: unknown): string {
  return clean(value).replace(/\s*\n\s*/g, ' ').trim();
}

function esc(value: unknown): string {
  return clean(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function escLines(value: unknown): string {
  return esc(value).replace(/\n/g, '<br>');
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

function levelLabel(level: unknown): string {
  const value = oneLine(level);
  return value ? `${value.charAt(0).toUpperCase()}${value.slice(1)}` : '';
}

export function taxFilingHtml(packet: Row, branding: Row, location: Row): string {
  const brand = oneLine(branding.brand_name) || oneLine(packet.location_name) || 'Tax Filing';
  const legalName = oneLine(branding.legal_name);
  const invoiceHeader = clean(branding.invoice_header).trim();
  const primary = /^#[0-9a-fA-F]{6}$/.test(oneLine(branding.primary)) ? oneLine(branding.primary) : '#1f2937';
  const from = oneLine(packet.from);
  const to = oneLine(packet.to);
  const generatedAt = oneLine(packet.generated_at);
  const forms = Array.isArray(packet.forms) ? packet.forms as Row[] : [];
  const footer = footerParts(branding);

  const locationName = oneLine(location.name) || oneLine(packet.location_name);
  const cityLine = [oneLine(location.city), oneLine(location.region), oneLine(location.postal_code)].filter(Boolean).join(', ');
  const addressParts = [oneLine(location.address_line1), oneLine(location.address_line2), cityLine, oneLine(location.country)].filter(Boolean);
  const contactLine = [oneLine(location.phone), oneLine(location.email)].filter(Boolean).join('  |  ');

  const formHtml = forms.map(form => {
    const jurisdictionName = oneLine(form.jurisdiction_name);
    const level = levelLabel(form.jurisdiction_level);
    const layout = form.layout && typeof form.layout === 'object' ? form.layout as Row : null;
    if (layout) {
      const fieldValue = (source: unknown): string => {
        switch (oneLine(source)) {
          case 'jurisdiction_name': return jurisdictionName;
          case 'jurisdiction_level': return level;
          case 'rate': return percent(form.rate);
          case 'filing_period': return `${from} to ${to}`;
          case 'invoice_taxable_base': return oneLine(form.invoice_taxable_base);
          case 'invoice_tax_collected': return oneLine(form.invoice_tax_collected);
          case 'invoice_count': return oneLine(form.invoice_count ?? 0);
          case 'pos_taxable_base': return oneLine(form.pos_taxable_base);
          case 'pos_tax_collected': return oneLine(form.pos_tax_collected);
          case 'pos_sale_count': return oneLine(form.pos_sale_count ?? 0);
          case 'taxable_base': return oneLine(form.taxable_base);
          case 'tax_collected': return oneLine(form.tax_collected);
          default: return '';
        }
      };
      const fields = Array.isArray(layout.fields) ? layout.fields as Row[] : [];
      const rows = fields.map(field => {
        const label = oneLine(field.label) || oneLine(field.source);
        const value = fieldValue(field.source);
        const total = oneLine(field.source) === 'tax_collected';
        return `<tr${total ? ' class="strong total"' : ''}><th>${esc(label)}</th><td class="num">${esc(value)}</td></tr>`;
      }).join('\n      ');
      const formNumber = oneLine(layout.form_number);
      const accountReference = oneLine(layout.account_reference);
      const footerText = oneLine(layout.footer_text);
      return `<article class="filing">
  <header class="filing-head">
    <div>
      <div class="eyebrow">${esc(oneLine(layout.form_title))}</div>
      <h2>${esc(jurisdictionName)}</h2>
      <div class="muted">${esc(level)} jurisdiction${formNumber ? ` &middot; Form ${esc(formNumber)}` : ''}${accountReference ? ` &middot; Account ${esc(accountReference)}` : ''}</div>
    </div>
    <div class="right">
      <div><span class="muted">Rate</span> <strong>${esc(percent(form.rate))}</strong></div>
      <div><span class="muted">Period</span> ${esc(from)} to ${esc(to)}</div>
    </div>
  </header>
  <table class="filing-table">
    <tbody>
      ${rows}
    </tbody>
  </table>
  ${footerText ? `<p class="muted small">${esc(footerText)}</p>` : ''}
  <p class="muted small">POS amounts are net of refunds. Voided invoices are excluded. Confirm amounts and format with the tax authority before filing.</p>
  <div class="signoff">
    <div>Prepared by: ______________________________</div>
    <div>Date filed: ______________________________</div>
    <div>Filing reference: ______________________________</div>
  </div>
</article>`;
    }
    return `<article class="filing">
  <header class="filing-head">
    <div>
      <div class="eyebrow">SALES TAX FILING FORM</div>
      <h2>${esc(jurisdictionName)}</h2>
      <div class="muted">${esc(level)} jurisdiction</div>
    </div>
    <div class="right">
      <div><span class="muted">Rate</span> <strong>${esc(percent(form.rate))}</strong></div>
      <div><span class="muted">Period</span> ${esc(from)} to ${esc(to)}</div>
    </div>
  </header>
  <table class="filing-table">
    <tbody>
      <tr><th>Invoice taxable sales</th><td class="num">${esc(oneLine(form.invoice_taxable_base))}</td></tr>
      <tr><th>Invoice tax collected (${esc(oneLine(form.invoice_count ?? 0))} invoice(s))</th><td class="num">${esc(oneLine(form.invoice_tax_collected))}</td></tr>
      <tr><th>POS taxable sales, net of refunds (${esc(oneLine(form.pos_sale_count ?? 0))} sale(s))</th><td class="num">${esc(oneLine(form.pos_taxable_base))}</td></tr>
      <tr><th>POS tax collected, net of refunds</th><td class="num">${esc(oneLine(form.pos_tax_collected))}</td></tr>
      <tr class="strong"><th>Total taxable sales for this jurisdiction</th><td class="num">${esc(oneLine(form.taxable_base))}</td></tr>
      <tr class="strong total"><th>Total tax due</th><td class="num">${esc(oneLine(form.tax_collected))}</td></tr>
    </tbody>
  </table>
  <p class="muted small">POS amounts are net of refunds. Voided invoices are excluded. Confirm amounts and format with the tax authority before filing.</p>
  <div class="signoff">
    <div>Prepared by: ______________________________</div>
    <div>Date filed: ______________________________</div>
    <div>Filing reference: ______________________________</div>
  </div>
</article>`;
  }).join('\n');

  const emptyState = `<section class="filing empty">
    <h2>No tax collected for this period</h2>
    <p>No invoice or POS tax snapshots were found for ${esc(from)} to ${esc(to)}.</p>
  </section>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tax filing forms ${esc(from)} to ${esc(to)} - ${esc(brand)}</title>
<style>
  :root { color-scheme: light; --filing-primary: ${esc(primary)}; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; background: #f3f4f6; color: #111827; font-family: Arial, Helvetica, sans-serif; font-size: 13px; line-height: 1.45; }
  .toolbar { max-width: 820px; margin: 0 auto 14px; text-align: right; }
  .toolbar button { padding: 9px 16px; border: 0; border-radius: 6px; background: var(--filing-primary); color: #ffffff; font: inherit; font-weight: 700; cursor: pointer; }
  .packet { max-width: 820px; margin: 0 auto; }
  .packet-head { padding: 24px; margin-bottom: 18px; background: #ffffff; border-top: 4px solid var(--filing-primary); box-shadow: 0 4px 18px rgba(0, 0, 0, 0.08); }
  .packet-head h1 { margin: 0 0 4px; font-size: 22px; }
  .packet-head .preline { white-space: pre-line; }
  .meta-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; margin-top: 16px; }
  .meta-grid h2 { margin: 0 0 4px; color: #6b7280; font-size: 10px; letter-spacing: 0.06em; text-transform: uppercase; }
  .muted { color: #4b5563; }
  .small { font-size: 11px; }
  .strong { font-weight: 700; }
  .eyebrow { color: #6b7280; font-size: 10px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; }
  .filing { padding: 28px 32px; margin-bottom: 18px; background: #ffffff; border-top: 3px solid var(--filing-primary); box-shadow: 0 4px 18px rgba(0, 0, 0, 0.08); break-inside: avoid; }
  .filing-head { display: flex; justify-content: space-between; gap: 24px; align-items: flex-start; padding-bottom: 14px; border-bottom: 1px solid #d1d5db; }
  .filing-head h2 { margin: 2px 0; font-size: 20px; }
  .filing-head .right { text-align: right; white-space: nowrap; }
  .filing-table { width: 100%; margin-top: 16px; border-collapse: collapse; }
  .filing-table th { padding: 7px 0; border-bottom: 1px solid #e5e7eb; background: transparent; color: #374151; font-size: 12px; letter-spacing: 0; text-align: left; text-transform: none; }
  .filing-table td { padding: 7px 0; border-bottom: 1px solid #e5e7eb; }
  .filing-table tr:last-child th, .filing-table tr:last-child td { border-bottom: 0; }
  .num { text-align: right; white-space: nowrap; }
  .filing-table .total th, .filing-table .total td { padding-top: 12px; border-top: 2px solid var(--filing-primary); font-size: 16px; }
  .signoff { display: grid; gap: 10px; margin-top: 24px; padding-top: 14px; border-top: 1px solid #d1d5db; color: #374151; }
  .packet-footer { padding: 18px 24px; background: #ffffff; color: #6b7280; font-size: 11px; line-height: 1.5; box-shadow: 0 4px 18px rgba(0, 0, 0, 0.08); }
  @media print {
    @page { size: auto; margin: 14mm; }
    body { padding: 0; background: #ffffff; font-size: 10pt; }
    .no-print { display: none !important; }
    .packet { max-width: none; }
    .packet-head, .filing, .packet-footer { padding: 0; margin: 0; border-top: 0; box-shadow: none; }
    .packet-head { margin-bottom: 16px; padding-bottom: 12px; border-bottom: 2px solid var(--filing-primary); }
    .filing { padding-top: 10px; break-after: page; }
    .filing:last-of-type { break-after: auto; }
    .packet-footer { padding-top: 12px; border-top: 1px solid #d1d5db; }
    .packet, .packet * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  }
</style>
</head>
<body>
<div class="toolbar no-print"><button id="print-tax-filing" type="button">Print tax filing forms</button></div>
<main class="packet">
  <header class="packet-head">
    <div class="eyebrow">Tax filing packet</div>
    <h1>${esc(brand)}</h1>
    ${legalName && legalName !== brand ? `<div class="muted">${esc(legalName)}</div>` : ''}
    ${invoiceHeader ? `<div class="muted preline">${escLines(invoiceHeader)}</div>` : ''}
    <div class="meta-grid">
      <div>
        <h2>Filing period</h2>
        <div class="strong">${esc(from)} to ${esc(to)}</div>
        <div class="muted">${esc(forms.length)} jurisdiction form(s)</div>
      </div>
      <div>
        <h2>Prepared from</h2>
        ${locationName ? `<div class="strong">${esc(locationName)}</div>` : ''}
        ${addressParts.map(part => `<div class="muted">${esc(part)}</div>`).join('')}
        ${contactLine ? `<div class="muted">${esc(contactLine)}</div>` : ''}
      </div>
    </div>
    <div class="muted small">Generated ${esc(generatedAt)}. Total tax due: ${esc(oneLine(packet.total_tax_collected))}.</div>
  </header>
  ${forms.length > 0 ? formHtml : emptyState}
  <footer class="packet-footer">
    ${footer.map(part => escLines(part)).join('<br>')}
    ${footer.length ? '<br>' : ''}${esc(oneLine(packet.note))}
  </footer>
</main>
<script>${PRINT_SCRIPT}</script>
</body>
</html>
`;
}
