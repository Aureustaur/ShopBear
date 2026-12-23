import { sql, type Kysely } from 'kysely';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createDatabase } from './database.js';
import { loadConfig } from './config.js';
import { pathToFileURL } from 'node:url';

const defaultLogo = readFileSync(new URL('../../assets/shopbear-icon.svg', import.meta.url));

export async function seed(db: Kysely<unknown>): Promise<void> {
  await db.transaction().execute(async (trx) => {
    await sql`SELECT pg_advisory_xact_lock(73421721)`.execute(trx);
    const org = await sql<{ id: string }>`
      INSERT INTO organizations (name) VALUES ('ShopBear') ON CONFLICT DO NOTHING RETURNING id
    `.execute(trx);
    const existing = org.rows[0] ?? (await sql<{ id: string }>`SELECT id FROM organizations LIMIT 1`.execute(trx)).rows[0];
    if (!existing) throw new Error('Could not find organization');
    const orgId = existing.id;
    // Only seed a new installation; never overwrite an existing organization's choices.
    if (org.rows.length === 0) return;
    const logoId = randomUUID();
    await sql`INSERT INTO media_assets (id, organization_id, kind, original_filename, storage_key, mime_type, byte_size, sha256, content)
      VALUES (${logoId}, ${orgId}, 'logo', 'shopbear-icon.svg', ${logoId}, 'image/svg+xml', ${defaultLogo.length},
        ${createHash('sha256').update(defaultLogo).digest('hex')}, ${defaultLogo})`.execute(trx);
    await sql`INSERT INTO branding_config
      (organization_id, brand_name, logo_asset_id, favicon_asset_id, primary_color, primary_foreground, accent, background, surface,
       text_color, muted, success, warning, danger, receipt_header, receipt_footer, invoice_header, invoice_footer, email_footer)
      VALUES (${orgId}, 'ShopBear', ${logoId}, ${logoId}, '#f59e0b', '#111318', '#fbbf24', '#16181d', '#1e2129',
        '#e2e8f0', '#94a3b8', '#22c55e', '#f59e0b', '#ef4444', '', '', '', '', '')`.execute(trx);
    const location = await sql<{ id: string }>`INSERT INTO locations (organization_id, name, code, timezone)
      VALUES (${orgId}, 'Main location', 'MAIN', 'UTC') RETURNING id`.execute(trx);
    const locationId = location.rows[0]?.id;
    if (!locationId) throw new Error('Could not create initial location');
    await sql`INSERT INTO audit_logs (organization_id, actor_type, action, entity_type, entity_id, after)
      VALUES (${orgId}, 'system', 'organization.seed', 'organization', ${orgId}, ${JSON.stringify({ name: 'ShopBear', location_id: locationId })}::jsonb)`.execute(trx);
  });
}

async function main(): Promise<void> {
  const db = createDatabase(loadConfig().DATABASE_URL);
  try { await seed(db); } finally { await db.destroy(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
}
