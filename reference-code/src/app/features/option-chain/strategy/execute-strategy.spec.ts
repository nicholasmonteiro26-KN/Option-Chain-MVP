import { KambalaError, OrderLeg } from '../data-access/kambala/kambala.types';
import { executeStrategy, NO_LIVE_PRICE, UNCONFIRMED } from './execute-strategy';
import { LegResult, Strategy, StrategyLeg } from './strategy.models';

const leg = (id: string, side: 'B' | 'S', over: Partial<StrategyLeg> = {}): StrategyLeg => ({
  id, side, lots: 1, priceType: 'LMT', price: 100, included: true,
  token: `NFO|${id}`, tsym: `SYM-${id}`, exch: 'NFO', expiryIso: '2026-11-25', strike: 23000, type: 'CE', lotSize: 65,
  ...over,
});

const strat = (legs: StrategyLeg[]): Strategy => ({ legs, lotMultiplier: 2, product: 'M' });
const live = new Map<string, number>();

describe('executeStrategy', () => {
  it('places buys before sells, keeping listed order within each group', async () => {
    const seen: string[] = [];
    const s = strat([leg('S1', 'S'), leg('B1', 'B'), leg('S2', 'S'), leg('B2', 'B')]);
    const res = await executeStrategy(s, live, async (o: OrderLeg) => {
      seen.push(o.tsym);
      return `ord-${o.tsym}`;
    });
    expect(seen).toEqual(['SYM-B1', 'SYM-B2', 'SYM-S1', 'SYM-S2']);
    expect(res.get('S1')).toEqual({ status: 'placed', orderNo: 'ord-SYM-S1' });
    expect(res.size).toBe(4);
  });

  it('never re-sends a leg already placed, even if it is included', async () => {
    const sent: string[] = [];
    const s = strat([leg('B1', 'B', { result: { status: 'placed', orderNo: 'old' } }), leg('S1', 'S')]);
    const res = await executeStrategy(s, live, async (o) => { sent.push(o.tsym); return 'n2'; });
    expect(sent).toEqual(['SYM-S1']);
    expect(res.has('B1')).toBe(false);
  });

  it('a BFO market order goes out as a protected limit order', async () => {
    const sent: OrderLeg[] = [];
    const s = strat([leg('B1', 'B', { exch: 'BFO', token: 'BFO|B1', priceType: 'MKT', protection: 5 })]);
    const res = await executeStrategy(s, new Map([['BFO|B1', 200]]), async (o) => { sent.push(o); return 'n'; });
    expect(sent[0]).toMatchObject({ exch: 'BFO', prctyp: 'LMT', prc: 210, mktProtection: 5 });
    expect(res.get('B1')).toEqual({ status: 'placed', orderNo: 'n' });
  });

  it('a market leg with no live price is not sent: rejected with a reason, the rest not-sent', async () => {
    const sent: string[] = [];
    const s = strat([leg('B1', 'B', { priceType: 'MKT' }), leg('S1', 'S')]);
    const res = await executeStrategy(s, live, async (o) => { sent.push(o.tsym); return 'n'; });
    expect(sent).toEqual([]);
    expect(res.get('B1')).toEqual({ status: 'rejected', reason: 'No live price for this market order yet. Try again in a moment.' });
    expect(res.get('S1')).toEqual({ status: 'not-sent' });
  });

  it('an order number that is missing comes back as an empty string, never undefined', async () => {
    const res = await executeStrategy(strat([leg('B1', 'B')]), live, async () => undefined as unknown as string);
    expect(res.get('B1')).toEqual({ status: 'placed', orderNo: '' });
  });

  it('once cancelled (page gone), sends no further leg: the rest not-sent', async () => {
    let cancelled = false;
    const sent: string[] = [];
    const s = strat([leg('S1', 'S'), leg('B1', 'B'), leg('B2', 'B')]);
    const res = await executeStrategy(s, live, async (o: OrderLeg) => {
      sent.push(o.tsym);
      cancelled = true; // e.g. the page is destroyed while this order is in flight
      return 'n1';
    }, undefined, () => cancelled);
    expect(sent).toEqual(['SYM-B1']);
    expect(res.get('B1')).toEqual({ status: 'placed', orderNo: 'n1' });
    expect(res.get('B2')).toEqual({ status: 'not-sent' });
    expect(res.get('S1')).toEqual({ status: 'not-sent' });
  });

  it('stops at the first rejection: that leg rejected with emsg, the rest not-sent, earlier ones placed', async () => {
    const s = strat([leg('S1', 'S'), leg('B1', 'B'), leg('B2', 'B'), leg('S2', 'S')]);
    const place = jasmineOrVitestFn(async (o: OrderLeg) => {
      if (o.tsym === 'SYM-B2') throw new KambalaError('Insufficient funds');
      return 'n1';
    });
    const res = await executeStrategy(s, live, place.fn);
    expect(res.get('B1')).toEqual({ status: 'placed', orderNo: 'n1' });
    expect(res.get('B2')).toEqual({ status: 'rejected', reason: 'Insufficient funds' });
    expect(res.get('S1')).toEqual({ status: 'not-sent' });
    expect(res.get('S2')).toEqual({ status: 'not-sent' });
    expect(place.calls).toBe(2);
  });

  it('no reply (network error, timeout): the leg is "unconfirmed" with a safe reason, and the run stops', async () => {
    const res = await executeStrategy(strat([leg('B1', 'B'), leg('S1', 'S')]), live, async () => {
      throw new Error('secret token abc');
    });
    expect(res.get('B1')).toEqual({ status: 'unconfirmed', reason: UNCONFIRMED });
    expect(UNCONFIRMED).toContain('may have gone through');
    expect(res.get('S1')).toEqual({ status: 'not-sent' });
  });

  it('a Kambala rejection (a definite answer) is still "rejected"', async () => {
    const res = await executeStrategy(strat([leg('B1', 'B')]), live, async () => { throw new KambalaError('RMS: margin'); });
    expect(res.get('B1')).toEqual({ status: 'rejected', reason: 'RMS: margin' });
  });

  it('excluded legs are not placed and get no result', async () => {
    const seen: string[] = [];
    const s = strat([leg('B1', 'B', { included: false }), leg('B2', 'B')]);
    const res = await executeStrategy(s, live, async (o) => {
      seen.push(o.tsym);
      return 'x';
    });
    expect(seen).toEqual(['SYM-B2']);
    expect(res.has('B1')).toBe(false);
    expect(res.size).toBe(1);
  });

  it('a market buy goes out as a limit at the live price + protection with mkt_protection; a market sell as plain MKT', async () => {
    const sent: OrderLeg[] = [];
    const s = strat([leg('B1', 'B', { priceType: 'MKT', price: 55, protection: 5 }), leg('S1', 'S', { priceType: 'MKT', protection: 10 })]);
    await executeStrategy(s, new Map([['NFO|B1', 150], ['NFO|S1', 80]]), async (o) => {
      sent.push(o);
      return 'x';
    });
    expect(sent[0]).toMatchObject({ prctyp: 'LMT', prc: 157.5, mktProtection: 5, qty: 130, prd: 'M', trantype: 'B' });
    expect(sent[1]).toMatchObject({ prctyp: 'MKT', prc: 0, trantype: 'S' });
    expect(sent[1]!.mktProtection).toBeUndefined();
  });

  it('a market sell needs no live price (it goes at the market price); a market buy without one is not sent', async () => {
    const sent: OrderLeg[] = [];
    const res = await executeStrategy(strat([leg('S1', 'S', { priceType: 'MKT' })]), new Map(), async (o) => { sent.push(o); return 's'; });
    expect(res.get('S1')).toEqual({ status: 'placed', orderNo: 's' });
    expect(sent[0]).toMatchObject({ prctyp: 'MKT', prc: 0 });
    const buy = await executeStrategy(strat([leg('B1', 'B', { priceType: 'MKT' })]), new Map(), async () => 'b');
    expect(buy.get('B1')).toEqual({ status: 'rejected', reason: NO_LIVE_PRICE });
  });

  it('a limit leg carries no mkt_protection', async () => {
    const sent: OrderLeg[] = [];
    await executeStrategy(strat([leg('B1', 'B')]), live, async (o) => { sent.push(o); return 'x'; });
    expect(sent[0]!.mktProtection).toBeUndefined();
  });

  it('onProgress is called after each leg with the results so far', async () => {
    const snaps: ReadonlyMap<string, LegResult>[] = [];
    const s = strat([leg('B1', 'B'), leg('B2', 'B')]);
    await executeStrategy(s, live, async () => 'x', (r) => snaps.push(new Map(r)));
    expect(snaps.length).toBe(2);
    expect([...snaps[0]!.keys()]).toEqual(['B1']);
    expect([...snaps[1]!.keys()]).toEqual(['B1', 'B2']);
  });
});

function jasmineOrVitestFn(impl: (o: OrderLeg) => Promise<string>) {
  const state = { calls: 0 };
  return {
    fn: (o: OrderLeg) => {
      state.calls++;
      return impl(o);
    },
    get calls() {
      return state.calls;
    },
  };
}

describe('executeStrategy: MCX', () => {
  const mcx = (id: string, side: 'B' | 'S', over: Partial<StrategyLeg> = {}) =>
    leg(id, side, { exch: 'MCX', token: `MCX|${id}`, ...over });

  it('places nothing while MCX orders are off: every leg is not-sent', async () => {
    const sent: string[] = [];
    const s = strat([leg('B1', 'B'), mcx('S1', 'S')]);
    const res = await executeStrategy(s, live, async (o) => { sent.push(o.tsym); return 'n'; });
    expect(sent).toEqual([]);
    expect([...res.values()]).toEqual([{ status: 'not-sent' }, { status: 'not-sent' }]);
  });

  it('with MCX orders on, an MCX limit leg is sent; an MCX market buy goes out as a protected limit, a sell as MKT', async () => {
    const sent: OrderLeg[] = [];
    await executeStrategy(strat([mcx('B1', 'B')]), live, async (o) => { sent.push(o); return 'n'; }, undefined, undefined, true);
    expect(sent.map((o) => o.tsym)).toEqual(['SYM-B1']);
    const mkt = await executeStrategy(
      strat([mcx('B2', 'B', { priceType: 'MKT', protection: 5 }), mcx('S2', 'S', { priceType: 'MKT', protection: 5 })]),
      new Map([['MCX|B2', 200], ['MCX|S2', 200]]), async (o) => { sent.push(o); return 'm'; }, undefined, undefined, true,
    );
    expect(mkt.get('B2')).toEqual({ status: 'placed', orderNo: 'm' });
    expect(sent[1]).toMatchObject({ exch: 'MCX', prctyp: 'LMT', prc: 210, mktProtection: 5, trantype: 'B' });
    expect(sent[2]).toMatchObject({ exch: 'MCX', prctyp: 'MKT', prc: 0, trantype: 'S' });
  });
});
