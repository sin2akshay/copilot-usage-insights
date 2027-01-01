import { describe, expect, it } from 'vitest';

import { computePace } from '../billing/pace';

const start = Date.UTC(2027, 0, 1);
const end = Date.UTC(2027, 1, 1);
const day = (n: number) => start + n * 86_400_000;

describe('computePace', () => {
  it('uses the real number of days in the month', () => {
    const pace = computePace(100, 1550, start, end, day(0.5));
    expect(pace).toMatchObject({ daysInCycle: 31, daysLeft: 31, budgetPerDay: 50, avgPerDay: 100 });
  });

  it('waits three days before projecting', () => {
    expect(computePace(100, 1500, start, end, day(2.9)).projected).toBeNull();
    expect(computePace(100, 1500, start, end, day(10)).projected).toBeCloseTo(310, 6);
  });

  it('treats a past month as complete', () => {
    const pace = computePace(620, 1500, start, end, day(50));
    expect(pace.daysLeft).toBe(0);
    expect(pace.avgPerDay).toBeCloseTo(20, 6);
    expect(pace.projected).toBeCloseTo(620, 6);
  });
});
