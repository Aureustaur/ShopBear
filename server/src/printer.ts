import { createConnection } from 'node:net';
import { PlatformError } from './platform.js';

// ESC/POS drawer pulse: ESC p 0 25 250.
export function drawerPulseBuffer(): Buffer {
  return Buffer.from([0x1b, 0x70, 0x00, 0x19, 0xfa]);
}

// ESC/POS receipt: initialize, print the text, feed three lines, then cut.
export function receiptEscpos(text: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x1b, 0x40]),
    Buffer.from(text, 'latin1'),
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
