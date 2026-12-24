import { constants as fsConstants } from 'node:fs';
import { open as openFile, readdir } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { PlatformError } from './platform.js';

export const printerConnectionTypes = ['network', 'usb', 'serial'] as const;
export type PrinterConnectionType = (typeof printerConnectionTypes)[number];
export const printerCodePages = ['PC437', 'PC850', 'PC858', 'CP1252'] as const;
export type PrinterCodePage = (typeof printerCodePages)[number];

// ESC/POS code page select byte (ESC t n) for each supported code page.
const codePageBytes: Record<PrinterCodePage, number> = { PC437: 0, PC850: 2, PC858: 19, CP1252: 16 };

// Bytes 0x80-0xFF for each code page. Characters outside ASCII and these tables print as '?'.
const highTables: Record<Exclude<PrinterCodePage, 'CP1252'>, string> = {
  PC437: 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0',
  PC850: 'ÁüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙÝ¯´±‗¾¶§÷¸°¨·¹³²■\u00a0',
  // PC858 matches PC850 except byte 0xD5 is the euro sign instead of dotless i.
  PC858: 'ÁüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈ€ÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙÝ¯´±‗¾¶§÷¸°¨·¹³²■\u00a0',
};
const cp1252Extra: Record<string, number> = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89,
  'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95,
  '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
};
function buildEncoder(codePage: PrinterCodePage): Map<string, number> {
  const map = new Map<string, number>();
  if (codePage === 'CP1252') {
    for (const [char, byte] of Object.entries(cp1252Extra)) map.set(char, byte);
    for (let byte = 0xa0; byte <= 0xff; byte++) map.set(String.fromCharCode(byte), byte);
    return map;
  }
  const table = Array.from(highTables[codePage]);
  for (let index = 0; index < table.length; index++) map.set(table[index] ?? '', 0x80 + index);
  return map;
}
const encoders: Record<PrinterCodePage, Map<string, number>> = {
  PC437: buildEncoder('PC437'), PC850: buildEncoder('PC850'), PC858: buildEncoder('PC858'), CP1252: buildEncoder('CP1252'),
};

export function encodePrinterText(text: string, codePage: PrinterCodePage = 'PC437'): Buffer {
  const map = encoders[codePage];
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && code <= 0x7e) bytes.push(code);
    else if (char === '\n' || char === '\r' || char === '\t') bytes.push(code);
    else bytes.push(map.get(char) ?? 0x3f);
  }
  return Buffer.from(bytes);
}

// ESC/POS drawer pulse: ESC p 0 25 250.
export function drawerPulseBuffer(): Buffer {
  return Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]);
}

// ESC/POS receipt: initialize, select the code page, print the text, feed three lines, then cut.
export function receiptEscpos(text: string, codePage: PrinterCodePage = 'PC437'): Buffer {
  return Buffer.concat([
    Buffer.from([0x1b, 0x40, 0x1b, 0x74, codePageBytes[codePage]]),
    encodePrinterText(text, codePage),
    Buffer.from('\n\n\n', 'latin1'),
    Buffer.from([0x1d, 0x56, 0x42, 0x00]),
  ]);
}

// Sends raw bytes to a network receipt printer with no shell and a hard timeout.
export function sendEscpos(host: string, port: number, data: Buffer, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: PlatformError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const socket = createConnection({ host, port });
    const timer = setTimeout(() => finish(new PlatformError('Receipt printer did not respond', 502)), timeoutMs);
    socket.setNoDelay(true);
    socket.once('connect', () => {
      socket.end(data, () => finish());
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(new PlatformError(`Receipt printer did not respond (${error.code ?? 'connection error'})`, 502));
    });
    socket.once('close', () => {
      if (!settled) finish();
    });
  });
}

// Writes raw bytes to a local device path (USB or serial printer) with a hard timeout.
export async function sendDevice(devicePath: string, data: Buffer, timeoutMs = 3000): Promise<void> {
  const work = (async () => {
    const handle = await openFile(devicePath, fsConstants.O_WRONLY | fsConstants.O_NOCTTY);
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
  })();
  work.catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PlatformError('Receipt printer did not respond', 502)), timeoutMs);
      }),
    ]);
  } catch (error) {
    if (error instanceof PlatformError) throw error;
    const code = (error as NodeJS.ErrnoException).code ?? 'device error';
    throw new PlatformError(`Receipt printer did not respond (${code})`, 502);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export type PrinterDevice = { path: string; connection_type: 'usb' | 'serial'; label: string };

// Lists local USB and serial printer device nodes under a device root (normally /dev).
export async function discoverPrinterDevices(devRoot = '/dev'): Promise<PrinterDevice[]> {
  const found: PrinterDevice[] = [];
  const list = async (relative: string): Promise<string[]> => {
    try {
      return await readdir(join(devRoot, relative));
    } catch {
      return [];
    }
  };
  for (const name of (await list('usb')).sort()) {
    if (/^lp\d+$/.test(name)) found.push({ path: `/dev/usb/${name}`, connection_type: 'usb', label: `USB printer ${name}` });
  }
  for (const name of (await list('.')).sort()) {
    if (/^ttyUSB\d+$/.test(name)) found.push({ path: `/dev/${name}`, connection_type: 'serial', label: `Serial printer ${name}` });
    else if (/^ttyACM\d+$/.test(name)) found.push({ path: `/dev/${name}`, connection_type: 'serial', label: `Serial printer ${name}` });
  }
  for (const name of (await list('serial/by-id')).sort()) {
    if (/^[A-Za-z0-9._:-]+$/.test(name)) found.push({ path: `/dev/serial/by-id/${name}`, connection_type: 'serial', label: `Serial printer ${name}` });
  }
  return found.sort((a, b) => a.path.localeCompare(b.path));
}
