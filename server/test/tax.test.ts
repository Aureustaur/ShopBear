import { describe, expect, it } from 'vitest';
import { applicableRates, computeTax, formatCents, lineAmountCents, parseCents } from '../src/tax.js';

// A location in Los Angeles, California with state, county, and city rules stacked.
const address = { state: 'CA', county: 'Los Angeles', city: 'Los Angeles' };
const rules = [
  { level: 'state' as const, name: 'CA', rate: '0.072500', effective_from: '2026-01-01', effective_to: null },
  { level: 'county' as const, name: 'Los Angeles', rate: '0.010000', effective_from: '2026-01-01', effective_to: null },
  { level: 'city' as const, name: 'Los Angeles', rate: '0.002500', effective_from: '2026-01-01', effective_to: null },
];

describe('tax engine', () => {
  it('stacks state, county, and city tax on taxable parts and skips non-taxable labor', () => {
    const result = computeTax({
      jurisdiction: address, rules, date: '2026-06-01', taxExempt: false,
      lines: [
        { key: 'part', amount: '200.00', taxable: true },
        { key: 'labor', amount: '50.00', taxable: false },
      ],
    });
    // State 14.50 + county 2.00 + city 0.50 = 17.00 on the part. Labor pays no tax.
    expect(result.total).toBe('17.00');
    expect(result.lines).toEqual([{ key: 'part', tax: '17.00' }, { key: 'labor', tax: '0.00' }]);
    expect(result.jurisdictions).toEqual([
      { level: 'state', name: 'CA', rate: '0.072500', taxable_amount: '200.00', tax: '14.50' },
      { level: 'county', name: 'Los Angeles', rate: '0.010000', taxable_amount: '200.00', tax: '2.00' },
      { level: 'city', name: 'Los Angeles', rate: '0.002500', taxable_amount: '200.00', tax: '0.50' },
    ]);
  });

  it('charges zero tax to a tax-exempt customer', () => {
    const result = computeTax({
      jurisdiction: address, rules, date: '2026-06-01', taxExempt: true,
      lines: [{ key: 'part', amount: '200.00', taxable: true }],
    });
    expect(result).toEqual({ lines: [{ key: 'part', tax: '0.00' }], jurisdictions: [], total: '0.00' });
  });

  it('rounds each jurisdiction share half-up to two decimals', () => {
    const halfCent = computeTax({
      jurisdiction: { state: 'XX', county: null, city: null },
      rules: [{ level: 'state', name: 'XX', rate: '0.005000', effective_from: '2026-01-01', effective_to: null }],
      date: '2026-06-01', taxExempt: false,
      lines: [{ key: 'a', amount: '1.00', taxable: true }],
    });
    // 1.00 x 0.005 = 0.005, which rounds half-up to 0.01.
    expect(halfCent.total).toBe('0.01');

    const twoPercent = computeTax({
      jurisdiction: { state: 'CA', county: null, city: null },
      rules: [{ level: 'state', name: 'CA', rate: '0.072500', effective_from: '2026-01-01', effective_to: null }],
      date: '2026-06-01', taxExempt: false,
      lines: [{ key: 'a', amount: '10.00', taxable: true }],
    });
    // 10.00 x 0.0725 = 0.725, which rounds half-up to 0.73.
    expect(twoPercent.total).toBe('0.73');
  });

  it('applies effective dates inclusively and ignores rules outside the date range', () => {
    const dated = [
      { level: 'state' as const, name: 'CA', rate: '0.050000', effective_from: '2026-02-01', effective_to: '2026-02-28' },
    ];
    const taxOn = (date: string) => computeTax({
      jurisdiction: address, rules: dated, date, taxExempt: false,
      lines: [{ key: 'a', amount: '100.00', taxable: true }],
    }).total;
    expect(taxOn('2026-01-31')).toBe('0.00');
    expect(taxOn('2026-02-01')).toBe('5.00');
    expect(taxOn('2026-02-28')).toBe('5.00');
    expect(taxOn('2026-03-01')).toBe('0.00');
  });

  it('matches rule names to the location address parts and skips inactive rules', () => {
    const mixed = [
      { level: 'state' as const, name: 'ca', rate: '0.050000', effective_from: '2026-01-01', effective_to: null },
      { level: 'state' as const, name: 'TX', rate: '0.090000', effective_from: '2026-01-01', effective_to: null },
      { level: 'county' as const, name: 'Los Angeles', rate: '0.010000', effective_from: '2026-01-01', effective_to: null, is_active: false },
      { level: 'city' as const, name: 'Los Angeles', rate: '0.002500', effective_from: '2026-01-01', effective_to: null },
    ];
    // Rule name match is case-insensitive. TX and the inactive county rule do not apply.
    const rates = applicableRates(address, mixed, '2026-06-01');
    expect(rates).toEqual([
      { level: 'state', name: 'ca', rate: '0.050000' },
      { level: 'city', name: 'Los Angeles', rate: '0.002500' },
    ]);
    // A county rule needs a county on the location.
    expect(applicableRates({ state: 'CA', county: null, city: null }, mixed, '2026-06-01')).toEqual([
      { level: 'state', name: 'ca', rate: '0.050000' },
    ]);
    // With no matching address part, no rule applies.
    expect(applicableRates({ state: null, county: null, city: null }, mixed, '2026-06-01')).toEqual([]);
  });

  it('rounds line subtotals and formats cents', () => {
    // 1.5 x 0.3333 = 0.49995, rounded half-up to cents = 0.50.
    expect(formatCents(lineAmountCents('1.5', '0.3333'))).toBe('0.50');
    // 3 x 0.005 = 0.015, rounded half-up to cents = 0.02.
    expect(formatCents(lineAmountCents('3', '0.005'))).toBe('0.02');
    expect(parseCents('10.00')).toBe(1000n);
    expect(formatCents(12345n)).toBe('123.45');
  });
});
