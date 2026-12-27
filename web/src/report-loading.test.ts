import { describe, expect, it } from 'vitest';
import { loadIndependentReports } from './report-loading.js';

describe('independent report loading', () => {
  it('returns historical vendor bills when another report fails', async () => {
    const bills = { location_id: 'loc-1', as_of: '2026-01-10', bills: [], total_owed: '0.00', notes: [] };
    const result = await loadIndependentReports(
      Promise.reject(new Error('as_of must not be before the balance sheet opening date')),
      Promise.resolve(bills),
    );

    expect(result.reports.ok).toBe(false);
    if (!result.reports.ok) expect(result.reports.error).toEqual(new Error('as_of must not be before the balance sheet opening date'));
    expect(result.historicalVendorBills).toEqual({ ok: true, value: bills });
  });

  it('returns other reports when the historical bill report fails', async () => {
    const reports = { balanceSheet: { as_of: '2026-01-10' } };
    const result = await loadIndependentReports(
      Promise.resolve(reports),
      Promise.reject(new Error('Historical bills failed')),
    );

    expect(result.reports).toEqual({ ok: true, value: reports });
    expect(result.historicalVendorBills.ok).toBe(false);
    if (!result.historicalVendorBills.ok) expect(result.historicalVendorBills.error).toEqual(new Error('Historical bills failed'));
  });

  it('returns both results when both requests succeed', async () => {
    const reports = { as_of: '2026-01-10' };
    const bills = { total_owed: '40.00' };
    await expect(loadIndependentReports(Promise.resolve(reports), Promise.resolve(bills))).resolves.toEqual({
      reports: { ok: true, value: reports },
      historicalVendorBills: { ok: true, value: bills },
    });
  });
});
