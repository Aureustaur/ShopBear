export type ReportOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; error: unknown };

const outcome = <T>(result: PromiseSettledResult<T>): ReportOutcome<T> =>
  result.status === 'fulfilled' ? { ok: true, value: result.value } : { ok: false, error: result.reason };

// Settle the main report group and the historical bill report independently.
export async function loadIndependentReports<T, H>(
  reports: Promise<T>,
  historicalVendorBills: Promise<H>,
): Promise<{ reports: ReportOutcome<T>; historicalVendorBills: ReportOutcome<H> }> {
  const [reportsResult, historicalResult] = await Promise.allSettled([reports, historicalVendorBills]);
  return { reports: outcome(reportsResult), historicalVendorBills: outcome(historicalResult) };
}
