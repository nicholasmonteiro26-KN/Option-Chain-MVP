# MCX Options Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A client can search a commodity (Crude Oil, Gold…) and open its MCX option chain, priced off each expiry's own future, with Build your strategy limited to view, margin and Save to basket.

**Architecture:** An MCX commodity is an `Underlying` with `exch: 'MCX'`, `foExch: 'MCX'` and a future's token. Each MCX `Expiry` carries the feed key of the future it settles on; the store's spot key follows the selected expiry, so switching expiry switches the spot subscription. Strategy guards (market orders, Execute all) generalise from BFO to MCX.

**Tech Stack:** Angular 22 (zoneless, signals, OnPush), Vitest, Playwright. All paths below are under `reference-code/` unless they start with `docs/`; feature paths are under `src/app/features/option-chain/`.

**Spec:** `docs/superpowers/specs/2026-11-13-mcx-options-design.md` (page: `docs/design/mcx-options-design.html`). Read `CLAUDE.md` first.

## Global Constraints

- Decisions M1–M5 of the spec hold: search finds all MCX commodities (no quick buttons); each expiry uses its own future; MCX Execute all is off; MCX market orders are off; MCX hours 09:00–23:30 IST (23:55 in US DST) — already in `isFoSessionOpen`.
- Copy, exactly: search kind `Commodity · MCX`; Execute note `MCX orders are not available yet`; margin note `to be confirmed`; market-off title `Market orders are not available on MCX. Use a limit price.`; no-options message `No options listed for <SYM>`.
- **Deviation from the spec, decided here:** the expiry → future match uses only the rule "first future whose expiry is on or after the option expiry, else the last future" (no `GetUnderlyingExchToken` call). MCX options expire a few days before their future, so the rule is exact in practice and needs no extra API call.
- Expiry instant: MCX options expire at the end of the MCX session; use 23:30 IST for MCX (`expiryInstantMs(iso, 'MCX')`), 15:30 IST for everything else (unchanged).
- Anything added to `KambalaRestClient` goes into `KambalaRestApi` and `MockKambalaRestClient` too. Never place MCX orders.
- `npx ng test --watch=false` stays green after every task; `npx ng build` builds.

## Review Focus

1. **An option expiry later than every listed future** (data gap): the chain still loads, using the last future; no crash. → Task 4 test.
2. **Switching MCX expiries quickly**: the header and ATM line end on the last-picked expiry's future, never an earlier one's. → Task 5 test.
3. **Account without MCX** (the MCX search call fails): NSE/BSE results still appear. → Task 3 test.
4. **A strategy with both an NFO and an MCX leg** (legs on different underlyings are separate strategies, but an MCX strategy left in storage reopens): Execute all stays off whenever any included leg is MCX. → Task 6 test.
5. **A commodity with no options**: a clear "No options listed for X", not the generic load-error banner. → Task 4 test.

---

### Task 1: Model and expiry time for MCX

**Files:**
- Modify: `data-access/models.ts`, `src/libs/option-analytics/time.ts`, `src/libs/option-analytics/analyze.ts`, `analytics/analytics.bridge.ts`, `data-access/chain-feed.facade.ts` (`pruneExpired`), `data-access/instruments.service.ts` (`loadExpiries` expiry filter)
- Test: `src/libs/option-analytics/time.spec.ts`, `src/libs/option-analytics/analyze.spec.ts`

**Interfaces:**
- Produces:
  - `Underlying.exch: 'NSE' | 'BSE' | 'MCX'`, `Underlying.foExch: 'NFO' | 'BFO' | 'MCX'`; `isCommodity(u: Pick<Underlying, 'foExch'>): boolean` in `models.ts`.
  - `Expiry.underlyingKey?: string` (feed key of the future, `"MCX|<token>"`) and `Expiry.underlyingTsym?: string` (e.g. `CRUDEOIL19DEC26`). Absent for NFO/BFO.
  - `expiryInstantMs(isoDate: string, foExch?: string): number` — MCX → 23:30 IST, else 15:30 IST.
  - `ChainInput.foExch?: string`, passed by the bridge from the selected expiry and used by `analyze` for `expiryInstantMs`.

- [ ] **Step 1: Write the failing tests**
  - `time.spec.ts`: `expiryInstantMs('2026-12-16', 'MCX') === Date.parse('2026-12-16T23:30:00+05:30')`; `expiryInstantMs('2026-12-16')` and `(…, 'NFO')` still `…T15:30:00+05:30`; `dteLabel` unchanged for NFO.
  - `analyze.spec.ts` "an MCX chain expires at 23:30 IST": `sampleChain({ nowMs: Date.parse('2026-11-03T16:00:00+05:30') })` with `foExch: 'MCX'` is not expired (`res.T > 0`, IVs not `EXPIRED`); the same input without `foExch` is expired.
- [ ] **Step 2: Run** `npx ng test --watch=false --include=src/libs/option-analytics/**` — expect the new tests to fail.
- [ ] **Step 3: Implement** the Interfaces above; pass `e.foExch` at every `expiryInstantMs` call site listed in Files.
- [ ] **Step 4: Run** the full suite — all pass.
- [ ] **Step 5: Commit** `feat(mcx): MCX exchange in the model; MCX options expire at 23:30 IST`

### Task 2: Demo market with MCX commodities

**Files:**
- Modify: `data-access/testing/mock-market.ts`, `data-access/kambala/kambala.types.ts`
- Test: `data-access/testing/mock-market.spec.ts`

**Interfaces:**
- Consumes: Task 1 types.
- Produces:
  - `ScripSearchResult.instname?: string` (Kambala: `FUTCOM`, `OPTFUT`, `EQ`, `INDEX`…), filled by `KambalaRestClient.searchScrip` from `v.instname` and by the mock.
  - Mock commodities, `exch`/`foExch` `MCX`: CRUDEOIL (Crude Oil, spot 5410, step 50, lot 100), NATURALGAS (Natural Gas, 342, step 5, lot 1250), GOLD (Gold, 76800, step 100, lot 100), SILVER (Silver, 91200, step 250, lot 30). Monthly futures expiring on the 19th of the next three months; options expiring 3 days before each future.
  - `search('CRU')` returns FUTCOM rows `CRUDEOIL19DEC26` (one per future) and OPTFUT rows; `linkedScrips('MCX', <future token>)` returns `fut[]` (with `exd`) and `opt_exp[]`; every future feed key seeds and ticks; option prices use their expiry's future as F.

- [ ] **Step 1: Write the failing tests** in `mock-market.spec.ts` (`describe('MCX commodities')`): search 'CRU' has `instname: 'FUTCOM'` rows for 3 CRUDEOIL futures; `linkedScrips` for the first future token returns 3 `fut` and 3 `opt_exp`, each option `exd` 3 days before a future's; `seed('MCX|<future token>')` has `lp` near 5410; an option chain for the December expiry has strikes around the December future, `ls: '100'`, `exch: 'MCX'`.
- [ ] **Step 2: Run** `npx ng test --watch=false --include=src/app/features/option-chain/data-access/testing/**` — fails.
- [ ] **Step 3: Implement** in `mock-market.ts` (follow the existing `UnderlyingDef` / token-grid pattern; a future's price = anchor × e^{r·T_future}).
- [ ] **Step 4: Run** full suite — pass (existing mock tests unchanged).
- [ ] **Step 5: Commit** `feat(mcx): demo market commodities with futures and options`

### Task 3: Search finds MCX commodities

**Files:**
- Modify: `feature-shell/option-chain-page.component.ts` (`onSearch`, `searchRowToUnderlying`, `FO_EXCH_RANK`, `resolveUnderlying`), `ui/underlying-bar/underlying-bar.component.ts` (kind label)
- Test: `feature-shell/option-chain-page.component.spec.ts`, `ui/underlying-bar/underlying-bar.component.spec.ts`

**Interfaces:**
- Consumes: `ScripSearchResult.instname`, mock MCX rows (Task 2).
- Produces: `searchRowToUnderlying(r)` maps an MCX `FUTCOM` row to `{ sym: <commodity>, exch: 'MCX', foExch: 'MCX', token: r.token, name: r.name, isIndex: false }` (commodity = tsym before its `DDMMMYY` date); MCX `OPTFUT` rows are ignored; `onSearch` keeps one result per commodity (the first future returned). `FO_EXCH_RANK`: NFO 0, BFO 1, MCX 2. `?underlying=MCX:CRUDEOIL` resolves through search.

- [ ] **Step 1: Write the failing tests**
  - Page: search 'CRU' (mock) lists one option whose `.kind` reads `Commodity · MCX` and `.nm b` reads `CRUDEOIL`; a search returning NSE, BSE and MCX rows lists them NFO, BFO, MCX.
  - Page (Review Focus 3): `searchScrip` rejecting for `exch: 'MCX'` (spy) still lists the NSE results.
  - Page: `?underlying=MCX:CRUDEOIL` opens CRUDEOIL.
  - Bar: an MCX result shows `Commodity · MCX`; index and stock labels unchanged.
- [ ] **Step 2: Run** those spec files — fail.
- [ ] **Step 3: Implement.** `onSearch` runs `searchScrip(q)` and `searchScrip(q, 'MCX')` in parallel (`Promise.allSettled`; an MCX failure gives no MCX rows, a session expiry is still handled). Add the optional `exch` parameter to `searchScrip` in the client, `KambalaRestApi` and the mock.
- [ ] **Step 4: Run** full suite — pass.
- [ ] **Step 5: Commit** `feat(mcx): search lists MCX commodities after NSE and BSE`

### Task 4: MCX expiries matched to their futures

**Files:**
- Modify: `data-access/instruments.service.ts` (`loadExpiries`), `data-access/chain-feed.facade.ts` (empty-expiry handling), `ui/status-banner/status-banner.component.ts`
- Test: `data-access/instruments.service.spec.ts`, `feature-shell/option-chain-page.component.spec.ts`

**Interfaces:**
- Consumes: `LinkedScripsResponse.fut`, `Expiry.underlyingKey/underlyingTsym` (Task 1).
- Produces: for MCX, every `Expiry` has `underlyingKey = "MCX|" + fut.token` and `underlyingTsym = fut.tsym` of the first future with `parseExd(fut.exd) >= expiry.iso`, else the last future. New `BannerKind` `'no-options'` with text `No options listed for <SYM>`, shown when `loadExpiries` returns none.

- [ ] **Step 1: Write the failing tests**
  - Service: linked scrips with futures 19-DEC / 19-JAN / 19-FEB and options 16-DEC / 16-JAN / 16-FEB map to their own month's future; an option 25-FEB (Review Focus 1) maps to the last future (19-FEB); NFO expiries have no `underlyingKey`.
  - Page (Review Focus 5): a commodity whose linked scrips have no `opt_exp` shows the banner `No options listed for CRUDEOILM` and no error banner.
- [ ] **Step 2: Run** — fail.
- [ ] **Step 3: Implement** the mapping in `loadExpiries` (MCX only) and the `no-options` state (store `loadState 'no-options'` or equivalent; the banner reads it).
- [ ] **Step 4: Run** full suite — pass.
- [ ] **Step 5: Commit** `feat(mcx): each MCX expiry knows its future; clear message when a commodity has no options`

### Task 5: The chain follows the selected expiry's future

**Files:**
- Modify: `data-access/option-chain.store.ts` (spot key), `data-access/chain-feed.facade.ts` (`prepareSelect`, `selectExpiry`), `feature-shell/option-chain-page.component.ts` + `.html` (header label), `ui/underlying-bar/underlying-bar.component.ts`
- Test: `data-access/chain-feed.facade.spec.ts`, `feature-shell/option-chain-page.component.spec.ts`

**Interfaces:**
- Consumes: `Expiry.underlyingKey/underlyingTsym`.
- Produces:
  - `OptionChainStore.spotKey: Signal<string | null>` = selected (or pending) expiry's `underlyingKey` when set, else `underlyingKey(underlying)`; `applyTicks` and `primeSpotFromCache` use it.
  - Facade: for MCX, `prepareSelect` subscribes the target expiry's future (not `underlyingKey(u)`) before `waitForSpot`; `selectExpiry(iso)` whose future differs from the subscribed one unsubscribes the old future, clears spot, subscribes the new, waits for its first tick, then loads the chain (the existing `requestId` guard drops superseded loads).
  - Underlying bar input `spotLabel: string | null` (e.g. `DEC FUT`, from `underlyingTsym`'s month), shown after the exchange tag; null for NFO/BFO.

- [ ] **Step 1: Write the failing tests**
  - Facade: selecting CRUDEOIL subscribes the December future key, `store.spot()` is the December future's price; `selectExpiry(<January>)` unsubscribes December, subscribes January, spot becomes January's.
  - Page (Review Focus 2): pick January then February at once; when settled the header reads `FEB FUT` and `store.spot()` is February's future price; the chain is February's.
  - Page: header shows `CRUDEOIL`, tag `MCX`, `DEC FUT`; NIFTY shows no futures label.
- [ ] **Step 2: Run** — fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** full suite — pass. Also open `/option-chain?underlying=MCX:CRUDEOIL&feed=mock` in `ng serve` and switch expiries: header price and ATM line move with the future.
- [ ] **Step 5: Commit** `feat(mcx): spot, ATM and analytics follow the selected expiry's future`

### Task 6: Build your strategy limits for MCX

**Files:**
- Modify: `strategy/strategy.models.ts`, `strategy/execute-strategy.ts`, `strategy/strategy.store.ts` (`setPriceTypeAll`), `ui/strategy-panel/strategy-panel.component.ts` + `.html`, `feature-shell/option-chain.providers.ts`, `feature-shell/option-chain-page.component.ts` (status text for All legs: Market)
- Test: `strategy/execute-strategy.spec.ts`, `ui/strategy-panel/strategy-panel.component.spec.ts`, `strategy/strategy.store.spec.ts`

**Interfaces:**
- Produces:
  - `marketBlockedReason(exch: string): string | null` in `strategy.models.ts` — BFO → existing `BFO_MKT`, MCX → `Market orders are not available on MCX. Use a limit price.`, else null. Replaces `isBfoMarket` uses (`isMarketBlocked(leg)` = priceType MKT and a reason exists).
  - `MCX_ORDERS_ENABLED = new InjectionToken<boolean>` (default `false`, provided in `option-chain.providers.ts` with an `// INTEGRATION:` comment: turn on once Kambala confirms MCX quantity units).
  - `executeStrategy` refuses MCX legs when disabled (result `not-sent` for every leg, nothing placed) — defence in depth.
  - Panel input `mcxOrders = input(false)`: with any included MCX leg and `!mcxOrders()`, Execute all is off with the note `MCX orders are not available yet`, and the margin value shows the note `to be confirmed`. Market button on MCX legs is disabled with the title above.

- [ ] **Step 1: Write the failing tests**
  - Panel: an MCX leg's Market is disabled with the exact title; Execute all off with `MCX orders are not available yet`; margin shows `to be confirmed`; Save to basket enabled; with `mcxOrders` true, Execute all on and no notes.
  - Panel (Review Focus 4): legs NFO + MCX included → Execute all off.
  - `executeStrategy`: a strategy containing an MCX leg and `mcxEnabled: false` places nothing.
  - Store: `setPriceTypeAll('MKT')` leaves MCX legs limit and counts them.
- [ ] **Step 2: Run** — fail.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** full suite — pass.
- [ ] **Step 5: Commit** `feat(mcx): strategy pop-up limits for MCX legs (no market, no Execute until confirmed)`

### Task 7: Docs, README integration rows, e2e

**Files:**
- Modify: `README.md` (folder map; Integration table: MCX quantity units / `MCX_ORDERS_ENABLED`, `instname` in search, MCX `mkt_protection`), `../CLAUDE.md` and `../AGENTS.md` (decisions: MCX in search; remove MCX from "pending"), `../docs/developer-guide.md` (MCX section), `e2e/option-chain.spec.ts`
- Test: `e2e/option-chain.spec.ts`

- [ ] **Step 1: Write the e2e test** `MCX: search CRUDEOIL opens its chain on its future`: open NIFTY mock, search `CRU`, Enter → URL has `underlying=MCX:CRUDEOIL`, header shows `DEC FUT`, 16 rows; pick the second expiry → header shows the next month's `FUT`.
- [ ] **Step 2: Run** `npx playwright test --project chromium` — the new test passes (Tasks 1–6 built the feature); if it fails, fix the cause in the owning task's code, not in the test.
- [ ] **Step 3: Update the docs** listed above.
- [ ] **Step 4: Run** `npx ng test --watch=false`, `npx ng build`, `npx playwright test --project chromium` — all pass.
- [ ] **Step 5: Commit** `docs(mcx): integration points, guides and e2e for MCX options`
