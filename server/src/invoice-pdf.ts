import type { InvoiceView } from './invoices.js';

type Row = Record<string, unknown>;
type Rgb = [number, number, number];

// Standard Helvetica AFM advance widths for ASCII 32..126, in 1/1000 em units.
const HELVETICA_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556,
  278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611,
  278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500,
  334, 260, 334, 584,
];

const PAGE_WIDTH = 612;
const PAGE_HEIGHT = 792;
const MARGIN = 40;
const FOOTER_SPACE = 34;
const BOTTOM = MARGIN + FOOTER_SPACE;
const DARK: Rgb = [0.1, 0.1, 0.1];
const MUTED: Rgb = [0.4, 0.4, 0.4];
const LIGHT: Rgb = [0.82, 0.82, 0.82];
const RED: Rgb = [0.75, 0.15, 0.15];
const FONT = 'F1';
const BOLD = 'F2';

const COL_DESC = MARGIN;
const COL_DESC_W = 250;
const COL_QTY_R = 345;
const COL_PRICE_R = 425;
const COL_TAX_R = 475;
const COL_AMOUNT_R = PAGE_WIDTH - MARGIN;

function textValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  const raw = String(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7e\xa0-\xff\n]/g, '?');
  return raw;
}

function oneLine(value: unknown): string {
  return textValue(value).replace(/\s*\n\s*/g, ' ').trim();
}

function dateOnly(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const text = oneLine(value);
  if (!text) return '';
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? text.slice(0, 10) : parsed.toISOString().slice(0, 10);
}

function rgb(color: Rgb): string {
  return color.map(channel => channel.toFixed(3)).join(' ');
}

function parseColor(value: unknown): Rgb {
  const hex = oneLine(value);
  const match = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!match || !match[1]) return DARK;
  return [parseInt(match[1].slice(0, 2), 16) / 255, parseInt(match[1].slice(2, 4), 16) / 255, parseInt(match[1].slice(4, 6), 16) / 255];
}

function escapePdf(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function charWidth(code: number): number {
  return code >= 32 && code <= 126 ? HELVETICA_WIDTHS[code - 32] ?? 556 : 556;
}

function measure(value: string, size: number, bold: boolean): number {
  let units = 0;
  for (const char of value) units += charWidth(char.charCodeAt(0));
  return (units / 1000) * size * (bold ? 1.06 : 1);
}

function wrapText(value: string, maxWidth: number, size: number, bold = false): string[] {
  const result: string[] = [];
  for (const paragraph of textValue(value).split('\n')) {
    const trimmed = paragraph.trimEnd();
    if (!trimmed.trim()) { result.push(''); continue; }
    let current = '';
    for (const word of trimmed.split(/ +/)) {
      const candidate = current ? `${current} ${word}` : word;
      if (measure(candidate, size, bold) <= maxWidth) { current = candidate; continue; }
      if (current) { result.push(current); current = ''; }
      if (measure(word, size, bold) <= maxWidth) { current = word; continue; }
      // A single word wider than the column is split by characters.
      let chunk = '';
      for (const char of word) {
        if (chunk && measure(chunk + char, size, bold) > maxWidth) { result.push(chunk); chunk = char; }
        else chunk += char;
      }
      current = chunk;
    }
    if (current || !result.length) result.push(current);
  }
  return result.length ? result : [''];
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

function textOp(x: number, y: number, value: string, font: string, size: number, color: Rgb): string {
  return `BT /${font} ${size} Tf ${rgb(color)} rg 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${escapePdf(value)}) Tj ET`;
}

function rightTextOp(xRight: number, y: number, value: string, font: string, size: number, color: Rgb): string {
  return textOp(xRight - measure(value, size, font === BOLD), y, value, font, size, color);
}

function lineOp(x1: number, y1: number, x2: number, y2: number, color: Rgb, width = 0.75): string {
  return `${width.toFixed(2)} w ${rgb(color)} RG ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`;
}

export function invoicePdf(invoice: InvoiceView, branding: Row, location: Row): Buffer {
  const brand = oneLine(branding.brand_name) || oneLine(invoice.location_name) || 'Invoice';
  const number = oneLine(invoice.number);
  const invoiceHeader = oneLine(branding.invoice_header);
  const invoiceFooter = oneLine(branding.invoice_footer);
  const primary = parseColor(branding.primary);
  const lines = (invoice.lines ?? []).map(row => ({
    description: oneLine(row.description), quantity: oneLine(row.quantity), unit_price: oneLine(row.unit_price),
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

  const pages: string[][] = [];
  let ops: string[] = [];
  let y = PAGE_HEIGHT - MARGIN;

  const startPage = () => {
    ops = [];
    pages.push(ops);
    y = PAGE_HEIGHT - MARGIN;
  };
  const drawText = (x: number, atY: number, value: string, font = FONT, size = 9, color: Rgb = DARK) => {
    if (value) ops.push(textOp(x, atY, value, font, size, color));
  };
  const drawRight = (xRight: number, atY: number, value: string, font = FONT, size = 9, color: Rgb = DARK) => {
    if (value) ops.push(rightTextOp(xRight, atY, value, font, size, color));
  };
  const rule = (color: Rgb = LIGHT, width = 0.75) => {
    ops.push(lineOp(MARGIN, y, PAGE_WIDTH - MARGIN, y, color, width));
  };
  const continuationHeader = () => {
    drawText(MARGIN, y - 4, `Invoice No. ${number} (continued)`, BOLD, 10, DARK);
    drawRight(PAGE_WIDTH - MARGIN, y - 4, brand, FONT, 8, MUTED);
    y -= 22;
  };
  const newContentPage = () => {
    startPage();
    continuationHeader();
  };
  const drawTableHeader = () => {
    drawText(COL_DESC, y, 'Description', BOLD, 8, MUTED);
    drawRight(COL_QTY_R, y, 'Qty', BOLD, 8, MUTED);
    drawRight(COL_PRICE_R, y, 'Unit price', BOLD, 8, MUTED);
    drawRight(COL_TAX_R, y, 'Tax', BOLD, 8, MUTED);
    drawRight(COL_AMOUNT_R, y, 'Amount', BOLD, 8, MUTED);
    y -= 5;
    rule(LIGHT);
    y -= 12;
  };
  const newTablePage = () => {
    newContentPage();
    drawTableHeader();
  };

  startPage();

  // Document header: branding name on the left, invoice identity on the right.
  let leftY = y - 14;
  drawText(MARGIN, leftY, brand, BOLD, 18, DARK);
  if (invoiceHeader) {
    leftY -= 14;
    for (const part of wrapText(invoiceHeader, 300, 8.5)) {
      drawText(MARGIN, leftY, part, FONT, 8.5, MUTED);
      leftY -= 11;
    }
  }
  drawRight(PAGE_WIDTH - MARGIN, y - 16, 'INVOICE', BOLD, 20, DARK);
  drawRight(PAGE_WIDTH - MARGIN, y - 32, `No. ${number}`, BOLD, 10, DARK);
  drawRight(PAGE_WIDTH - MARGIN, y - 45, `Date ${dateOnly(invoice.created_at)}`, FONT, 9, MUTED);
  let rightY = y - 45;
  if (voided) {
    rightY = y - 60;
    drawRight(PAGE_WIDTH - MARGIN, rightY, 'VOID', BOLD, 12, RED);
  }
  y = Math.min(leftY, rightY) - 8;
  rule(primary, 1.5);
  y -= 16;

  // Bill-to and issuer address blocks.
  let billY = y;
  drawText(MARGIN, billY, 'BILL TO', BOLD, 8, MUTED);
  billY -= 12;
  for (const part of wrapText(oneLine(invoice.customer_name) || 'Walk-in customer', 240, 10, true)) {
    drawText(MARGIN, billY, part, BOLD, 10, DARK);
    billY -= 12;
  }
  if (invoice.customer_tax_exempt === true) {
    drawText(MARGIN, billY, 'Tax exempt', FONT, 8.5, MUTED);
    billY -= 11;
  }

  const fromX = 330;
  let fromY = y;
  drawText(fromX, fromY, 'FROM', BOLD, 8, MUTED);
  fromY -= 12;
  const locationName = oneLine(location.name) || oneLine(invoice.location_name);
  if (locationName) {
    for (const part of wrapText(locationName, 220, 10, true)) {
      drawText(fromX, fromY, part, BOLD, 10, DARK);
      fromY -= 12;
    }
  }
  const cityLine = [oneLine(location.city), oneLine(location.region), oneLine(location.postal_code)].filter(Boolean).join(', ');
  const addressParts = [oneLine(location.address_line1), oneLine(location.address_line2), cityLine, oneLine(location.country)].filter(Boolean);
  for (const part of addressParts.flatMap(value => wrapText(value, 220, 9))) {
    drawText(fromX, fromY, part, FONT, 9, MUTED);
    fromY -= 11;
  }
  const contactLine = [oneLine(location.phone), oneLine(location.email)].filter(Boolean).join('  |  ');
  if (contactLine) {
    drawText(fromX, fromY, contactLine, FONT, 9, MUTED);
    fromY -= 11;
  }
  const taxId = oneLine(branding.tax_id);
  if (taxId) {
    drawText(fromX, fromY, `Tax ID: ${taxId}`, FONT, 9, MUTED);
    fromY -= 11;
  }
  y = Math.min(billY, fromY) - 8;
  if (y < BOTTOM + 90) newTablePage();
  else drawTableHeader();

  // Line items.
  for (const line of lines) {
    const descriptionLines = wrapText(line.description, COL_DESC_W, 9);
    const rowHeight = descriptionLines.length * 11 + 5;
    if (y - rowHeight < BOTTOM) newTablePage();
    const base = y;
    descriptionLines.forEach((part, index) => drawText(COL_DESC, base - index * 11, part, FONT, 9, DARK));
    drawRight(COL_QTY_R, base, line.quantity, FONT, 9, DARK);
    drawRight(COL_PRICE_R, base, line.unit_price, FONT, 9, DARK);
    drawRight(COL_TAX_R, base, line.tax_amount, FONT, 9, DARK);
    drawRight(COL_AMOUNT_R, base, line.line_subtotal, FONT, 9, DARK);
    y = base - rowHeight;
  }
  y += 3;
  rule(LIGHT);
  y -= 12;

  // Totals.
  const totalRow = (label: string, value: string, strong = false) => {
    if (y - 12 < BOTTOM) newContentPage();
    drawRight(490, y, label, strong ? BOLD : FONT, 9, strong ? DARK : MUTED);
    drawRight(COL_AMOUNT_R, y, value, strong ? BOLD : FONT, 9, DARK);
    y -= 13;
  };
  totalRow('Subtotal', oneLine(invoice.subtotal));
  totalRow('Tax', oneLine(invoice.tax_total));
  totalRow('Total', oneLine(invoice.total), true);
  if (payments.length > 0) totalRow('Payments', sumMoney(payments.map(payment => payment.amount)));
  if (deposits.length > 0) totalRow('Deposits', sumMoney(deposits.map(deposit => deposit.amount)));
  totalRow('Balance due', oneLine(invoice.balance_due), true);
  y -= 6;

  if (voided) {
    if (y - 16 < BOTTOM) newContentPage();
    const reason = oneLine(voided.reason);
    drawText(MARGIN, y, `VOID${reason ? `: ${reason}` : ''}`, BOLD, 9, RED);
    y -= 16;
  }

  // Tax breakdown.
  if (taxLines.length > 0) {
    if (y - 30 < BOTTOM) newContentPage();
    drawText(MARGIN, y, 'Tax breakdown', BOLD, 10, DARK);
    y -= 13;
    drawText(MARGIN, y, 'Jurisdiction', BOLD, 8, MUTED);
    drawRight(360, y, 'Rate', BOLD, 8, MUTED);
    drawRight(470, y, 'Taxable', BOLD, 8, MUTED);
    drawRight(COL_AMOUNT_R, y, 'Tax', BOLD, 8, MUTED);
    y -= 5; rule(LIGHT); y -= 11;
    for (const taxLine of taxLines) {
      if (y - 12 < BOTTOM) newContentPage();
      const label = `${taxLine.name}${taxLine.level ? ` (${taxLine.level})` : ''}`;
      const rowTop = y;
      for (const part of wrapText(label, 240, 9).slice(0, 2)) {
        drawText(MARGIN, y, part, FONT, 9, DARK);
        y -= 11;
      }
      // Right-hand columns align with the first line of the row.
      drawRight(360, rowTop, percent(taxLine.rate), FONT, 9, DARK);
      drawRight(470, rowTop, taxLine.taxable_amount, FONT, 9, DARK);
      drawRight(COL_AMOUNT_R, rowTop, taxLine.tax_amount, FONT, 9, DARK);
      y -= 3;
    }
    y -= 6;
  }

  // Payments.
  if (payments.length > 0) {
    if (y - 30 < BOTTOM) newContentPage();
    drawText(MARGIN, y, 'Payments', BOLD, 10, DARK);
    y -= 13;
    drawText(MARGIN, y, 'Date', BOLD, 8, MUTED);
    drawText(140, y, 'Method', BOLD, 8, MUTED);
    drawText(260, y, 'Reference', BOLD, 8, MUTED);
    drawRight(COL_AMOUNT_R, y, 'Amount', BOLD, 8, MUTED);
    y -= 5; rule(LIGHT); y -= 11;
    for (const payment of payments) {
      if (y - 12 < BOTTOM) newContentPage();
      drawText(MARGIN, y, payment.created_at, FONT, 9, DARK);
      drawText(140, y, payment.method, FONT, 9, DARK);
      drawText(260, y, wrapText(payment.reference, 220, 9)[0] ?? '', FONT, 9, DARK);
      drawRight(COL_AMOUNT_R, y, payment.amount, FONT, 9, DARK);
      y -= 13;
    }
  }

  // Deposits applied to the invoice.
  if (deposits.length > 0) {
    if (y - 30 < BOTTOM) newContentPage();
    drawText(MARGIN, y, 'Deposits', BOLD, 10, DARK);
    y -= 13;
    drawText(MARGIN, y, 'Date', BOLD, 8, MUTED);
    drawText(140, y, 'Method', BOLD, 8, MUTED);
    drawText(260, y, 'Reference', BOLD, 8, MUTED);
    drawRight(COL_AMOUNT_R, y, 'Amount', BOLD, 8, MUTED);
    y -= 5; rule(LIGHT); y -= 11;
    for (const deposit of deposits) {
      if (y - 12 < BOTTOM) newContentPage();
      drawText(MARGIN, y, deposit.created_at, FONT, 9, DARK);
      drawText(140, y, deposit.method, FONT, 9, DARK);
      drawText(260, y, wrapText(deposit.reference, 220, 9)[0] ?? '', FONT, 9, DARK);
      drawRight(COL_AMOUNT_R, y, deposit.amount, FONT, 9, DARK);
      y -= 13;
    }
  }

  // Footer on every page: branded footer text and page number.
  const footerLines = invoiceFooter ? wrapText(invoiceFooter, 430, 8).slice(0, 2) : [];
  const totalPages = pages.length;
  pages.forEach((pageOps, index) => {
    const footerTop = MARGIN + 22;
    pageOps.push(lineOp(MARGIN, footerTop, PAGE_WIDTH - MARGIN, footerTop, LIGHT, 0.5));
    footerLines.forEach((part, lineIndex) => {
      pageOps.push(textOp(MARGIN, footerTop - 12 - lineIndex * 10, part, FONT, 8, MUTED));
    });
    pageOps.push(rightTextOp(PAGE_WIDTH - MARGIN, footerTop - 12, `Page ${index + 1} of ${totalPages}`, FONT, 8, MUTED));
  });

  // Assemble the PDF objects and cross-reference table.
  const generated = new Date();
  const pdfDate = `D:${generated.toISOString().replace(/[-:]/g, '').slice(0, 14)}Z`;
  const objects = new Map<number, Buffer>();
  const pageIds: number[] = [];
  const contentIds: number[] = [];
  let nextId = 6;
  for (let index = 0; index < pages.length; index++) {
    pageIds.push(nextId++);
    contentIds.push(nextId++);
  }
  objects.set(1, Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'));
  objects.set(2, Buffer.from(`<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`, 'latin1'));
  objects.set(3, Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>', 'latin1'));
  objects.set(4, Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>', 'latin1'));
  objects.set(5, Buffer.from(`<< /Title (${escapePdf(`Invoice ${number} - ${brand}`)}) /Author (${escapePdf(brand)}) /CreationDate (${pdfDate}) >>`, 'latin1'));
  pages.forEach((pageOps, index) => {
    const content = Buffer.from(pageOps.join('\n'), 'latin1');
    const pageId = pageIds[index];
    const contentId = contentIds[index];
    if (pageId === undefined || contentId === undefined) return;
    objects.set(pageId, Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`, 'latin1'));
    const header = Buffer.from(`<< /Length ${content.length} >>\nstream\n`, 'latin1');
    const footer = Buffer.from('\nendstream', 'latin1');
    objects.set(contentId, Buffer.concat([header, content, footer]));
  });

  const chunks: Buffer[] = [];
  let offset = 0;
  const push = (data: string | Buffer) => {
    const chunk = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
    chunks.push(chunk);
    offset += chunk.length;
  };
  push('%PDF-1.4\n');
  push(Buffer.from([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));
  const maxId = nextId - 1;
  const offsets: number[] = [0];
  for (let id = 1; id <= maxId; id++) {
    const body = objects.get(id);
    if (!body) throw new Error('PDF object is missing');
    offsets[id] = offset;
    push(`${id} 0 obj\n`);
    push(body);
    push('\nendobj\n');
  }
  const xrefOffset = offset;
  push(`xref\n0 ${maxId + 1}\n`);
  push('0000000000 65535 f \n');
  for (let id = 1; id <= maxId; id++) {
    push(`${String(offsets[id] ?? 0).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${maxId + 1} /Root 1 0 R /Info 5 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  return Buffer.concat(chunks);
}
