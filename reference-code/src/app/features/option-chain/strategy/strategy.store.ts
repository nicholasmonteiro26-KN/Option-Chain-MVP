import { Injectable, computed, effect, inject, signal } from '@angular/core';
import { OPTION_CHAIN_MOCK_MODE, OPTION_CHAIN_USER_ID } from '../feature-shell/option-chain.providers';
import {
  entryPrice, PROTECTION_STORAGE_KEY, readProtection, validProtection, isOpenOrder, isRetryable, LegContract, LegEdit, LegResult, MAX_LEGS, OrderPhase, OrderState, Product, roundToTick, Strategy, StrategyLeg,
} from './strategy.models';

/** Best bid / ask / last price of a contract by feed key (for default limit prices). */
export type BookOf = (token: string) => { ltp: number | null; bid: number | null; ask: number | null };

type ByUnderlying = Record<string, Strategy>;

/** Overnight (NRML) by default: an intraday position would be squared off before the close. */
const emptyStrategy = (): Strategy => ({ legs: [], lotMultiplier: 1, product: 'M' });
const EMPTY: Strategy = emptyStrategy();

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
/** A finite integer ≥ 1 (non-finite → 1); lots and the multiplier end up in order quantities. */
const posInt = (n: unknown): number => (isNum(n) ? Math.max(1, Math.floor(n)) : 1);

function parseLeg(raw: unknown): StrategyLeg | null {
  if (!raw || typeof raw !== 'object') return null;
  const l = raw as Record<string, unknown>;
  if (
    !isStr(l['id']) || !isStr(l['token']) || !isStr(l['tsym']) || !isStr(l['exch']) || !isStr(l['expiryIso']) ||
    !isNum(l['strike']) || !isNum(l['lotSize']) || !isNum(l['lots']) || !isNum(l['price']) ||
    (l['type'] !== 'CE' && l['type'] !== 'PE') || (l['side'] !== 'B' && l['side'] !== 'S') ||
    (l['priceType'] !== 'LMT' && l['priceType'] !== 'MKT') || typeof l['included'] !== 'boolean'
  ) return null;
  return {
    id: l['id'], token: l['token'], tsym: l['tsym'], exch: l['exch'], expiryIso: l['expiryIso'],
    strike: l['strike'], type: l['type'], lotSize: l['lotSize'], side: l['side'],
    lots: posInt(l['lots']), priceType: l['priceType'], price: l['price'], included: l['included'],
    ...(isNum(l['tickSize']) && l['tickSize'] > 0 ? { tickSize: l['tickSize'] } : {}),
    ...(isNum(l['protection']) && validProtection(l['protection']) ? { protection: l['protection'] } : {}),
    ...withParsedResult(l['result']),
  };
}

const PHASES: readonly OrderPhase[] = ['open', 'partial', 'filled', 'rejected', 'cancelled'];

/** A stored order state, or null when it is not one (then the leg keeps no result). */
function parseOrder(raw: unknown): OrderState | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (!PHASES.includes(o['phase'] as OrderPhase) || !isNum(o['qty']) || !isNum(o['filledQty'])) return null;
  if (o['avgPrice'] !== null && !isNum(o['avgPrice'])) return null;
  return {
    phase: o['phase'] as OrderPhase, qty: o['qty'], filledQty: o['filledQty'], avgPrice: o['avgPrice'] as number | null,
    ...(isStr(o['reason']) ? { reason: o['reason'] } : {}),
  };
}

/**
 * The stored result of the last run, kept across a reload so the row still says Placed / Filled / Rejected (and a
 * placed leg is never mistaken for one that was never sent). Anything malformed is dropped.
 */
function withParsedResult(raw: unknown): { result?: LegResult } {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  if (r['status'] === 'not-sent') return { result: { status: 'not-sent' } };
  if (r['status'] === 'rejected') return isStr(r['reason']) ? { result: { status: 'rejected', reason: r['reason'] } } : {};
  if (r['status'] === 'unconfirmed') return isStr(r['reason']) ? { result: { status: 'unconfirmed', reason: r['reason'] } } : {};
  if (r['status'] !== 'placed' || !isStr(r['orderNo'])) return {};
  if (r['order'] === undefined) return { result: { status: 'placed', orderNo: r['orderNo'] } };
  const order = parseOrder(r['order']);
  return order ? { result: { status: 'placed', orderNo: r['orderNo'], order } } : {};
}

function parseStored(raw: string | null): ByUnderlying {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as { byUnderlying?: unknown } | null;
    const by = parsed?.byUnderlying;
    if (!by || typeof by !== 'object' || Array.isArray(by)) return {};
    const out: ByUnderlying = {};
    for (const [key, v] of Object.entries(by as Record<string, unknown>)) {
      if (!v || typeof v !== 'object') continue;
      const s = v as Record<string, unknown>;
      if (!Array.isArray(s['legs'])) continue;
      const legs = s['legs'].map(parseLeg);
      if (legs.some((l) => l === null)) continue;
      out[key] = {
        legs: (legs as StrategyLeg[]).slice(0, MAX_LEGS),
        lotMultiplier: posInt(s['lotMultiplier']),
        product: s['product'] === 'I' ? 'I' : 'M',
      };
    }
    return out;
  } catch {
    return {};
  }
}

/** Results are stored too (status, order no., order state, reason: no secrets), so a reload keeps them. */
function toStored(by: ByUnderlying): string {
  return JSON.stringify({ byUnderlying: by });
}

/** The legs of the user's strategy per underlying; the single source of the chain's tick boxes. */
@Injectable()
export class StrategyStore {
  /** Per data mode and user: mock mode's 'demo' and a live fallback uid 'demo' never share legs. */
  private readonly storageKey =
    `ts.optionChain.strategy.v1:${inject(OPTION_CHAIN_MOCK_MODE) ? 'mock' : 'live'}:${inject(OPTION_CHAIN_USER_ID)}`;
  private readonly byUnderlying = signal<ByUnderlying>(this.read());
  private readonly active = signal('');
  private counter = this.seedCounter();

  /** The underlying key whose strategy is current. */
  readonly activeKey = this.active.asReadonly();
  readonly current = computed<Strategy>(() => this.byUnderlying()[this.active()] ?? EMPTY);
  readonly tokens = computed<ReadonlySet<string>>(() => new Set(this.current().legs.map((l) => l.token)));
  readonly allTokens = computed<string[]>(() => [
    ...new Set(Object.values(this.byUnderlying()).flatMap((s) => s.legs.map((l) => l.token))),
  ]);

  constructor() {
    effect(() => this.write(this.byUnderlying()));
  }

  setUnderlying(key: string): void {
    this.active.set(key);
  }

  /** Placed orders that can still fill, on every underlying: what to keep following after a reload. */
  openOrders(): { key: string; legId: string; orderNo: string }[] {
    return Object.entries(this.byUnderlying()).flatMap(([key, s]) =>
      s.legs.flatMap((l) => (isOpenOrder(l) && l.result?.status === 'placed' ? [{ key, legId: l.id, orderNo: l.result.orderNo }] : [])),
    );
  }

  toggle(c: LegContract): 'added' | 'removed' | 'full' {
    const k = c.token;
    const cur = this.current();
    const existing = cur.legs.find((l) => l.token === k);
    if (existing) {
      this.mutate((s) => ({ ...s, legs: s.legs.filter((l) => l.id !== existing.id) }));
      return 'removed';
    }
    if (cur.legs.length >= MAX_LEGS) return 'full';
    const { ltp, bid, ask, ...rest } = c;
    // Limit by default, priced where a buy would trade now (the ask), else the last price.
    const leg: StrategyLeg = {
      ...rest, id: `leg-${++this.counter}`, side: 'B', lots: 1, priceType: 'LMT',
      price: entryPrice('B', { ltp, bid, ask }, c.tickSize), included: true,
    };
    this.mutate((s) => ({ ...s, legs: [...s.legs, leg] }));
    return 'added';
  }

  remove(id: string): void {
    this.mutate((s) => ({ ...s, legs: s.legs.filter((l) => l.id !== id) }));
  }

  clear(): void {
    this.mutate((s) => ({ ...s, legs: [] }));
  }

  /** Lots become a positive integer and a limit price is rounded to the leg's tick size. */
  update(id: string, edit: LegEdit): void {
    const { protection, ...rest } = edit;
    const patch = rest.lots === undefined ? rest : { ...rest, lots: posInt(rest.lots) };
    // An invalid protection % is ignored (the panel shows the rule); a leg turning market gets the default one.
    const prot = protection !== undefined && validProtection(protection) ? { protection } : {};
    if (Object.keys(patch).length === 0 && Object.keys(prot).length === 0) return;
    this.mapLeg(id, (l) => this.withProtection({
      ...withoutResult(l), ...patch, ...prot, ...(patch.price === undefined ? {} : { price: roundToTick(patch.price, l.tickSize) }),
    }));
  }

  /** A market leg keeps its protection %, else gets the order window's saved one (else 5). */
  private withProtection(l: StrategyLeg): StrategyLeg {
    return l.priceType === 'MKT' && l.protection === undefined ? { ...l, protection: this.defaultProtection() } : l;
  }

  private defaultProtection(): number {
    try {
      return readProtection(localStorage.getItem(PROTECTION_STORAGE_KEY));
    } catch {
      return readProtection(null);
    }
  }

  swap(id: string, c: LegContract): 'ok' | 'duplicate' {
    const k = c.token;
    if (this.current().legs.some((l) => l.id !== id && l.token === k)) return 'duplicate';
    const { ltp, bid, ask, ...rest } = c;
    this.mapLeg(id, (l) => ({ ...withoutResult(l), ...rest, price: entryPrice(l.side, { ltp, bid, ask }, c.tickSize) }));
    return 'ok';
  }

  setLotMultiplier(n: number): void {
    const lotMultiplier = posInt(n);
    this.mutate((s) => ({ ...s, lotMultiplier }));
  }

  setProduct(product: Product): void {
    this.mutate((s) => ({ ...s, product }));
  }

  /** Limit legs back to where they would trade now: the ask for a buy, the bid for a sell (else the last price). */
  resetPrices(book: BookOf): void {
    this.mutate((s) => ({
      ...s,
      legs: s.legs.map((l) => {
        const px = entryPrice(l.side, book(l.token), l.tickSize);
        return l.priceType === 'LMT' && px > 0 ? { ...withoutResult(l), price: px } : l;
      }),
    }));
  }

  /** One order type for every leg ("All legs: Limit / Market"); a leg turning market gets its protection %. */
  setPriceTypeAll(priceType: 'LMT' | 'MKT'): void {
    this.mutate((s) => ({
      ...s,
      legs: s.legs.map((l) => (l.priceType === priceType ? l : this.withProtection({ ...withoutResult(l), priceType }))),
    }));
  }

  /**
   * Records order results on the strategy of `key` (default: the current one), so results of a run land on the
   * strategy that was placed even if another became current meanwhile. Never creates a strategy. A placed leg is
   * taken out of the strategy (`included: false`, result kept), so a second Execute all never sends it again; the user
   * may put it back deliberately (any edit clears its result).
   */
  setResults(results: ReadonlyMap<string, LegResult>, key: string = this.active()): void {
    this.byUnderlying.update((by) => {
      const s = by[key];
      if (!s) return by;
      const legs = s.legs.map((l) => {
        const result = results.get(l.id);
        if (!result) return l;
        // Placed or unconfirmed (it may exist): taken out, so Execute all never sends it again.
        return result.status === 'placed' || result.status === 'unconfirmed' ? { ...l, result, included: false } : { ...l, result };
      });
      return { ...by, [key]: { ...s, legs } };
    });
    // Save now: a run can finish after the page is torn down (session expiry, reload), when the write effect is gone;
    // a placed leg must reach storage unticked or the next Execute all would send it again.
    this.write(this.byUnderlying());
  }

  /** The exchange state of a placed leg's order (order tracking), on the strategy of `key`. */
  setOrderState(key: string, legId: string, order: OrderState): void {
    this.byUnderlying.update((by) => {
      const s = by[key];
      const leg = s?.legs.find((l) => l.id === legId);
      if (!s || leg?.result?.status !== 'placed') return by;
      const prev = leg.result.order;
      if (prev && prev.phase === order.phase && prev.filledQty === order.filledQty && prev.avgPrice === order.avgPrice) return by;
      const legs = s.legs.map((l) => (l.id === legId ? { ...l, result: { ...leg.result!, order } as StrategyLeg['result'] } : l));
      return { ...by, [key]: { ...s, legs } };
    });
  }

  /**
   * Retry failed legs: every leg that was rejected, not sent, or placed and then rejected / cancelled with nothing
   * filled goes back into the strategy (included, result cleared) for the next Execute all. Filled and partly filled
   * legs stay out. Returns how many legs came back.
   */
  retryFailed(): number {
    let n = 0;
    this.mutate((s) => ({
      ...s,
      legs: s.legs.map((l) => {
        if (!isRetryable(l)) return l;
        n++;
        return { ...withoutResult(l), included: true };
      }),
    }));
    return n;
  }

  /** Clears everything and the stored copy (log out). */
  forget(): void {
    this.byUnderlying.set({});
    this.active.set('');
    // Remove the stored copy now: the write effect may never run if the page is torn down at log-out.
    try {
      sessionStorage.removeItem(this.storageKey);
    } catch {
      /* storage unavailable */
    }
  }

  private mapLeg(id: string, fn: (l: StrategyLeg) => StrategyLeg): void {
    this.mutate((s) => ({ ...s, legs: s.legs.map((l) => (l.id === id ? fn(l) : l)) }));
  }

  private mutate(fn: (s: Strategy) => Strategy): void {
    const key = this.active();
    this.byUnderlying.update((by) => ({ ...by, [key]: fn(by[key] ?? emptyStrategy()) }));
  }

  private read(): ByUnderlying {
    try {
      return parseStored(sessionStorage.getItem(this.storageKey));
    } catch {
      return {};
    }
  }

  private write(by: ByUnderlying): void {
    try {
      if (Object.keys(by).length === 0) sessionStorage.removeItem(this.storageKey);
      else sessionStorage.setItem(this.storageKey, toStored(by));
    } catch {
      /* storage unavailable or full: the strategy is best-effort */
    }
  }

  private seedCounter(): number {
    let max = 0;
    for (const s of Object.values(this.byUnderlying())) {
      for (const l of s.legs) max = Math.max(max, Number(/^leg-(\d+)$/.exec(l.id)?.[1] ?? 0));
    }
    return max;
  }
}

function withoutResult(l: StrategyLeg): StrategyLeg {
  const { result: _result, ...rest } = l;
  return rest;
}
