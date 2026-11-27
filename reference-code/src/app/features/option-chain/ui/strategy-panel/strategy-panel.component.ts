import {
  afterRenderEffect, ChangeDetectionStrategy, Component, computed, ElementRef, input, linkedSignal, output, signal, untracked,
  viewChild,
} from '@angular/core';
import type { Expiry } from '../../data-access/models';
import type { MarginState } from '../../strategy/strategy-margin.service';
import {
  buysFirst, DEFAULT_PROTECTION, hasProtection, isOpenOrder, MCX_ORDERS_OFF, isRetryable, isSendable, legQty, netPremium,
  protectedPrice, resultText, roundToTick, validProtection,
} from '../../strategy/strategy.models';
import type { LegEdit, LegResult, Product, Strategy, StrategyLeg } from '../../strategy/strategy.models';
import { formatExpiryDate } from '../expiry-strip/expiry-strip.component';

export interface LegSwap { id: string; expiryIso: string; strike: number; type: 'CE' | 'PE' }
type PanelView = 'edit' | 'confirm' | 'results';

const INR = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

/** "₹ 1,18,420"; negatives as "− ₹ 1,121". en-IN grouping, no decimals. */
function formatRupees(n: number): string {
  const body = `₹ ${INR.format(Math.abs(n))}`;
  return Math.round(n) < 0 ? `− ${body}` : body;
}

/** "22850 CE 10 Nov 2026" */
function contract(leg: StrategyLeg): string {
  return `${leg.strike} ${leg.type} ${formatExpiryDate(leg.expiryIso)}`;
}

/** The platform's names: Intraday (MIS) and Overnight (NRML). */
const PRODUCT_LABEL: Record<Product, string> = { I: 'Intraday', M: 'Overnight' };

/** Market orders are sent the way the platform order window sends them: buys with market price protection, sells plain. */
const MARKET_HINT = 'Market order: fills at the best available price. Buys get price protection; sells go at the market price.';
/** The (i) next to a market buy's protection box (wording of the platform order window's margin note). */
export const PROTECTION_TIP = 'Market orders fill at the best price available. Price protection stops your buy order from filling more than '
  + 'this % above the live price. An additional temporary margin will be required for placing a market order for options buying.';
const PROTECTION_RULE = 'Enter a whole number between 1 and 100';

function resultKey(id: string, r: LegResult): string {
  return `${id}|${r.status}|${r.status === 'placed' ? r.orderNo : r.status === 'rejected' || r.status === 'unconfirmed' ? r.reason : ''}`;
}

export type SummaryTone = 'ok' | 'wait' | 'warn' | 'bad';

/**
 * The run in one line. Filled: placed and filled. Open: placed and not final (or its status not known yet). Failed:
 * rejected, not sent, or cancelled (a partly filled then cancelled order counts as failed: the leg is incomplete).
 */
export function runSummary(legs: readonly StrategyLeg[]): { tone: SummaryTone; text: string } {
  let filled = 0;
  let open = 0;
  let failed = 0;
  let unknown = 0;
  let unconfirmed = 0;
  for (const l of legs) {
    const r = l.result;
    if (!r) continue;
    if (r.status === 'unconfirmed') unconfirmed++;
    if (r.status !== 'placed') failed++;
    else if (!r.orderNo) unknown++;
    else if (!r.order || r.order.phase === 'open' || r.order.phase === 'partial') open++;
    else if (r.order.phase === 'filled') filled++;
    else failed++;
  }
  const total = filled + open + failed + unknown;
  const legsWord = (n: number): string => `${n} leg${n === 1 ? '' : 's'}`;
  if (total === 0) return { tone: 'wait', text: '' };
  // Comes first: "No order went through" would be wrong when an order may exist.
  if (unconfirmed > 0) {
    return { tone: 'bad', text: 'An order got no reply and may have gone through. Check the order book before placing anything again.' };
  }
  if (failed === total) return { tone: 'bad', text: 'No order went through. Retry the failed legs or go back to edit them.' };
  if (failed > 0) {
    return {
      tone: 'warn',
      text: `Incomplete position: ${filled} of ${legsWord(total)} filled. Cancel the open orders or retry the failed legs.`,
    };
  }
  if (open > 0) return { tone: 'wait', text: `Waiting for ${open} of ${total} order${total === 1 ? '' : 's'} to fill…` };
  if (unknown > 0) return { tone: 'wait', text: 'Orders placed. Check the order book for fills.' };
  return { tone: 'ok', text: `All ${legsWord(total)} filled.` };
}

/**
 * The "Build your strategy" pop-up: one editable row per leg, the margin / premium summary, the action row,
 * an in-panel confirm step and per-leg results. Pure view: every change goes out as an output.
 */
@Component({
  selector: 'oc-strategy-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './strategy-panel.component.html',
  styleUrl: './strategy-panel.component.scss',
  host: { '(keydown.escape)': 'collapse.emit()' },
})
export class StrategyPanelComponent {
  readonly sym = input.required<string>();
  readonly strategy = input.required<Strategy>();
  /** Live prices by feed key ("EXCH|token"). */
  readonly live = input<ReadonlyMap<string, number>>(new Map());
  readonly margin = input<MarginState>({ status: 'empty' });
  readonly expiries = input<Expiry[]>([]);
  /** Strike options for a leg's expiry and type; `ready` is false while they load. */
  readonly pickerFor = input<(leg: StrategyLeg) => { strikes: number[]; ready: boolean }>(() => ({ strikes: [], ready: false }));
  readonly marketOpen = input(false);
  readonly placing = input(false);
  /** Cancel open orders is in progress. */
  readonly cancelling = input(false);
  /** MCX orders may be sent (off until Kambala confirms how MCX order quantity is sent). */
  readonly mcxOrders = input(false);

  readonly edit = output<{ id: string; edit: LegEdit }>();
  readonly remove = output<string>();
  readonly clearAll = output<void>();
  readonly swap = output<LegSwap>();
  readonly lotMultiplier = output<number>();
  readonly product = output<Product>();
  readonly resetPrices = output<void>();
  /** "All legs: Limit / Market". */
  readonly priceTypeAll = output<'LMT' | 'MKT'>();
  readonly retryMargin = output<void>();
  readonly saveToBasket = output<void>();
  /** Emitted from the confirm step only. */
  readonly execute = output<void>();
  readonly collapse = output<void>();
  /** Cancel every placed order that is still open or partly filled. */
  readonly cancelOpen = output<void>();
  /** Put the failed legs back into the strategy for another Execute all. */
  readonly retryFailed = output<void>();

  protected readonly contract = contract;
  protected readonly formatExpiryDate = formatExpiryDate;
  protected readonly productLabel = PRODUCT_LABEL;
  protected readonly products: Product[] = ['I', 'M'];
  protected readonly marketHint = MARKET_HINT;
  protected readonly protectionTip = PROTECTION_TIP;
  protected readonly hasProtection = hasProtection;
  protected readonly protectionRule = PROTECTION_RULE;
  /** Legs whose typed protection % broke the rule (shown under the box until a valid value is entered). */
  protected readonly badProtection = signal<ReadonlySet<string>>(new Set());

  /**
   * One key per run result (leg, status, order no. or reason). Order tracking (Open → Filled) keeps the key, so a
   * status update never pulls the user back to the results view.
   */
  private readonly results = computed(
    () => this.strategy().legs.flatMap((l) => (l.result ? [resultKey(l.id, l.result)] : [])),
    { equal: (a, b) => a.length === b.length && a.every((x, i) => x === b[i]) },
  );

  /** Switches to 'results' whenever a result appears that wasn't there before; otherwise keeps the user's view. */
  protected readonly view = linkedSignal<readonly string[], PanelView>({
    source: this.results,
    computation: (now, prev) => {
      const seen = prev?.source ?? [];
      if (now.some((r) => !seen.includes(r))) return 'results';
      return prev?.value ?? 'edit';
    },
  });

  /**
   * Set by Place so nothing can be sent or edited twice before `placing` arrives. Cleared when `placing` changes or
   * results arrive, so a page that sets `placing` on and off within one tick can't leave the panel locked.
   */
  private readonly requested = linkedSignal({ source: () => [this.placing(), this.results()] as const, computation: () => false });
  /** Orders are (about to be) in flight: every edit and Back is off. */
  protected readonly busy = computed(() => this.placing() || this.requested());

  /**
   * Row order: buys first, then sells, worked out when the pop-up opens or a leg is added or removed. A row never
   * moves while it is edited (flipping B ↔ S keeps it in place), so nothing jumps without the user seeing why.
   */
  private readonly rowOrder = linkedSignal<string, string[]>({
    source: () => this.strategy().legs.map((l) => l.id).sort().join('|'),
    computation: (_ids, prev) => {
      const legs = this.strategy().legs;
      const same = prev && prev.value.length === legs.length && legs.every((l) => prev.value.includes(l.id));
      return same ? prev.value : untracked(() => buysFirst(legs).map((l) => l.id));
    },
  });
  protected readonly legs = computed(() => {
    const byId = new Map(this.strategy().legs.map((l) => [l.id, l]));
    return this.rowOrder().flatMap((id) => byId.get(id) ?? []);
  });
  /** The order type every leg has, or null when they differ. */
  protected readonly allType = computed(() => {
    const types = new Set(this.legs().map((l) => l.priceType));
    return types.size === 1 ? [...types][0]! : null;
  });
  /** The legs Execute all sends, in the order it sends them: buys first (margin benefit), then sells. */
  protected readonly included = computed(() => buysFirst(this.legs().filter(isSendable)));
  /** Buys and sells are both being sent: the note under the table says buys go first. */
  protected readonly mixedSides = computed(() => {
    const inc = this.legs().filter(isSendable);
    return inc.some((l) => l.side === 'B') && inc.some((l) => l.side === 'S');
  });
  protected readonly withResult = computed(() => this.legs().filter((l) => l.result));
  /** Placed orders still open or partly filled (Cancel open orders). */
  protected readonly openCount = computed(() => this.legs().filter(isOpenOrder).length);
  /** Legs Retry failed legs would put back. */
  protected readonly retryCount = computed(() => this.legs().filter(isRetryable).length);
  /** The run in one line: all filled, waiting, incomplete position, or nothing went through. */
  protected readonly summary = computed(() => runSummary(this.withResult()));
  /**
   * An included leg has no price yet: a limit leg without a price (e.g. just moved to another expiry, before its first
   * tick), or a market buy without a live price (its protection limit is worked out from it). A market sell needs none.
   */
  protected readonly waitingForPrice = computed(() => {
    const live = this.live();
    return this.included().some((l) => (l.priceType === 'LMT' ? l.price <= 0 : hasProtection(l) && !((live.get(l.token) ?? 0) > 0)));
  });
  /** An included MCX leg while MCX orders are off: Execute all is off, the margin is to be confirmed. */
  protected readonly mcxBlocked = computed(() => !this.mcxOrders() && this.included().some((l) => l.exch === 'MCX'));
  protected readonly mcxOff = MCX_ORDERS_OFF;
  protected readonly resultText = resultText;
  /** Gates both Execute all and Place. */
  protected readonly cannotPlace = computed(
    () => this.busy() || !this.marketOpen() || this.included().length === 0 || this.waitingForPrice()
      || this.mcxBlocked() || this.included().some((l) => hasProtection(l) && this.badProtection().has(l.id)),
  );

  private readonly panel = viewChild.required<ElementRef<HTMLElement>>('panel');
  private readonly execBtn = viewChild<ElementRef<HTMLElement>>('execBtn');
  private readonly tip = viewChild<ElementRef<HTMLElement>>('tip');
  private readonly placeBtn = viewChild<ElementRef<HTMLElement>>('placeBtn');
  private readonly confirmBack = viewChild<ElementRef<HTMLElement>>('confirmBack');
  private readonly resultList = viewChild<ElementRef<HTMLElement>>('resultList');
  private shownView: PanelView | null = null;

  constructor() {
    // The @switch drops the focused button on a view change; move focus into the new view so Esc keeps working.
    afterRenderEffect(() => {
      const v = this.view();
      if (this.shownView !== null && v !== this.shownView) untracked(() => this.focusInto(v));
      this.shownView = v;
    });
  }

  /** Net premium in whole rupees: + receives, − pays. */
  protected readonly net = computed(() => Math.round(netPremium(this.strategy(), this.live())));
  protected readonly netText = computed(() => (this.net() > 0 ? `+ ${formatRupees(this.net())}` : formatRupees(this.net())));

  protected readonly marginText = computed(() => this.moneyOf('margin'));
  protected readonly hedgeText = computed(() => this.moneyOf('hedgeBenefit'));
  protected readonly hedgePositive = computed(() => {
    const m = this.margin();
    return m.status === 'ready' && Math.round(m.hedgeBenefit) > 0;
  });

  protected resultLine(r: LegResult): { label: string; cls: string; detail: string | null } {
    switch (r.status) {
      case 'placed': {
        const no = r.orderNo ? `#${r.orderNo}` : 'order no. unavailable';
        const o = r.order;
        if (!o || !r.orderNo) return { label: 'Placed', cls: 'ok', detail: no };
        const at = o.avgPrice !== null ? ` @ ₹${o.avgPrice.toFixed(2)}` : '';
        switch (o.phase) {
          case 'filled': return { label: 'Filled', cls: 'ok', detail: `${o.filledQty}${at} · ${no}` };
          case 'open': return { label: 'Open', cls: 'wait', detail: `waiting to fill · ${no}` };
          case 'partial': return { label: 'Partly filled', cls: 'wait', detail: `${o.filledQty}/${o.qty}${at} · ${no}` };
          case 'rejected': return { label: 'Rejected', cls: 'bad', detail: o.reason ?? null };
          default:
            return o.filledQty > 0
              ? { label: 'Partly filled', cls: 'bad', detail: `${o.filledQty}/${o.qty}${at}, rest cancelled · ${no}` }
              : { label: 'Cancelled', cls: 'bad', detail: no };
        }
      }
      case 'rejected': return { label: 'Rejected', cls: 'bad', detail: r.reason };
      case 'unconfirmed': return { label: 'Not confirmed', cls: 'bad', detail: r.reason };
      default: return { label: 'Not sent', cls: 'skip mu', detail: null };
    }
  }

  /**
   * Confirm-step badge: "LIMIT ₹152.30", "MARKET · won't buy above ₹157.60 (5% protection)" for a market buy
   * ("MARKET · 5% protection" before its first live price), or "MARKET" for a market sell.
   */
  protected orderTypeText(leg: StrategyLeg): string {
    if (leg.priceType !== 'MKT') return `LIMIT ₹${leg.price.toFixed(2)}`;
    if (!hasProtection(leg)) return 'MARKET';
    const p = this.protectionOf(leg);
    const px = this.capPrice(leg);
    return px > 0 ? `MARKET · won't buy above ₹${px.toFixed(2)} (${p}% protection)` : `MARKET · ${p}% protection`;
  }

  /** Shows the (i) note above its button (below when there is no room), kept inside the window. */
  protected showTip(e: Event): void {
    const tip = this.tip()?.nativeElement;
    const btn = e.currentTarget;
    if (!tip || !(btn instanceof HTMLElement) || typeof tip.showPopover !== 'function') return;
    if (!tip.matches(':popover-open')) tip.showPopover();
    const r = btn.getBoundingClientRect();
    const t = tip.getBoundingClientRect();
    const left = Math.min(Math.max(8, r.right + 8 - t.width), window.innerWidth - t.width - 8);
    const above = r.top - 6 - t.height;
    tip.style.left = `${left}px`;
    tip.style.top = `${above >= 8 ? above : r.bottom + 6}px`;
  }

  protected hideTip(): void {
    const tip = this.tip()?.nativeElement;
    if (tip && typeof tip.hidePopover === 'function' && tip.matches(':popover-open')) tip.hidePopover();
  }

  /** The highest price a market buy can fill at: the live price + its protection %, up to the tick (0 without one). */
  private capPrice(leg: StrategyLeg): number {
    return protectedPrice('B', this.live().get(leg.token) ?? 0, this.protectionOf(leg), leg.tickSize);
  }

  protected protectionOf(leg: StrategyLeg): number {
    return leg.protection ?? DEFAULT_PROTECTION;
  }

  /** − / + on the protection box. */
  protected stepProtection(leg: StrategyLeg, by: number): void {
    const next = this.protectionOf(leg) + by;
    if (!validProtection(next)) return;
    this.markProtection(leg.id, true);
    this.editLeg(leg, { protection: next });
  }

  /** A typed protection %: a whole number from 1 to 100, else the rule is shown and nothing is sent. */
  protected setProtection(leg: StrategyLeg, e: Event): void {
    if (this.busy()) return;
    const raw = (e.target as HTMLInputElement).value.trim();
    const n = Number(raw);
    const ok = /^\d+$/.test(raw) && validProtection(n);
    this.markProtection(leg.id, ok);
    if (ok) this.editLeg(leg, { protection: n });
  }

  private markProtection(id: string, ok: boolean): void {
    const cur = this.badProtection();
    if (ok === !cur.has(id)) return;
    const next = new Set(cur);
    if (ok) next.delete(id);
    else next.add(id);
    this.badProtection.set(next);
  }

  protected setType(leg: StrategyLeg, priceType: 'LMT' | 'MKT'): void {
    if (leg.priceType !== priceType) this.editLeg(leg, { priceType });
  }

  protected setTypeAll(priceType: 'LMT' | 'MKT'): void {
    if (this.busy()) return;
    this.view.set('edit');
    this.priceTypeAll.emit(priceType);
  }

  protected retry(): void {
    if (this.busy()) return;
    this.view.set('edit');
    this.retryFailed.emit();
  }

  protected plural(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? '' : 's'}`;
  }

  protected qty(leg: StrategyLeg): number {
    return legQty(leg, this.strategy().lotMultiplier);
  }

  /** Lots cell hover: "2 lots × 65 = 130" (lots × Lot ×, times the lot size). */
  protected lotsTitle(leg: StrategyLeg): string {
    return `${this.plural(leg.lots * this.strategy().lotMultiplier, 'lot')} × ${leg.lotSize} = ${this.qty(leg)}`;
  }

  protected expiryOptions(leg: StrategyLeg): string[] {
    const isos = this.expiries().map((e) => e.iso);
    return isos.includes(leg.expiryIso) ? isos : [leg.expiryIso, ...isos];
  }

  protected strikeOptions(leg: StrategyLeg, picker: { strikes: number[]; ready: boolean }): number[] {
    if (!picker.ready) return [leg.strike];
    return picker.strikes.includes(leg.strike) ? picker.strikes : [...picker.strikes, leg.strike].sort((a, b) => a - b);
  }

  protected editLeg(leg: StrategyLeg, edit: LegEdit): void {
    if (this.busy()) return;
    this.view.set('edit');
    this.edit.emit({ id: leg.id, edit });
  }

  protected removeLeg(leg: StrategyLeg): void {
    if (!this.busy()) this.remove.emit(leg.id);
  }

  protected clear(): void {
    if (!this.busy()) this.clearAll.emit();
  }

  protected reset(): void {
    if (!this.busy()) this.resetPrices.emit();
  }

  protected back(): void {
    if (!this.busy()) this.view.set('edit');
  }

  protected setPrice(leg: StrategyLeg, e: Event): void {
    if (this.busy()) return;
    const el = e.target as HTMLInputElement;
    const price = Number(el.value);
    if (el.value.trim() === '' || !Number.isFinite(price) || price <= 0) {
      el.value = leg.price.toFixed(2);
      return;
    }
    // Kambala rejects off-tick limit prices: round to the contract's tick (the store rounds again on update).
    const onTick = roundToTick(price, leg.tickSize);
    el.value = onTick.toFixed(2);
    this.editLeg(leg, { price: onTick });
  }

  protected swapLeg(leg: StrategyLeg, change: Partial<Omit<LegSwap, 'id'>>): void {
    if (this.busy()) return;
    this.view.set('edit');
    this.swap.emit({ id: leg.id, expiryIso: leg.expiryIso, strike: leg.strike, type: leg.type, ...change });
  }

  /**
   * Expiry / strike picks. The select is put back to the leg's value at once: it changes only when the leg does
   * (the page may refuse the swap, e.g. "Already in your strategy").
   */
  protected pickExpiry(leg: StrategyLeg, e: Event): void {
    const el = e.target as HTMLSelectElement;
    const expiryIso = el.value;
    el.value = leg.expiryIso;
    this.swapLeg(leg, { expiryIso });
  }

  protected pickStrike(leg: StrategyLeg, e: Event): void {
    const el = e.target as HTMLSelectElement;
    const strike = Number(el.value);
    el.value = String(leg.strike);
    this.swapLeg(leg, { strike });
  }

  protected setLotMultiplier(n: number): void {
    if (this.busy()) return;
    this.view.set('edit');
    this.lotMultiplier.emit(n);
  }

  protected setProduct(p: Product): void {
    if (this.busy()) return;
    this.view.set('edit');
    this.product.emit(p);
  }

  protected openConfirm(): void {
    if (!this.cannotPlace()) this.view.set('confirm');
  }

  protected place(): void {
    if (this.cannotPlace()) return;
    this.requested.set(true);
    this.execute.emit();
  }

  /** The view's main control when it can take focus, else the next fallback, else the panel itself. */
  private focusInto(v: PanelView): void {
    const order = v === 'edit' ? [this.execBtn] : v === 'confirm' ? [this.placeBtn, this.confirmBack] : [this.resultList];
    const target = order.map((ref) => ref()?.nativeElement).find((n) => n && !n.matches(':disabled'));
    (target ?? this.panel().nativeElement).focus();
  }

  private moneyOf(field: 'margin' | 'hedgeBenefit'): string {
    const m = this.margin();
    if (m.status === 'loading') return '…';
    if (m.status === 'ready') return formatRupees(m[field]);
    return '—';
  }
}
