# Option chain: what the TradeSmart tech team still has to build or connect

The option chain itself works end to end with live Kambala data: the chain, Greeks and IV, search, MCX, and Build your
strategy, including margin, placing, tracking, cancelling and retrying orders. This list covers **everything that is
not done in the reference code**. Some of it hands off to TradeSmart's existing screens and services, which only
your team can reach. Some needs a backend answer, and some was deliberately left out.

Every item marked **(code)** has an `// INTEGRATION:` comment at that spot. `grep -rn "INTEGRATION:" src` lists them
all. Line numbers are in `reference-code/README.md` → *Integration points*.

In the standalone build these buttons do nothing with live data. In demo mode (`?feed=mock`) they show a status line
describing the hand-off, for example "Opens the order window: B NIFTY 02 Dec 25000 CE @ 123.45 · lot 65".

---

## 1. Buttons on the page that open TradeSmart screens (UI done, hand-off to build)

| # | Button / action | What the page passes | What your team builds | Code |
|---|---|---|---|---|
| 1 | **Add to Watchlist** (footer, ticked contracts) | One `{ token, exch, rawToken, tsym }` per contract | `WatchlistService.add(items)`, with the user choosing the watchlist as today | `onAddToWatchlist` |
| 2 | **Add to Basket** (footer, ticked contracts) | Same as above | `BasketService.add(items)`, with the user choosing the basket | `onAddToBasket` |
| 3 | **Save to basket** (Build your strategy) | One leg each: `{ exch, token, tsym, side, qty, price, priceType, product, mktProtection? }`. `qty` is in units; `price` is 0 for market; `mktProtection` is for market buys only. | `BasketService.add(items)` | `onSaveToBasket`, README S3 |
| 4 | **Hover Buy / Sell** on a chain row | `{ exch, rawToken, tsym, side, ltp, lotSize }` | Open TradeSmart's **order window**, pre-filled | `onTrade` |
| 5 | **Chart** icon on a contract | `{ exch, rawToken, tsym }` | Open TradeSmart's **Chart** view for that contract | `onContractAction` → `chart` |
| 6 | **Advanced chart** | Same | Open the **TradingView** Advanced Chart ("Go to Advanced Trader") | `advancedChart` |
| 7 | **"…" menu → Market Depth** | Same | Open the **Market Depth** panel | `marketDepth` |
| 8 | **"…" menu → Price Alert** | Same, plus `ltp` | Open the **Price Alert** window, pre-filled with the price | `priceAlert` |
| 9 | **"…" menu → Create GTT** | Same | Open the **GTT** window | `gtt` |
| 10 | **"…" menu → Create ATO** | Same | Open the **ATO** window | `ato` |
| 11 | **"…" menu → Add to watchlist / basket** (one contract) | Same | Same services as #1 and #2 | `watchlist`, `basket` |
| 12 | **Opening the option chain** from elsewhere | Underlying `{ exch, sym }`, optional expiry | Call `openOptionChain()` from: the chart page's "Option Chain" button, the watchlist row action, and the scrip context menu | `feature-shell/open-option-chain.ts` |

## 2. Login, session and hosting (replace the standalone parts)

The reference app has its own login (TradeSmart v2 OAuth through a local dev proxy). Inside TradeSmart's app, all of
this is replaced by your existing services.

| # | What | Your team's work | Code |
|---|---|---|---|
| 13 | **Session** (user id, account id, token, WebSocket URL) | Provide `NOREN_SESSION_CONFIG` as a getter from TradeSmart's auth service | `option-chain.providers.ts`, `kambala.types.ts` |
| 14 | **REST base URL** | Provide `KAMBALA_REST_BASE` (full path, e.g. `https://host/NorenWClientAPIv2`) | `option-chain.providers.ts` |
| 15 | **Signed-in user id** (preferences are saved per user) | Provide `OPTION_CHAIN_USER_ID` | `option-chain.providers.ts` |
| 16 | **Login page, OAuth callback, auth guard, dev proxy** | Remove them and use TradeSmart's login and guard. **Never ship `.env.local` or the Secret Key.** | `app.routes.ts`, `option-chain.guard.ts`, `proxy.conf.mjs` |
| 17 | **Session expired** mid-use | Run TradeSmart's re-login, refresh the session getter, then call `ChainFeedFacade.reconnect()` | `option-chain-page.component.ts`, `chain-feed.facade.ts` |
| 18 | **Hosting** | Host the `option-chain` route inside the Ionic shell. It opens in its own browser tab. | `app.config.ts` |
| 19 | **Theme** | Set `body[color-theme]`, or add `?theme=light\|dark` when opening the tab | `core/theme.service.ts` |
| 20 | **Two tabs log each other out** | Ask Kambala whether one token allows one session or WebSocket only. This matters if users open several chains. | — |

## 3. To confirm with Kambala or TradeSmart's backend

| # | Question | Code |
|---|---|---|
| 21 | Paths on the v2 base for **GetBasketMargin, PlaceOrder, SingleOrdHist, CancelOrder, ExchStatus**. The code calls `${base}/<Name>`. | `kambala-rest.client.ts`, README S1, S2, S7 |
| 22 | Does TradeSmart's socket send **`om` order updates**? If not, polling already covers it. | README S7 |
| 23 | The shape of Kambala's **subscription-limit error**, to show the "Partial chain" state | `noren-socket.service.ts` |
| 24 | How to **limit search to F&O underlyings** (stocks without options currently show "no options") | `option-chain-page.component.ts` |
| 25 | **SENSEX** BFO chain lookup and index token | `models.ts` |
| 26 | **MCX** `SearchScrip` `instname` values (`FUTCOM`, `OPTFUT`) | README M2 |

## 4. Not built: features or rules your team may want

| # | Gap | Today | Suggestion |
|---|---|---|---|
| 27 | **Intraday availability** | Intraday and Overnight are always offered | Check the account's enabled products (`prarr` from UserDetails) and hide Intraday when it isn't allowed (README S4) |
| 28 | **Freeze-quantity slicing** | A leg above the exchange freeze limit is rejected and shown as rejected | Split large orders, as the order window does, or warn before placing (README S6) |
| 29 | **After-market orders (AMO)** | Execute all is off while the market is closed | Add AMO if wanted |
| 30 | **GOLD / GOLDM premium scale** | The net premium ignores `prcftr` (GOLD shows 100× too small, GOLDM 10× too big) | Multiply by `prcftr`. Quantity and tick are already correct. |
| 31 | **MCX open interest "(In Lacs)"** | Shows about 0.01 for MCX | Check against live MCX numbers and scale or relabel |
| 32 | **"Read More" link** in the (i) note on market protection | No link | Add the URL of TradeSmart's market-protection help page |
| 33 | **Special sessions** (Muhurat trading, Saturday sessions) | Kambala's `ExchStatus` should cover them, but this hasn't been seen live | Verify on the next special session, or feed TradeSmart's market calendar |
| 34 | **MCX orders switch** | **On** (`MCX_ORDERS_ENABLED`) | Decide whether to keep it on for launch |
| 35 | **Strategy Builder** (payoff chart, P&L at expiry, breakevens) | Not built (planned as sub-project 2) | Separate project |
| 36 | **Volume Chg %** column | Not built: Kambala's feed has no previous-day volume | Needs a data source |
| 37 | **Mobile / tablet layout** | Desktop web only (a product decision) | Separate design if needed |

---

**Before launch, also run the webstage checklist in `docs/handover.md`** (checks A–K), Build your strategy first.
