type Row = Record<string, unknown>;
type Rgb = [number, number, number];

export type PdfSummaryRow = { label: string; value: string; strong?: boolean };
export type PdfColumn = { label: string; width: number; align?: 'left' | 'right' };
export type PdfTable = { columns: PdfColumn[]; rows: string[][] };
export type PdfSection =
  | { kind: 'heading'; text: string }
  | { kind: 'summary'; rows: PdfSummaryRow[] }
  | { kind: 'table'; table: PdfTable }
  | { kind: 'note'; text: string };
export type ReportDocument = { title: string; subtitle: string; sections: PdfSection[] };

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
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const FOOTER_SPACE = 34;
const BOTTOM = MARGIN + FOOTER_SPACE;
const DARK: Rgb = [0.1, 0.1, 0.1];
const MUTED: Rgb = [0.4, 0.4, 0.4];
const LIGHT: Rgb = [0.82, 0.82, 0.82];
const FONT = 'F1';
const BOLD = 'F2';

function textValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7e\xa0-\xff\n]/g, '?');
}

function oneLine(value: unknown): string {
  return textValue(value).replace(/\s*\n\s*/g, ' ').trim();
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

function fitText(value: string, maxWidth: number, size: number, bold = false): string {
  const line = oneLine(value);
  if (measure(line, size, bold) <= maxWidth) return line;
  const suffix = '..';
  let fit = '';
  for (const char of line) {
    if (measure(fit + char + suffix, size, bold) > maxWidth) break;
    fit += char;
  }
  return fit ? `${fit}${suffix}` : '';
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

// Builds a white-label multi-page report PDF from branding, location, and prepared sections.
export function reportPdf(document: ReportDocument, branding: Row, location: Row): Buffer {
  const brand = oneLine(branding.brand_name) || oneLine(location.name) || 'Report';
  const legalName = oneLine(branding.legal_name);
  const reportHeader = oneLine(branding.invoice_header);
  const reportFooter = oneLine(branding.invoice_footer);
  const primary = parseColor(branding.primary);
  const generated = new Date();
  const generatedDate = generated.toISOString().slice(0, 10);

  const pages: string[][] = [];
  let ops: string[] = [];
  let y = PAGE_HEIGHT - MARGIN;

  const startPage = () => {
    ops = [];
    pages.push(ops);
    y = PAGE_HEIGHT - MARGIN;
  };
  const drawText = (x: number, atY: number, value: string, font = FONT, size = 8.5, color: Rgb = DARK) => {
    if (value) ops.push(textOp(x, atY, value, font, size, color));
  };
  const drawRight = (xRight: number, atY: number, value: string, font = FONT, size = 8.5, color: Rgb = DARK) => {
    if (value) ops.push(rightTextOp(xRight, atY, value, font, size, color));
  };
  const rule = (color: Rgb = LIGHT, width = 0.75) => {
    ops.push(lineOp(MARGIN, y, PAGE_WIDTH - MARGIN, y, color, width));
  };
  const continuationHeader = () => {
    drawText(MARGIN, y - 4, `${document.title} (continued)`, BOLD, 10, DARK);
    drawRight(PAGE_WIDTH - MARGIN, y - 4, brand, FONT, 8, MUTED);
    y -= 22;
  };
  const newContentPage = () => {
    startPage();
    continuationHeader();
  };
  const ensure = (needed: number) => {
    if (y - needed < BOTTOM) newContentPage();
  };

  startPage();

  // Document header: branding on the left, report identity on the right.
  let leftY = y - 14;
  drawText(MARGIN, leftY, brand, BOLD, 18, DARK);
  if (legalName && legalName !== brand) {
    leftY -= 13;
    drawText(MARGIN, leftY, legalName, FONT, 9, MUTED);
  }
  if (reportHeader) {
    leftY -= 12;
    for (const part of wrapText(reportHeader, 300, 8.5)) {
      drawText(MARGIN, leftY, part, FONT, 8.5, MUTED);
      leftY -= 11;
    }
  }
  drawRight(PAGE_WIDTH - MARGIN, y - 16, document.title.toUpperCase(), BOLD, 18, DARK);
  drawRight(PAGE_WIDTH - MARGIN, y - 32, document.subtitle, FONT, 9, MUTED);
  drawRight(PAGE_WIDTH - MARGIN, y - 45, `Generated ${generatedDate}`, FONT, 8.5, MUTED);
  y = Math.min(leftY, y - 55) - 8;
  rule(primary, 1.5);
  y -= 16;

  // Issuer block from branding and location settings.
  const locationName = oneLine(location.name);
  let blockY = y;
  if (locationName) {
    drawText(MARGIN, blockY, locationName, BOLD, 10, DARK);
    blockY -= 12;
  }
  const cityLine = [oneLine(location.city), oneLine(location.region), oneLine(location.postal_code)].filter(Boolean).join(', ');
  const addressParts = [oneLine(location.address_line1), oneLine(location.address_line2), cityLine, oneLine(location.country)].filter(Boolean);
  for (const part of addressParts.flatMap(value => wrapText(value, 360, 9))) {
    drawText(MARGIN, blockY, part, FONT, 9, MUTED);
    blockY -= 11;
  }
  const contactLine = [oneLine(location.phone), oneLine(location.email)].filter(Boolean).join('  |  ');
  if (contactLine) { drawText(MARGIN, blockY, contactLine, FONT, 9, MUTED); blockY -= 11; }
  const taxId = oneLine(branding.tax_id);
  if (taxId) { drawText(MARGIN, blockY, `Tax ID: ${taxId}`, FONT, 9, MUTED); blockY -= 11; }
  y = blockY - 6;

  for (const section of document.sections) {
    if (section.kind === 'heading') {
      ensure(34);
      drawText(MARGIN, y, section.text, BOLD, 11, DARK);
      y -= 6;
      rule(LIGHT, 0.5);
      y -= 13;
    } else if (section.kind === 'summary') {
      for (const row of section.rows) {
        ensure(16);
        drawText(MARGIN, y, row.label, row.strong ? BOLD : FONT, 9.5, row.strong ? DARK : MUTED);
        drawRight(PAGE_WIDTH - MARGIN, y, row.value, row.strong ? BOLD : FONT, 9.5, DARK);
        y -= 14;
      }
      y -= 6;
    } else if (section.kind === 'table') {
      const drawTableHeader = () => {
        let x = MARGIN;
        for (const column of section.table.columns) {
          const label = fitText(column.label, column.width, 8, true);
          if (column.align === 'right') drawRight(x + column.width, y, label, BOLD, 8, MUTED);
          else drawText(x, y, label, BOLD, 8, MUTED);
          x += column.width;
        }
        y -= 5;
        rule(LIGHT);
        y -= 12;
      };
      ensure(30);
      drawTableHeader();
      for (const row of section.table.rows) {
        const first = section.table.columns[0];
        const firstWidth = (first?.width ?? CONTENT_WIDTH) - 6;
        const wrapped = first ? wrapText(row[0] ?? '', firstWidth, 8.5) : [''];
        const rowHeight = wrapped.length * 11 + 4;
        if (y - rowHeight < BOTTOM) {
          newContentPage();
          drawTableHeader();
        }
        const top = y;
        let x = MARGIN;
        const firstLines = wrapped.slice(0, 3);
        firstLines.forEach((part, index) => drawText(x, top - index * 11, part, FONT, 8.5, DARK));
        x += first?.width ?? CONTENT_WIDTH;
        for (let columnIndex = 1; columnIndex < section.table.columns.length; columnIndex++) {
          const column = section.table.columns[columnIndex];
          if (!column) continue;
          const value = fitText(row[columnIndex] ?? '', column.width - 6, 8.5);
          if (column.align === 'right') drawRight(x + column.width, top, value, FONT, 8.5, DARK);
          else drawText(x, top, value, FONT, 8.5, DARK);
          x += column.width;
        }
        y = top - rowHeight;
      }
      y -= 4;
      rule(LIGHT);
      y -= 10;
    } else {
      for (const part of wrapText(oneLine(section.text), CONTENT_WIDTH, 8.5)) {
        ensure(12);
        drawText(MARGIN, y, part, FONT, 8.5, MUTED);
        y -= 11;
      }
      y -= 4;
    }
  }

  // Footer on every page: branded footer text and page number.
  const footerLines = reportFooter ? wrapText(reportFooter, 430, 8).slice(0, 2) : [];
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
  objects.set(5, Buffer.from(`<< /Title (${escapePdf(`${document.title} - ${brand}`)}) /Author (${escapePdf(brand)}) /CreationDate (${pdfDate}) >>`, 'latin1'));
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
