import { computed, inject, Injectable, InjectionToken, Signal, signal, WritableSignal } from '@angular/core';
import type { ChainAnalytics } from '@option-analytics/analyze';
import { DEFAULT_CONFIG, OptionChainConfig } from '@option-analytics/config';
import type { LegQuote, OptType } from '@option-analytics/types';
import { FEED_TRANSPORT, FeedStatus } from './feed/transport';
import type { TickPartial } from './feed/tick-buffer';
import { ChainMeta, ContractRef, Expiry, Underlying, underlyingKey } from './models';
import { QuickUnderlyingsService } from './quick-underlyings.service';

/** The analytics/runtime config the feature runs with (a token so tests can flip e.g. `oiUnit`). */
export const OPTION_CHAIN_CONFIG = new InjectionToken<Readonly<OptionChainConfig>>('OPTION_CHAIN_CONFIG', {
  providedIn: 'root',
  factory: () => DEFAULT_CONFIG,
});

export interface SpotOhlc {
  open: number | null;
  high: number | null;
  low: number | null;
  prevClose: number | null;
}

/** Last price and previous close of a quick-switch underlying (NIFTY, SENSEX). */
export interface QuickQuote {
  ltp: number;
  prevClose: number | null;
}

/** 'no-options': the underlying lists no option expiries (e.g. an MCX commodity without options). */
export type LoadState = 'idle' | 'loading' | 'ready' | 'error' | 'no-options';

function defaultQuote(ref: ContractRef, type: OptType, strike: number): LegQuote {
  return {
    token: ref.token, type, strike, lotSize: ref.lotSize, tickSize: ref.tickSize,
    ltp: null, bid: null, ask: null, bidQty: 0, askQty: 0, volume: 0, oi: 0, prevOi: 0,
    prevClose: null, open: null, high: null, low: null, lastTickMs: 0,
  };
}

/** Signals state for one option chain page. Provided by the feature (one per chain view). */
@Injectable()
export class OptionChainStore {
  readonly underlying = signal<Underlying | null>(null);
  readonly expiries = signal<Expiry[]>([]);
  readonly selectedExpiry = signal<Expiry | null>(null);
  readonly meta = signal<ChainMeta | null>(null);
  readonly spot: WritableSignal<number | null> = signal<number | null>(null);
  readonly spotOhlc = signal<SpotOhlc | null>(null);
  private readonly _quotes = signal<ReadonlyMap<string, WritableSignal<LegQuote>>>(new Map());
  /** One signal per contract feed key; the map itself is replaced on every chain load. */
  readonly quotes: Signal<ReadonlyMap<string, WritableSignal<LegQuote>>> = this._quotes.asReadonly();
  private readonly _analytics = signal<ChainAnalytics | null>(null);
  readonly analytics: Signal<ChainAnalytics | null> = this._analytics.asReadonly();
  private readonly _dataVersion = signal(0);
  /**
   * Bumps whenever the chain's inputs change: a chain is installed or cleared, or a tick batch updates at least one
   * current contract or the current underlying (once per batch; unknown and quick-only keys do not count). Lets the
   * analytics bridge re-analyse a closed market only when there is new data.
   */
  readonly dataVersion: Signal<number> = this._dataVersion.asReadonly();
  readonly feedStatus: Signal<FeedStatus> = inject(FEED_TRANSPORT).status;
  readonly loadState = signal<LoadState>('idle');
  readonly partialChain = signal(false);
  readonly sessionExpired: WritableSignal<boolean> = signal(false);

  /** Feed key -> symbol of the quick-switch underlyings, which stay subscribed for the page's lifetime (D18). */
  private readonly quickList = inject(QuickUnderlyingsService).list;
  private readonly quickKeys = computed(
    () => new Map(this.quickList().filter((u) => !u.unavailable).map((u) => [underlyingKey(u), u.sym] as const)),
  );
  /** Merged ticks per quick key, kept across selections (switching back to one gets no fresh ack). */
  private readonly quickCache = new Map<string, TickPartial>();
  private readonly _quickPrices = signal<Readonly<Record<string, QuickQuote>>>({});
  /** Live price per quick-switch symbol, for the quick buttons. */
  readonly quickPrices: Signal<Readonly<Record<string, QuickQuote>>> = this._quickPrices.asReadonly();

  private readonly _spotKey = signal<string | null>(null);
  /**
   * Feed key that drives `spot`: the underlying's (NSE|26000), or for an MCX commodity the future of the selected
   * expiry (MCX|<token>). Set by the facade; null falls back to the underlying's key.
   */
  readonly spotKey: Signal<string | null> = this._spotKey.asReadonly();
  /** Merged ticks per spot key seen (a re-subscribed future gets no fresh ack: its cached ticks restore spot). */
  private readonly spotCache = new Map<string, TickPartial>();

  setSpotKey(key: string | null): void {
    this._spotKey.set(key);
  }

  /** Keys whose ticks feed `legPrices` (strategy legs, which may be off the visible chain). */
  private legKeys: ReadonlySet<string> = new Set();
  private readonly _legPrices = signal<ReadonlyMap<string, number>>(new Map());
  /** Last LTP per held leg key. */
  readonly legPrices: Signal<ReadonlyMap<string, number>> = this._legPrices.asReadonly();

  /**
   * Merged raw ticks per contract on the chain or held as a leg. The transport ref-counts subscriptions, so a key
   * subscribed again (a held leg the chain also shows, an expiry switch back) gets no fresh snapshot: its prev close,
   * prev OI and open would be lost. A newly installed chain seeds its quotes from here. Kept to chain ∪ held keys.
   */
  private readonly feedCache = new Map<string, TickPartial>();

  /** OI and volume from the feed are in lots: scale them to quantity at ingestion (spec §4 config). */
  private readonly oiInLots = inject(OPTION_CHAIN_CONFIG).oiUnit === 'lots';

  /**
   * Installs a chain: a fresh quotes map with a default LegQuote per contract. The previous chain's analytics are
   * dropped at once, so they can never be shown against (or warm-start) the new chain.
   */
  setChain(meta: ChainMeta): void {
    const map = new Map<string, WritableSignal<LegQuote>>();
    for (const s of meta.strikes) {
      if (s.ce) map.set(s.ce.token, signal(this.seeded(defaultQuote(s.ce, 'CE', s.strike))));
      if (s.pe) map.set(s.pe.token, signal(this.seeded(defaultQuote(s.pe, 'PE', s.strike))));
    }
    this.pruneFeedCache(map.keys());
    this._analytics.set(null);
    this.meta.set(meta);
    this._quotes.set(map);
    this._dataVersion.update((v) => v + 1);
  }

  /** Merges a raw tick into a quote. token/type/strike are identity fields: never overwritten by a tick. */
  private merge(q: LegQuote, partial: TickPartial): LegQuote {
    const { token: _t, type: _ty, strike: _s, ...fields } = partial;
    const patch = stripUndefined(fields);
    if (this.oiInLots) {
      const lot = patch.lotSize ?? q.lotSize;
      if (patch.oi !== undefined) patch.oi *= lot;
      if (patch.prevOi !== undefined) patch.prevOi *= lot;
      if (patch.volume !== undefined) patch.volume *= lot;
    }
    return { ...q, ...patch };
  }

  /** A new chain quote, with what the feed already sent for that key (see feedCache). */
  private seeded(q: LegQuote): LegQuote {
    const cached = this.feedCache.get(q.token);
    return cached ? this.merge(q, cached) : q;
  }

  private pruneFeedCache(chainKeys: Iterable<string>): void {
    const keep = new Set(chainKeys);
    for (const k of this.feedCache.keys()) if (!keep.has(k) && !this.legKeys.has(k)) this.feedCache.delete(k);
  }

  /** Last price and best bid / ask of a chain or held contract right now (for default limit prices). */
  bookOf(key: string): { ltp: number | null; bid: number | null; ask: number | null } {
    const q = this._quotes().get(key)?.();
    const raw = this.feedCache.get(key);
    const pick = (a: number | null | undefined, b: number | null | undefined): number | null => a ?? b ?? null;
    return {
      ltp: pick(this._legPrices().get(key), pick(q?.ltp, raw?.ltp)),
      bid: pick(q?.bid, raw?.bid),
      ask: pick(q?.ask, raw?.ask),
    };
  }

  /** Sets the keys whose ticks feed `legPrices`; prices of keys no longer held are dropped. */
  setLegKeys(keys: ReadonlySet<string>): void {
    this.legKeys = new Set(keys);
    this.pruneFeedCache(this._quotes().keys());
    const cur = this._legPrices();
    const kept = new Map([...cur].filter(([k]) => keys.has(k)));
    // A newly held key already on the chain is ref-counted (no ack): seed its price from the chain quote.
    const quotes = this._quotes();
    let seeded = false;
    for (const k of keys) {
      if (kept.has(k)) continue;
      const ltp = quotes.get(k)?.().ltp;
      if (ltp != null) { kept.set(k, ltp); seeded = true; }
    }
    if (seeded || kept.size !== cur.size) this._legPrices.set(kept);
  }

  /** Drops the current chain (meta, quotes, analytics, selected expiry), e.g. when the underlying changes. */
  clearChain(): void {
    this.meta.set(null);
    this.selectedExpiry.set(null);
    this._quotes.set(new Map());
    this.pruneFeedCache([]);
    this._analytics.set(null);
    this._dataVersion.update((v) => v + 1);
  }

  /** Merges a drained TickBuffer batch. Contract keys update their leg; the underlying key updates spot. */
  applyTicks(batch: ReadonlyMap<string, TickPartial>): void {
    const quotes = this._quotes();
    const u = this.underlying();
    const spotKey = this._spotKey() ?? (u ? underlyingKey(u) : null);
    let quickChanged = false;
    const quickKeys = this.quickKeys();
    let dataChanged = false;
    let legPrices: Map<string, number> | null = null;
    for (const [key, partial] of batch) {
      if (this.legKeys.has(key) && partial.ltp != null) {
        legPrices ??= new Map(this._legPrices());
        legPrices.set(key, partial.ltp);
      }
      if (quickKeys.has(key)) {
        this.quickCache.set(key, { ...this.quickCache.get(key), ...stripUndefined(partial), token: key });
        quickChanged = true;
      }
      const leg = quotes.get(key);
      if (leg || this.legKeys.has(key)) this.feedCache.set(key, { ...this.feedCache.get(key), ...stripUndefined(partial), token: key });
      if (leg) {
        dataChanged = true;
        leg.update((q) => this.merge(q, partial));
      } else if (key === spotKey) {
        dataChanged = true;
        this.spotCache.set(key, { ...this.spotCache.get(key), ...stripUndefined(partial), token: key });
        this.applySpot(partial);
      }
    }
    if (legPrices) this._legPrices.set(legPrices);
    if (quickChanged) this.publishQuickPrices();
    if (dataChanged) this._dataVersion.update((v) => v + 1);
  }

  /**
   * Re-applies the cached ticks of the current underlying when it is a quick-switch one. Its key stays
   * subscribed, so selecting it again brings no new ack; this restores spot and OHLC at once.
   */
  primeSpotFromCache(): void {
    const u = this.underlying();
    const key = this._spotKey() ?? (u ? underlyingKey(u) : null);
    const cached = key ? (this.quickCache.get(key) ?? this.spotCache.get(key)) : undefined;
    if (cached) this.applySpot(cached);
  }

  private publishQuickPrices(): void {
    const out: Record<string, QuickQuote> = {};
    for (const [key, sym] of this.quickKeys()) {
      const c = this.quickCache.get(key);
      if (c?.ltp !== undefined && c.ltp !== null) out[sym] = { ltp: c.ltp, prevClose: c.prevClose ?? null };
    }
    this._quickPrices.set(out);
  }

  setAnalytics(a: ChainAnalytics | null): void {
    this._analytics.set(a);
  }

  reset(): void {
    this.underlying.set(null);
    this.expiries.set([]);
    this.selectedExpiry.set(null);
    this.meta.set(null);
    this.spot.set(null);
    this.spotOhlc.set(null);
    this._quotes.set(new Map());
    this._analytics.set(null);
    this.loadState.set('idle');
    this.partialChain.set(false);
    this.sessionExpired.set(false);
  }

  private applySpot(p: TickPartial): void {
    if (p.ltp !== undefined && p.ltp !== null) this.spot.set(p.ltp);
    const patch: Partial<SpotOhlc> = {};
    if (p.open !== undefined) patch.open = p.open;
    if (p.high !== undefined) patch.high = p.high;
    if (p.low !== undefined) patch.low = p.low;
    if (p.prevClose !== undefined) patch.prevClose = p.prevClose;
    if (Object.keys(patch).length === 0) return;
    this.spotOhlc.update((cur) => ({ ...(cur ?? { open: null, high: null, low: null, prevClose: null }), ...patch }));
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return out;
}
