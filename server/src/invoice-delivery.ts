import { randomBytes } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { sql, type Kysely, type Transaction } from 'kysely';
import { z } from 'zod';
import { auditAuth, requirePermission, type Principal } from './auth.js';
import { PlatformError, getBranding } from './platform.js';
import { invoicePdf } from './invoice-pdf.js';
import { invoicePrintCsp, invoicePrintHtml } from './invoice-print.js';
import { invoiceView, type InvoiceView } from './invoices.js';

type DB = Kysely<unknown> | Transaction<unknown>;
type Row = Record<string, unknown>;

const MAX_EMAIL_ATTEMPTS = 5;
const SMTP_TIMEOUT_MS = 20_000;

const emailAddress = z.email().max(254).refine(value => !/[\r\n]/.test(value), 'Invalid email address');

export const sendInvoiceEmailInput = z.object({
  to: emailAddress.optional(),
  note: z.string().trim().max(2000).optional(),
}).strict();
export type SendInvoiceEmailInput = z.infer<typeof sendInvoiceEmailInput>;

const deliveryColumns = sql`id, organization_id, location_id, invoice_id, to_email, subject, note, status, attempts,
  last_error, next_attempt_at, sent_at, message_id, created_by, created_at, updated_at`;

function envTrim(name: string): string | null {
  const value = process.env[name];
  return value && value.trim() ? value.trim() : null;
}

export function emailConfigured(): boolean {
  return Boolean(envTrim('SMTP_HOST') && envTrim('SMTP_FROM'));
}

function isEmailAddress(value: string): boolean {
  return value.length <= 254 && !/[\r\n]/.test(value) && /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(value);
}

type SmtpConfig = {
  host: string; port: number; secure: boolean; tlsRequired: boolean;
  user: string | null; password: string | null; fromHeader: string; fromAddress: string;
};

function parseFrom(raw: string): { header: string; address: string } {
  const value = raw.trim();
  if (/[\r\n]/.test(value)) throw new PlatformError('SMTP_FROM must be one line', 500);
  const bracketed = /^(.*?)\s*<([^<>\s]+)>$/.exec(value);
  if (bracketed) {
    const name = (bracketed[1] ?? '').trim();
    const address = bracketed[2] ?? '';
    if (!isEmailAddress(address)) throw new PlatformError('SMTP_FROM has an invalid email address', 500);
    return { header: name ? `${encodeHeader(name)} <${address}>` : `<${address}>`, address };
  }
  if (!isEmailAddress(value)) throw new PlatformError('SMTP_FROM has an invalid email address', 500);
  return { header: value, address: value };
}

function smtpConfig(): SmtpConfig {
  const host = envTrim('SMTP_HOST');
  const fromRaw = envTrim('SMTP_FROM');
  if (!host || !fromRaw) throw new PlatformError('Email delivery is not configured', 409);
  const port = Number(envTrim('SMTP_PORT') ?? '587');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PlatformError('SMTP_PORT is invalid', 500);
  const secure = (envTrim('SMTP_SECURE') ?? 'false').toLowerCase() === 'true';
  const tlsRequired = secure || (envTrim('SMTP_TLS') ?? 'true').toLowerCase() !== 'false';
  const user = envTrim('SMTP_USER');
  const password = envTrim('SMTP_PASSWORD');
  if (user && !password) throw new PlatformError('SMTP_PASSWORD is required when SMTP_USER is set', 500);
  const from = parseFrom(fromRaw);
  return { host, port, secure, tlsRequired, user, password: user ? password : null, fromHeader: from.header, fromAddress: from.address };
}

function sanitizeError(error: unknown, config: SmtpConfig | null): string {
  let message = error instanceof Error ? error.message : String(error);
  if (config?.password && config.password.length >= 4) message = message.split(config.password).join('***');
  return message.trim().slice(0, 500) || 'Email delivery failed';
}

function encodeHeader(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ').trim();
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

function base64Lines(data: Buffer): string {
  const encoded = data.toString('base64');
  const lines: string[] = [];
  for (let index = 0; index < encoded.length; index += 76) lines.push(encoded.slice(index, index + 76));
  return lines.join('\r\n');
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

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
  return Number.isFinite(number) ? `${Number((number * 100).toFixed(4))}%` : oneLine(rate);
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

export function invoiceEmailContent(invoice: InvoiceView, branding: Row, note: string | null): { subject: string; text: string; html: string } {
  const brand = oneLine(branding.brand_name) || oneLine(invoice.location_name) || 'Invoice';
  const number = oneLine(invoice.number);
  const subject = oneLine(`Invoice ${number} from ${brand}`).slice(0, 200);
  const invoiceHeader = oneLine(branding.invoice_header);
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
  const footer = footerParts(branding);
  const balanceDue = oneLine(invoice.balance_due);
  const noteText = note ? note.trim() : '';

  const textLines: string[] = [brand];
  if (invoiceHeader) textLines.push(invoiceHeader);
  textLines.push('', `INVOICE No. ${number}`, `Date: ${dateOnly(invoice.created_at)}`,
    `Bill to: ${oneLine(invoice.customer_name) || 'Walk-in customer'}${invoice.customer_tax_exempt === true ? ' (tax exempt)' : ''}`, '');
  if (voided) textLines.push(`VOID${oneLine(voided.reason) ? `: ${oneLine(voided.reason)}` : ''}`, '');
  if (noteText) textLines.push(noteText, '');
  textLines.push('Items:');
  for (const line of lines) {
    textLines.push(`  ${line.description}  qty ${line.quantity} x ${line.unit_price}  tax ${line.tax_amount}  amount ${line.line_subtotal}`);
  }
  textLines.push('', `Subtotal: ${oneLine(invoice.subtotal)}`, `Tax: ${oneLine(invoice.tax_total)}`, `Total: ${oneLine(invoice.total)}`);
  if (payments.length > 0) textLines.push(`Payments: ${sumMoney(payments.map(payment => payment.amount))}`);
  if (deposits.length > 0) textLines.push(`Deposits: ${sumMoney(deposits.map(deposit => deposit.amount))}`);
  textLines.push(`Balance due: ${balanceDue}`);
  if (taxLines.length > 0) {
    textLines.push('', 'Tax breakdown:');
    for (const taxLine of taxLines) {
      textLines.push(`  ${taxLine.name}${taxLine.level ? ` (${taxLine.level})` : ''}  ${percent(taxLine.rate)} of ${taxLine.taxable_amount}: ${taxLine.tax_amount}`);
    }
  }
  if (payments.length > 0) {
    textLines.push('', 'Payments:');
    for (const payment of payments) {
      textLines.push(`  ${payment.created_at}  ${payment.method}${payment.reference ? `  ${payment.reference}` : ''}  ${payment.amount}`);
    }
  }
  if (deposits.length > 0) {
    textLines.push('', 'Deposits:');
    for (const deposit of deposits) {
      textLines.push(`  ${deposit.created_at}  ${deposit.method}${deposit.reference ? `  ${deposit.reference}` : ''}  ${deposit.amount}`);
    }
  }
  if (footer.length) textLines.push('', ...footer);
  const text = textLines.join('\n');

  const primary = /^#[0-9a-fA-F]{6}$/.test(oneLine(branding.primary)) ? oneLine(branding.primary) : '#1f2937';
  const esc = escapeHtml;
  const lineRows = lines.map(line =>
    `<tr><td style="padding:4px 6px;border-bottom:1px solid #e5e7eb">${esc(line.description)}</td>` +
    `<td style="padding:4px 6px;border-bottom:1px solid #e5e7eb;text-align:right">${esc(line.quantity)}</td>` +
    `<td style="padding:4px 6px;border-bottom:1px solid #e5e7eb;text-align:right">${esc(line.unit_price)}</td>` +
    `<td style="padding:4px 6px;border-bottom:1px solid #e5e7eb;text-align:right">${esc(line.tax_amount)}</td>` +
    `<td style="padding:4px 6px;border-bottom:1px solid #e5e7eb;text-align:right">${esc(line.line_subtotal)}</td></tr>`).join('');
  const taxRows = taxLines.map(taxLine =>
    `<tr><td style="padding:2px 6px">${esc(taxLine.name)}${taxLine.level ? ` (${esc(taxLine.level)})` : ''}</td>` +
    `<td style="padding:2px 6px;text-align:right">${esc(percent(taxLine.rate))}</td>` +
    `<td style="padding:2px 6px;text-align:right">${esc(taxLine.taxable_amount)}</td>` +
    `<td style="padding:2px 6px;text-align:right">${esc(taxLine.tax_amount)}</td></tr>`).join('');
  const paymentRows = payments.map(payment =>
    `<tr><td style="padding:2px 6px">${esc(payment.created_at)}</td><td style="padding:2px 6px">${esc(payment.method)}</td>` +
    `<td style="padding:2px 6px">${esc(payment.reference)}</td><td style="padding:2px 6px;text-align:right">${esc(payment.amount)}</td></tr>`).join('');
  const depositRows = deposits.map(deposit =>
    `<tr><td style="padding:2px 6px">${esc(deposit.created_at)}</td><td style="padding:2px 6px">${esc(deposit.method)}</td>` +
    `<td style="padding:2px 6px">${esc(deposit.reference)}</td><td style="padding:2px 6px;text-align:right">${esc(deposit.amount)}</td></tr>`).join('');
  const footerHtml = footer.length ? `<div style="margin-top:20px;color:#6b7280;font-size:12px;line-height:1.5">${footer.map(part => esc(part).replace(/\n/g, '<br>')).join('<br>')}</div>` : '';
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#ffffff;color:#111827;font-family:Arial,Helvetica,sans-serif">` +
    `<div style="max-width:640px;margin:0 auto;padding:24px;border-top:4px solid ${esc(primary)}">` +
    `<h1 style="margin:0 0 4px;font-size:20px">${esc(brand)}</h1>` +
    (invoiceHeader ? `<p style="margin:0 0 12px;color:#4b5563">${esc(invoiceHeader)}</p>` : '') +
    `<p style="margin:0 0 4px"><strong>Invoice No. ${esc(number)}</strong></p>` +
    `<p style="margin:0 0 12px;color:#4b5563">Date: ${esc(dateOnly(invoice.created_at))}</p>` +
    (voided ? `<p style="margin:0 0 12px;color:#b91c1c"><strong>VOID${oneLine(voided.reason) ? `: ${esc(oneLine(voided.reason))}` : ''}</strong></p>` : '') +
    `<p style="margin:0 0 4px"><strong>Bill to:</strong> ${esc(oneLine(invoice.customer_name) || 'Walk-in customer')}${invoice.customer_tax_exempt === true ? ' (tax exempt)' : ''}</p>` +
    (noteText ? `<p style="margin:12px 0">${esc(noteText).replace(/\n/g, '<br>')}</p>` : '') +
    `<table style="width:100%;border-collapse:collapse;margin-top:12px;font-size:13px"><thead><tr style="background:#f3f4f6">` +
    `<th style="padding:6px;text-align:left">Description</th><th style="padding:6px;text-align:right">Qty</th>` +
    `<th style="padding:6px;text-align:right">Unit price</th><th style="padding:6px;text-align:right">Tax</th>` +
    `<th style="padding:6px;text-align:right">Amount</th></tr></thead><tbody>${lineRows}</tbody></table>` +
    `<table style="width:220px;margin-left:auto;margin-top:12px;font-size:13px">` +
    `<tr><td style="padding:2px 6px;color:#4b5563">Subtotal</td><td style="padding:2px 6px;text-align:right">${esc(oneLine(invoice.subtotal))}</td></tr>` +
    `<tr><td style="padding:2px 6px;color:#4b5563">Tax</td><td style="padding:2px 6px;text-align:right">${esc(oneLine(invoice.tax_total))}</td></tr>` +
    `<tr><td style="padding:2px 6px"><strong>Total</strong></td><td style="padding:2px 6px;text-align:right"><strong>${esc(oneLine(invoice.total))}</strong></td></tr>` +
    (payments.length > 0 ? `<tr><td style="padding:2px 6px;color:#4b5563">Payments</td><td style="padding:2px 6px;text-align:right">${esc(sumMoney(payments.map(payment => payment.amount)))}</td></tr>` : '') +
    (deposits.length > 0 ? `<tr><td style="padding:2px 6px;color:#4b5563">Deposits</td><td style="padding:2px 6px;text-align:right">${esc(sumMoney(deposits.map(deposit => deposit.amount)))}</td></tr>` : '') +
    `<tr><td style="padding:2px 6px"><strong>Balance due</strong></td><td style="padding:2px 6px;text-align:right"><strong>${esc(balanceDue)}</strong></td></tr></table>` +
    (taxLines.length > 0 ? `<h2 style="font-size:14px;margin:18px 0 6px">Tax breakdown</h2><table style="width:100%;border-collapse:collapse;font-size:13px">` +
      `<thead><tr><th style="text-align:left;padding:2px 6px">Jurisdiction</th><th style="text-align:right;padding:2px 6px">Rate</th>` +
      `<th style="text-align:right;padding:2px 6px">Taxable</th><th style="text-align:right;padding:2px 6px">Tax</th></tr></thead><tbody>${taxRows}</tbody></table>` : '') +
    (payments.length > 0 ? `<h2 style="font-size:14px;margin:18px 0 6px">Payments</h2><table style="width:100%;border-collapse:collapse;font-size:13px">` +
      `<thead><tr><th style="text-align:left;padding:2px 6px">Date</th><th style="text-align:left;padding:2px 6px">Method</th>` +
      `<th style="text-align:left;padding:2px 6px">Reference</th><th style="text-align:right;padding:2px 6px">Amount</th></tr></thead><tbody>${paymentRows}</tbody></table>` : '') +
    (deposits.length > 0 ? `<h2 style="font-size:14px;margin:18px 0 6px">Deposits</h2><table style="width:100%;border-collapse:collapse;font-size:13px">` +
      `<thead><tr><th style="text-align:left;padding:2px 6px">Date</th><th style="text-align:left;padding:2px 6px">Method</th>` +
      `<th style="text-align:left;padding:2px 6px">Reference</th><th style="text-align:right;padding:2px 6px">Amount</th></tr></thead><tbody>${depositRows}</tbody></table>` : '') +
    footerHtml +
    `</div></body></html>`;
  return { subject, text, html };
}

type Attachment = { filename: string; contentType: string; content: Buffer };

function buildMimeMessage(config: SmtpConfig, to: string, subject: string, text: string, html: string, attachment?: Attachment): { raw: string; messageId: string } {
  const domain = config.fromAddress.split('@')[1] ?? 'localhost';
  const messageId = `${randomBytes(12).toString('hex')}@${domain}`;
  const mixed = `=_mixed_${randomBytes(12).toString('hex')}`;
  const alternative = `=_alt_${randomBytes(12).toString('hex')}`;
  const headers = [
    `From: ${config.fromHeader}`,
    `To: <${to}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${messageId}>`,
    'MIME-Version: 1.0',
    attachment ? `Content-Type: multipart/mixed; boundary="${mixed}"` : `Content-Type: multipart/alternative; boundary="${alternative}"`,
  ];
  const alternativeBody = [
    `--${alternative}`,
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(Buffer.from(text, 'utf8')),
    '',
    `--${alternative}`,
    'Content-Type: text/html; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(Buffer.from(html, 'utf8')),
    '',
    `--${alternative}--`,
  ];
  const body = attachment ? [
    `--${mixed}`,
    `Content-Type: multipart/alternative; boundary="${alternative}"`,
    '',
    ...alternativeBody,
    `--${mixed}`,
    `Content-Type: ${attachment.contentType}; name="${attachment.filename}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${attachment.filename}"`,
    '',
    base64Lines(attachment.content),
    '',
    `--${mixed}--`,
    '',
  ] : [...alternativeBody, ''];
  return { raw: `${headers.join('\r\n')}\r\n\r\n${body.join('\r\n')}`, messageId };
}

type SmtpReply = { code: number; lines: string[] };

type SmtpConnection = {
  socket: net.Socket | tls.TLSSocket;
  buffer: string;
  queued: string[];
  waiting: Array<{ resolve: (line: string) => void; reject: (error: Error) => void }>;
  failure: Error | null;
  detach: () => void;
};

function failConnection(connection: SmtpConnection, error: Error): void {
  if (!connection.failure) connection.failure = error;
  for (const waiter of connection.waiting.splice(0)) waiter.reject(error);
}

function attachConnection(socket: net.Socket | tls.TLSSocket): SmtpConnection {
  const connection: SmtpConnection = { socket, buffer: '', queued: [], waiting: [], failure: null, detach: () => undefined };
  const onData = (chunk: Buffer) => {
    connection.buffer += chunk.toString('utf8');
    let index = connection.buffer.indexOf('\n');
    while (index >= 0) {
      const line = connection.buffer.slice(0, index).replace(/\r$/, '');
      connection.buffer = connection.buffer.slice(index + 1);
      const waiter = connection.waiting.shift();
      if (waiter) waiter.resolve(line);
      else connection.queued.push(line);
      index = connection.buffer.indexOf('\n');
    }
  };
  const onError = (error: Error) => failConnection(connection, error);
  const onClose = () => failConnection(connection, new Error('SMTP connection closed'));
  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);
  connection.detach = () => {
    socket.off('data', onData);
    socket.off('error', onError);
    socket.off('close', onClose);
  };
  return connection;
}

function nextLine(connection: SmtpConnection): Promise<string> {
  const queued = connection.queued.shift();
  if (queued !== undefined) return Promise.resolve(queued);
  if (connection.failure) return Promise.reject(connection.failure);
  return new Promise((resolve, reject) => { connection.waiting.push({ resolve, reject }); });
}

async function readReply(connection: SmtpConnection): Promise<SmtpReply> {
  const lines: string[] = [];
  while (lines.length < 100) {
    const line = await nextLine(connection);
    lines.push(line);
    const match = /^(\d{3})([ -])(.*)$/.exec(line);
    if (match) {
      if (match[2] === ' ') return { code: Number(match[1]), lines };
      continue;
    }
    const single = /^(\d{3})$/.exec(line);
    if (single) return { code: Number(single[1]), lines };
    throw new Error('Email server sent an invalid response');
  }
  throw new Error('Email server response is too long');
}

async function smtpCommand(connection: SmtpConnection, label: string, line: string, expected: number[]): Promise<SmtpReply> {
  connection.socket.write(`${line}\r\n`);
  const reply = await readReply(connection);
  if (!expected.includes(reply.code)) {
    const last = (reply.lines[reply.lines.length - 1] ?? '').replace(/^\d{3}[ -]?/, '').slice(0, 200);
    throw new Error(`Email server rejected ${label} (${reply.code})${last ? `: ${last}` : ''}`);
  }
  return reply;
}

async function deliverSmtp(config: SmtpConfig, to: string, raw: string): Promise<void> {
  const host = config.host;
  const rawSocket = config.secure
    ? tls.connect({ host, port: config.port, servername: net.isIP(host) ? undefined : host })
    : net.connect({ host, port: config.port });
  let connection = attachConnection(rawSocket);
  const timeout = setTimeout(() => {
    failConnection(connection, new Error('Email server did not respond'));
    connection.socket.destroy();
  }, SMTP_TIMEOUT_MS);
  try {
    await new Promise<void>((resolve, reject) => {
      if (config.secure) {
        (rawSocket as tls.TLSSocket).once('secureConnect', () => resolve());
      } else {
        rawSocket.once('connect', () => resolve());
      }
      rawSocket.once('error', error => reject(error));
    });
    const greeting = await readReply(connection);
    if (greeting.code !== 220) throw new Error(`Email server refused the connection (${greeting.code})`);
    const heloName = os.hostname().replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';
    let ehlo = await smtpCommand(connection, 'EHLO', `EHLO ${heloName}`, [250]);
    if (!config.secure && config.tlsRequired) {
      if (!ehlo.lines.some(line => /STARTTLS/i.test(line))) throw new Error('Email server does not support STARTTLS');
      await smtpCommand(connection, 'STARTTLS', 'STARTTLS', [220]);
      const plainSocket = connection.socket;
      connection.detach();
      const tlsSocket = tls.connect({ socket: plainSocket as net.Socket, servername: net.isIP(host) ? undefined : host });
      connection = attachConnection(tlsSocket);
      await new Promise<void>((resolve, reject) => {
        tlsSocket.once('secureConnect', () => resolve());
        tlsSocket.once('error', error => reject(error));
      });
      ehlo = await smtpCommand(connection, 'EHLO', `EHLO ${heloName}`, [250]);
    }
    if (config.user) {
      if (!ehlo.lines.some(line => /AUTH\b/i.test(line) && /PLAIN/i.test(line))) throw new Error('Email server does not support AUTH PLAIN');
      const token = Buffer.from(`\0${config.user}\0${config.password ?? ''}`, 'utf8').toString('base64');
      await smtpCommand(connection, 'AUTH', `AUTH PLAIN ${token}`, [235]);
    }
    await smtpCommand(connection, 'MAIL FROM', `MAIL FROM:<${config.fromAddress}>`, [250]);
    await smtpCommand(connection, 'RCPT TO', `RCPT TO:<${to}>`, [250, 251]);
    await smtpCommand(connection, 'DATA', 'DATA', [354]);
    const payload = raw.endsWith('\r\n') ? raw : `${raw}\r\n`;
    const stuffed = payload.split('\r\n').map(line => line.startsWith('.') ? `.${line}` : line).join('\r\n');
    connection.socket.write(`${stuffed}.\r\n`);
    const accepted = await readReply(connection);
    if (accepted.code !== 250) {
      const last = (accepted.lines[accepted.lines.length - 1] ?? '').replace(/^\d{3}[ -]?/, '').slice(0, 200);
      throw new Error(`Email server rejected the message (${accepted.code})${last ? `: ${last}` : ''}`);
    }
    try { await smtpCommand(connection, 'QUIT', 'QUIT', [221]); } catch { /* The message is already accepted. */ }
  } finally {
    clearTimeout(timeout);
    connection.detach();
    connection.socket.destroy();
  }
}

export async function sendAlertEmail(to: string, subject: string, text: string): Promise<{ messageId: string }> {
  let config: SmtpConfig | null = null;
  try {
    if (!emailConfigured()) throw new Error('Email delivery is not configured');
    const recipient = to.trim();
    if (!isEmailAddress(recipient)) throw new Error('ALERT_EMAIL_TO is not a valid email address');
    config = smtpConfig();
    const html = `<pre style="font-family:monospace;white-space:pre-wrap">${escapeHtml(text)}</pre>`;
    const message = buildMimeMessage(config, recipient, subject, text, html);
    await deliverSmtp(config, recipient, message.raw);
    return { messageId: message.messageId };
  } catch (error) {
    throw new Error(sanitizeError(error, config));
  }
}

async function invoiceLocation(db: DB, p: Principal, id: string): Promise<{ id: string; location_id: string }> {
  const row = (await sql<{ id: string; location_id: string }>`SELECT id, location_id FROM invoices
    WHERE organization_id=${p.orgId} AND id=${id}`.execute(db)).rows[0];
  if (!row) throw new PlatformError('Invoice not found', 404);
  return row;
}

async function effectiveBranding(db: DB, locationId: string): Promise<Row> {
  try { return await getBranding(db, locationId); }
  catch (error) {
    if (error instanceof PlatformError && error.status === 404) return getBranding(db, null);
    throw error;
  }
}

async function documentData(db: DB, org: string, locationId: string, invoiceId: string): Promise<{ invoice: InvoiceView; branding: Row; location: Row }> {
  const invoice = await invoiceView(db, org, invoiceId);
  const branding = await effectiveBranding(db, locationId);
  const location = (await sql<Row>`SELECT name, address_line1, address_line2, city, region, county, postal_code, country, phone, email
    FROM locations WHERE organization_id=${org} AND id=${locationId}`.execute(db)).rows[0] ?? {};
  return { invoice, branding, location };
}

export async function invoicePdfDownload(db: DB, p: Principal | null, id: string): Promise<{ pdf: Buffer; filename: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const row = await invoiceLocation(db, p, id);
  await requirePermission(db, p, 'invoices.read', row.location_id);
  const { invoice, branding, location } = await documentData(db, p.orgId, row.location_id, id);
  const number = oneLine(invoice.number) || 'invoice';
  return { pdf: invoicePdf(invoice, branding, location), filename: `invoice-${number.replace(/[^0-9A-Za-z_-]/g, '')}.pdf` };
}

export async function invoicePrintPage(db: DB, p: Principal | null, id: string): Promise<{ html: string; filename: string; csp: string }> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const row = await invoiceLocation(db, p, id);
  await requirePermission(db, p, 'invoices.read', row.location_id);
  const { invoice, branding, location } = await documentData(db, p.orgId, row.location_id, id);
  const number = oneLine(invoice.number) || 'invoice';
  return { html: invoicePrintHtml(invoice, branding, location), filename: `invoice-${number.replace(/[^0-9A-Za-z_-]/g, '')}.html`, csp: invoicePrintCsp };
}

export async function queueInvoiceEmail(db: DB, p: Principal | null, invoiceId: string, input: SendInvoiceEmailInput): Promise<Row> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const invoiceRow = await invoiceLocation(db, p, invoiceId);
  await requirePermission(db, p, 'invoices.write', invoiceRow.location_id);
  if (!emailConfigured()) throw new PlatformError('Email delivery is not configured', 409);
  const invoice = await invoiceView(db, p.orgId, invoiceId);
  const branding = await effectiveBranding(db, invoiceRow.location_id);
  let recipient = input.to?.trim() ?? '';
  if (!recipient) {
    const customerId = oneLine(invoice.customer_id);
    if (customerId) {
      const customer = (await sql<{ email: string | null }>`SELECT email FROM customers
        WHERE organization_id=${p.orgId} AND id=${customerId}`.execute(db)).rows[0];
      recipient = oneLine(customer?.email);
    }
  }
  if (!recipient) throw new PlatformError('Customer has no email address. Enter a recipient.', 409);
  if (!isEmailAddress(recipient)) throw new PlatformError('Customer email address is invalid', 409);
  const brand = oneLine(branding.brand_name) || oneLine(invoice.location_name) || 'Invoice';
  const subject = oneLine(`Invoice ${oneLine(invoice.number)} from ${brand}`).slice(0, 200);
  const note = input.note?.trim() ? input.note.trim() : null;
  const delivery = (await sql<Row>`INSERT INTO invoice_deliveries(organization_id, location_id, invoice_id, to_email, subject, note,
    status, attempts, next_attempt_at, created_by)
    VALUES (${p.orgId}, ${invoiceRow.location_id}, ${invoiceId}, ${recipient}, ${subject}, ${note}, 'pending', 0, now(),
      ${p.kind === 'session' ? p.userId : null})
    RETURNING ${deliveryColumns}`.execute(db)).rows[0];
  if (!delivery || typeof delivery.id !== 'string') throw new Error('Email delivery creation failed');
  await auditAuth(db, p, 'invoice.email.queue', 'invoice_delivery', delivery.id, invoiceRow.location_id, { invoice_id: invoiceId, to_email: recipient });
  return delivery;
}

export async function listInvoiceDeliveries(db: DB, p: Principal | null, invoiceId: string): Promise<Row[]> {
  if (!p) throw new PlatformError('Sign in required', 401);
  const invoiceRow = await invoiceLocation(db, p, invoiceId);
  await requirePermission(db, p, 'invoices.read', invoiceRow.location_id);
  return (await sql<Row>`SELECT ${deliveryColumns} FROM invoice_deliveries
    WHERE organization_id=${p.orgId} AND invoice_id=${invoiceId}
    ORDER BY created_at DESC, id DESC LIMIT 50`.execute(db)).rows;
}

type DueDelivery = { id: string; organization_id: string; location_id: string; invoice_id: string; to_email: string; subject: string; note: string | null; attempts: number };

export async function processInvoiceEmailQueue(db: Kysely<unknown>): Promise<{ processed: number; sent: number; failed: number }> {
  // Recover a delivery left in sending by a server crash or restart.
  await sql`UPDATE invoice_deliveries SET status='pending', updated_at=now(),
    last_error=COALESCE(last_error, 'Email send did not finish')
    WHERE status='sending' AND updated_at < now() - interval '5 minutes'`.execute(db);
  const due = (await sql<DueDelivery>`SELECT id, organization_id, location_id, invoice_id, to_email, subject, note, attempts
    FROM invoice_deliveries
    WHERE status='pending' AND attempts < ${MAX_EMAIL_ATTEMPTS} AND (next_attempt_at IS NULL OR next_attempt_at <= now())
    ORDER BY created_at, id LIMIT 20`.execute(db)).rows;
  let sent = 0;
  let failed = 0;
  for (const delivery of due) {
    const claimed = (await sql<{ id: string }>`UPDATE invoice_deliveries SET status='sending', updated_at=now()
      WHERE id=${delivery.id} AND status='pending' RETURNING id`.execute(db)).rows[0];
    if (!claimed) continue;
    let failure: string | null = null;
    let config: SmtpConfig | null = null;
    try {
      if (!emailConfigured()) throw new Error('Email delivery is not configured');
      config = smtpConfig();
      const { invoice, branding, location } = await documentData(db, delivery.organization_id, delivery.location_id, delivery.invoice_id);
      const content = invoiceEmailContent(invoice, branding, delivery.note);
      const pdf = invoicePdf(invoice, branding, location);
      const number = oneLine(invoice.number) || 'invoice';
      const message = buildMimeMessage(config, delivery.to_email, delivery.subject || content.subject,
        content.text, content.html, { filename: `invoice-${number.replace(/[^0-9A-Za-z_-]/g, '')}.pdf`, contentType: 'application/pdf', content: pdf });
      await deliverSmtp(config, delivery.to_email, message.raw);
      await sql`UPDATE invoice_deliveries SET status='sent', attempts=attempts+1, last_error=null, sent_at=now(),
        message_id=${message.messageId}, next_attempt_at=null, updated_at=now() WHERE id=${delivery.id}`.execute(db);
      await auditAuth(db, null, 'invoice.email.sent', 'invoice_delivery', delivery.id, delivery.location_id,
        { invoice_id: delivery.invoice_id, to_email: delivery.to_email, attempts: delivery.attempts + 1 });
      sent += 1;
    } catch (error) {
      failure = sanitizeError(error, config);
      const attempts = delivery.attempts + 1;
      if (attempts >= MAX_EMAIL_ATTEMPTS) {
        await sql`UPDATE invoice_deliveries SET status='failed', attempts=${attempts}, last_error=${failure},
          next_attempt_at=null, updated_at=now() WHERE id=${delivery.id}`.execute(db);
        await auditAuth(db, null, 'invoice.email.failed', 'invoice_delivery', delivery.id, delivery.location_id,
          { invoice_id: delivery.invoice_id, to_email: delivery.to_email, attempts, error: failure });
      } else {
        const nextAttempt = new Date(Date.now() + Math.min(5 * 2 ** attempts, 1440) * 60_000);
        await sql`UPDATE invoice_deliveries SET status='pending', attempts=${attempts}, last_error=${failure},
          next_attempt_at=${nextAttempt}, updated_at=now() WHERE id=${delivery.id}`.execute(db);
      }
      failed += 1;
    }
  }
  return { processed: due.length, sent, failed };
}

export function startInvoiceEmailScheduler(db: Kysely<unknown>): () => void {
  let busy = false;
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    void processInvoiceEmailQueue(db)
      .catch((error: unknown) => { console.error('Invoice email queue tick failed', error instanceof Error ? error.message : error); })
      .finally(() => { busy = false; });
  }, 15_000);
  timer.unref();
  return () => clearInterval(timer);
}
