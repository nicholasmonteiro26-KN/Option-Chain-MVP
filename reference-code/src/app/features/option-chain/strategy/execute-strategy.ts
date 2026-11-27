import { KambalaError, OrderLeg } from '../data-access/kambala/kambala.types';
import { toOrderLeg } from './strategy-margin.service';
import { hasProtection, isSendable, LegResult, Strategy } from './strategy.models';

/**
 * No reply from Kambala (network error, timeout): the order may have reached the exchange, so the leg is not offered
 * for a resend (that could double the position). The trader checks the order book and ticks it back on if needed.
 */
export const UNCONFIRMED = 'No reply from the server, so this order may have gone through. Check the order book before placing it again.';
/** A market buy is priced off the live price (its protection limit); without one it is not sent (a stale price could fill far away). */
export const NO_LIVE_PRICE = 'No live price for this market order yet. Try again in a moment.';

/**
 * Places the included legs one at a time: buys first, then sells, each group in listed order. Stops at the first
 * rejection: that leg is `rejected`, every later leg `not-sent`, earlier legs stay `placed`.
 * Results are keyed by leg id (included legs only). `onProgress` gets a snapshot after each leg. Once `cancelled()`
 * is true (e.g. the page is gone) no further leg is sent: the rest are `not-sent`.
 */
export async function executeStrategy(
  s: Strategy,
  live: ReadonlyMap<string, number>,
  place: (o: OrderLeg) => Promise<string>,
  onProgress?: (r: ReadonlyMap<string, LegResult>) => void,
  cancelled: () => boolean = () => false,
  /** MCX orders are allowed (off until Kambala confirms MCX quantity units): with any MCX leg, nothing is sent. */
  mcxEnabled = false,
): Promise<Map<string, LegResult>> {
  // A leg already placed is never sent again (the store also takes it out of the strategy).
  const included = s.legs.filter(isSendable);
  const ordered = [...included.filter((l) => l.side === 'B'), ...included.filter((l) => l.side === 'S')];
  const results = new Map<string, LegResult>();
  if (!mcxEnabled && ordered.some((l) => l.exch === 'MCX')) {
    for (const leg of ordered) results.set(leg.id, { status: 'not-sent' });
    onProgress?.(new Map(results));
    return results;
  }
  let halted = false;

  for (const leg of ordered) {
    if (halted || cancelled()) {
      results.set(leg.id, { status: 'not-sent' });
    } else if (hasProtection(leg) && !((live.get(leg.token) ?? 0) > 0)) {
      halted = true;
      results.set(leg.id, { status: 'rejected', reason: NO_LIVE_PRICE });
    } else {
      try {
        const orderNo: unknown = await place(toOrderLeg(leg, s, live.get(leg.token) ?? null, false));
        results.set(leg.id, { status: 'placed', orderNo: typeof orderNo === 'string' ? orderNo : '' });
      } catch (e) {
        halted = true;
        results.set(leg.id, e instanceof KambalaError ? { status: 'rejected', reason: e.message } : { status: 'unconfirmed', reason: UNCONFIRMED });
      }
    }
    onProgress?.(new Map(results));
  }
  return results;
}
