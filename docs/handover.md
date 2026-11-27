# Option chain: hand-over to the TradeSmart tech team (27 Nov 2026)

This is the new option chain with **Build your strategy**, built on the Kambala (Noren) API as a reference Angular 22
app. You move it into TradeSmart's app and deploy it to webstage for testing.

## Start here

**What your team still has to build or connect** (watchlist, basket, order window, charts, Market Depth, alerts, GTT/ATO,
login, and more): see **`docs/tech-team-work.md`**.

1. **`reference-code/README.md`**: how to run, the folder map, and the **Integration points** table. That table lists
   everything TradeSmart must connect, and each item is marked `// INTEGRATION:` in the code:
   - the login session (`NOREN_SESSION_CONFIG`);
   - the Kambala REST base URL (`KAMBALA_REST_BASE`);
   - the user ID (`OPTION_CHAIN_USER_ID`);
   - Save to basket (`BasketService.add`);
   - Add to watchlist.
2. **`CLAUDE.md`**: the code rules, product decisions and pitfalls (short).
3. **`docs/developer-guide.md`**: the data flow and how to make common changes.

Run in `reference-code/`:
- `npm ci`
- `npx ng test --watch=false`: 770 unit tests, all passing.
- `npx playwright test`: 21 end-to-end tests, all passing.
- `npx ng build`

## Switches and behaviour to know before going live

| What | Current setting | Where |
|---|---|---|
| **MCX orders** | **On.** Quantity is sent in units (lots × lot size). Provide `false` to turn MCX orders off. | `MCX_ORDERS_ENABLED`, `feature-shell/option-chain.providers.ts` |
| **Market buy** | Limit order at live price + protection % with `mkt_protection` (default 5 %, or the order window's saved value), as on the order window | `toOrderLeg`, `strategy/strategy-margin.service.ts` |
| **Market sell** | Plain MKT, price 0, no protection, as on the order window (checked in its web bundle for NFO, BFO and MCX) | same |
| **IV / Greeks** | Always from the **last traded price**: it must have traded today while the market is open, and the last session's price is used while closed | `selectPrice`, `src/libs/option-analytics/iv.ts` |
| **Market open/closed** | Exchange hours, plus Kambala `ExchStatus` once a minute during hours, to catch holidays | `data-access/market-session.service.ts` |
| **No reply when placing** | The leg shows **Not confirmed** and is never resent automatically, because the order may exist. The trader checks the order book. | `executeStrategy`, `isRetryable` |
| **Demo mode** | `?feed=mock`: simulated prices and orders, dev builds only. A production build ignores it. | `option-chain.providers.ts` |

**Security:** the dev proxy (`proxy.conf.mjs`, `.env.local`) is only for the standalone app. Never ship `.env.local`
or the Secret Key to a browser. Inside TradeSmart's app, use your own authenticated session.

## Open items

1. **GOLD / GOLDM premium scale.** The net premium ignores `prcftr`: GOLD (100) shows 100× too small and GOLDM (0.1)
   shows 10× too big. Quantity and tick size are correct.
2. **MCX open interest "(In Lacs)"** shows about 0.01 for MCX. The scaling needs checking against live numbers.
3. **Two tabs log each other out.** This is likely Kambala allowing one session or WebSocket per token. Ask Kambala.
4. **"Read More" link** for the (i) note on market protection: the URL is still needed.
5. **ExchStatus on a real weekday holiday** has not been seen live yet.

## Webstage test checklist (Build your strategy first)

Use a test/UAT account, or 1 lot of a cheap far out-of-the-money option. Screen-record each check.

| # | Check | Expected |
|---|---|---|
| A | Market **sell** on NIFTY | Plain MKT in the order book, filled |
| B | Market **sell** on SENSEX and on an MCX option | Same as A |
| C | Market **buy** on an MCX option | LMT with protection, accepted |
| D | 2-leg spread (buy + sell), Execute all | Buy placed first. Margin shown ≈ margin blocked. Hedge benefit > 0. |
| E | Limit buy far from the price, then **Cancel open orders** | Cancelled in the order book and in the panel |
| F | Large limit order that partly fills | "Partly filled x/y". No Retry offered for that leg. |
| G | Buy-only strategy (2 buys) | Hedge benefit ₹0 |
| H | Refresh the page mid-run | Results stay. Open orders keep updating. Nothing is sent twice. |
| I | Turn the network off while pressing Place | "Not confirmed", no Retry, the summary says to check the order book |
| J | Greeks tab during market hours and after 15:30 | IV values do not jump at the close |
| K | SENSEX quantity (lot 20 now, 25 for 2027 expiries) and MCX quantity | The order book quantity matches lots × lot size |
