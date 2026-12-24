import { sql, type Kysely } from 'kysely';

// Receipt printers can connect over a network socket, a USB device, or a serial device, with a selected code page.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE pos_printer_settings
      ADD COLUMN connection_type text NOT NULL DEFAULT 'network' CHECK(connection_type IN ('network', 'usb', 'serial')),
      ADD COLUMN device_path text CHECK(device_path IS NULL OR (length(trim(device_path)) > 0
        AND device_path ~ '^/dev/(usb/lp[0-9]+|ttyUSB[0-9]+|ttyACM[0-9]+|serial/by-id/[A-Za-z0-9._:-]+)$')),
      ADD COLUMN code_page text NOT NULL DEFAULT 'PC437' CHECK(code_page IN ('PC437', 'PC850', 'PC858', 'CP1252'));
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE pos_printer_settings
      DROP COLUMN code_page,
      DROP COLUMN device_path,
      DROP COLUMN connection_type;
  `.execute(db);
}
