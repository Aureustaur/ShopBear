import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { requirePermission, type Principal } from './auth.js';
import { PlatformError, uuid } from './platform.js';

type Row = Record<string, unknown>;

// Read-only: the opening cash and owner equity amounts for one location.
export const balanceSheetOpeningQuery = z.object({ location_id: uuid }).strict();
export type BalanceSheetOpeningQuery = z.infer<typeof balanceSheetOpeningQuery>;

const NOTES = [
  'Opening amounts are entered by hand. They are not calculated from the ledger.',
  'Owner money in and out after the opening date is not tracked yet.',
  'Not a complete balance sheet: no bank reconciliation, vendor bills, or fixed assets.',
];

async function access(db: Kysely<unknown>, p: Principal | null, location: string): Promise<Principal> {
  if (!p) throw new PlatformError('Sign in required', 401);
  await requirePermission(db, p, 'reports.read', location);
  const found = (await sql<{ ok: boolean }>`SELECT EXISTS(SELECT 1 FROM locations WHERE organization_id=${p.orgId} AND id=${location} AND is_active AND archived_at IS NULL) AS ok`.execute(db)).rows[0]?.ok;
  if (!found) throw new PlatformError('Location not found', 404);
  return p;
}

export async function balanceSheetOpeningReport(db: Kysely<unknown>, p: Principal | null, q: BalanceSheetOpeningQuery): Promise<Row> {
  const actor = await access(db, p, q.location_id);
  const row = (await sql<Row>`SELECT o.location_id, o.as_of::text AS as_of,
      o.cash_amount::text AS cash_amount, o.owner_equity_amount::text AS owner_equity_amount,
      o.entered_by, o.entered_at
    FROM balance_sheet_openings o
    WHERE o.organization_id=${actor.orgId} AND o.location_id=${q.location_id}`.execute(db)).rows[0];
  return {
    location_id: q.location_id,
    opening: row ?? null,
    notes: NOTES,
  };
}
