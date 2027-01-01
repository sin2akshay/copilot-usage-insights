const DAY_MS = 86_400_000;
/** Before this, one busy day would be projected across the whole month. */
export const MIN_DAYS_FOR_PROJECTION = 3;

export interface Pace {
  daysInCycle: number;
  /** Whole days until the reset, counting today. */
  daysLeft: number;
  avgPerDay: number;
  budgetPerDay: number;
  /** Expected usage at the end of the cycle, or null when it is too early to tell. */
  projected: number | null;
}

export function computePace(used: number, allowance: number, startMs: number, endMs: number, nowMs = Date.now()): Pace {
  const daysInCycle = Math.max(1, Math.round((endMs - startMs) / DAY_MS));
  const elapsed = Math.min(daysInCycle, Math.max(0, (nowMs - startMs) / DAY_MS));
  return {
    daysInCycle,
    daysLeft: Math.max(0, Math.ceil((endMs - nowMs) / DAY_MS)),
    avgPerDay: used / Math.max(1, elapsed),
    budgetPerDay: allowance > 0 ? allowance / daysInCycle : 0,
    projected: elapsed >= MIN_DAYS_FOR_PROJECTION ? (used / elapsed) * daysInCycle : null,
  };
}
