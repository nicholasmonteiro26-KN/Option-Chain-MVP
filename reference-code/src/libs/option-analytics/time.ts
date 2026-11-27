const IST_OFFSET_MS = 5.5 * 3600 * 1000;
const DAY_MS = 86400 * 1000;

/**
 * Epoch ms of the expiry instant on the ISO date 'YYYY-MM-DD': 15:30:00 IST (= 10:00 UTC), or 23:30:00 IST
 * (= 18:00 UTC) for MCX options, which expire at the end of the MCX session. IST is fixed UTC+05:30.
 */
export function expiryInstantMs(isoDate: string, foExch?: string): number {
  const [y, m, d] = isoDate.split('-').map(Number);
  return Date.UTC(y as number, (m as number) - 1, d as number, foExch === 'MCX' ? 18 : 10, 0, 0);
}

/** ACT/365 calendar time in years, floored at 0. */
export function yearsToExpiry(nowMs: number, expiryMs: number): number {
  return Math.max(0, (expiryMs - nowMs) / 1000) / (365 * 86400);
}

/** True when fewer than minSec seconds remain (including after expiry). */
export function isExpired(nowMs: number, expiryMs: number, minSec: number): boolean {
  return expiryMs - nowMs < minSec * 1000;
}

/** Whole IST calendar days between today and the expiry date, as "{n}d" (never negative). */
export function dteLabel(nowMs: number, isoDate: string): string {
  const istDay = (ms: number) => Math.floor((ms + IST_OFFSET_MS) / DAY_MS);
  const dte = istDay(expiryInstantMs(isoDate)) - istDay(nowMs);
  return `${Math.max(0, dte)}d`;
}
