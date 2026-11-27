import { expect, Page, test } from '@playwright/test';

// Build your strategy, end to end in demo mode (simulated orders MOCK000001…; nothing reaches Kambala).
// Demo rules (MockKambalaRestClient): a limit order is Open on its first status check and Filled after; a market
// order fills at once; any order over 1800 units is rejected ("Quantity exceeds freeze limit").

const URL = '/option-chain?underlying=NSE:NIFTY&feed=mock';
const T = { timeout: 15000 };

const rows = (page: Page) => page.locator('table.oc tbody tr:not(.spot)');
const panel = (page: Page) => page.locator('oc-strategy-panel');
const results = (page: Page) => panel(page).locator('.results li');
const confirmLines = (page: Page) => panel(page).locator('.confirm li');
const summary = (page: Page) => page.getByTestId('run-summary');
const button = (page: Page, name: string | RegExp) => panel(page).getByRole('button', { name, exact: typeof name === 'string' });

test.beforeEach(async ({ page }) => {
  // Each test starts from default prefs and an empty strategy (cleared once per tab, so reloads keep their state).
  await page.addInitScript(() => {
    if (!sessionStorage.getItem('e2e-init')) {
      localStorage.clear();
      sessionStorage.clear();
      sessionStorage.setItem('e2e-init', '1');
    }
  });
  await page.goto(URL);
  await expect(rows(page)).toHaveCount(16, T);
});

/** Ticks the CE box on the given chain rows (each tick adds a Buy leg) and opens the pop-up. */
async function buildCalls(page: Page, ...rowIdx: number[]): Promise<void> {
  for (const i of rowIdx) {
    // The box shows ticked once the leg is added (it is bound to the strategy), so click and wait.
    const box = rows(page).nth(i).locator('input.cb.ce');
    await box.click();
    await expect(box).toBeChecked(T);
  }
  await page.getByRole('button', { name: /Build your strategy/i }).click();
  await expect(panel(page).locator('.pop')).toBeVisible(T);
  await expect(button(page, 'Execute all')).toBeEnabled(T);
}

/** The second leg becomes a 28-lot Sell: 28 × 65 = 1820 units, over the demo freeze limit, so it is rejected. */
async function makeOversizedSell(page: Page): Promise<void> {
  await panel(page).locator('button.bs').nth(1).click();
  const more = panel(page).getByRole('button', { name: /^More lots, / }).nth(1);
  for (let i = 0; i < 27; i++) await more.click();
  await expect(panel(page).getByLabel(/^Lots, /).nth(1)).toHaveText('28');
}

async function place(page: Page, orders: number): Promise<void> {
  await button(page, 'Execute all').click();
  await expect(confirmLines(page)).toHaveCount(orders, T);
  await button(page, `Place ${orders} order${orders === 1 ? '' : 's'}`).click();
  await expect(results(page)).toHaveCount(orders, T);
}

test('two limit buys: placed, followed while Open, then Filled', async ({ page }) => {
  await buildCalls(page, 3, 5);
  await place(page, 2);
  await expect(summary(page)).toHaveText('Waiting for 2 of 2 orders to fill…', T);
  for (const r of await results(page).all()) await expect(r).toContainText(/Open B .* #MOCK\d{6}/);
  await expect(summary(page)).toHaveText('All 2 legs filled.', T);
  for (const r of await results(page).all()) await expect(r).toContainText(/Filled B .* #MOCK\d{6}/);
  await expect(button(page, 'Cancel open orders')).toHaveCount(0);
});

test("a market buy shows its (i) note, is confirmed with its won't-buy-above price and fills at once", async ({ page }) => {
  await buildCalls(page, 3);
  await panel(page).getByRole('group', { name: /^Order type, / }).getByRole('button', { name: 'Market' }).click();
  await expect(panel(page).getByLabel(/^Market protection %, /)).toHaveValue('5');
  await expect(panel(page).locator('table')).not.toContainText("Won't buy above");
  const tip = page.locator('#prot-tip');
  await expect(tip).toBeHidden();
  await panel(page).getByRole('button', { name: /^About market protection, / }).hover();
  await expect(tip).toBeVisible();
  await expect(tip).toContainText('An additional temporary margin will be required');
  await page.mouse.move(0, 0);
  await expect(tip).toBeHidden();
  await button(page, 'Execute all').click();
  await expect(confirmLines(page)).toHaveCount(1, T);
  await expect(confirmLines(page).first()).toContainText(/MARKET · won't buy above ₹[\d.]+ \(5% protection\)/);
  await button(page, 'Place 1 order').click();
  await expect(results(page).first()).toContainText(/Filled B /, T);
});

test('Cancel open orders cancels both; Retry failed legs puts them back for another run', async ({ page }) => {
  await buildCalls(page, 3, 5);
  await place(page, 2);
  await button(page, 'Cancel open orders').click();
  for (const r of await results(page).all()) await expect(r).toContainText(/Cancelled B .* #MOCK\d{6}/, T);
  await expect(summary(page)).toContainText('No order went through');
  await button(page, 'Retry failed legs').click();
  await expect(results(page)).toHaveCount(0);
  await expect(button(page, 'Execute all')).toBeEnabled();
  await button(page, 'Execute all').click();
  await expect(confirmLines(page)).toHaveCount(2);
});

test('a rejected sell after a placed buy: the reason shows, and Retry failed legs sends only the sell', async ({ page }) => {
  await buildCalls(page, 3, 4);
  await makeOversizedSell(page);
  await place(page, 2);
  await expect(results(page).filter({ hasText: /^\s*\S+ B / })).toContainText(/(Open|Filled) B /, T);
  await expect(results(page).filter({ hasText: 'Quantity exceeds freeze limit' })).toHaveCount(1);

  await button(page, 'Retry failed legs').click();
  // Back to editing: the buy stays placed; only the sell is included again. Bring it under the limit.
  const fewer = panel(page).getByRole('button', { name: /^Fewer lots, / }).nth(1);
  for (let i = 0; i < 27; i++) await fewer.click();
  await button(page, 'Execute all').click();
  await expect(confirmLines(page)).toHaveCount(1, T);
  await expect(confirmLines(page).first()).toContainText(/^\s*SELL /);
  await button(page, 'Place 1 order').click();
  // The list shows every leg with a result: the earlier buy and the new sell.
  await expect(results(page).filter({ hasText: / S \d+ CE / })).toContainText(/(Open|Filled) S /, T);
});

test('a reload after a partial run keeps the results, so the placed buy is never sent again', async ({ page }) => {
  await buildCalls(page, 3, 4);
  await makeOversizedSell(page);
  await place(page, 2);
  await expect(results(page).filter({ hasText: 'Quantity exceeds freeze limit' })).toHaveCount(1, T);
  // Let the buy fill first: demo orders live in the page, so after a reload the demo can't report on them any more.
  await expect(results(page).filter({ hasText: /Filled B / })).toHaveCount(1, T);

  await page.reload();
  await expect(rows(page)).toHaveCount(16, T);
  if (!(await panel(page).locator('.pop').isVisible())) await page.getByRole('button', { name: /Build your strategy/i }).click();
  // The pop-up comes back on the last run's results, so the placed buy can't be mistaken for one never sent.
  await expect(summary(page)).toHaveText(/^Incomplete position: 1 of 2 legs filled\./, T);
  await expect(results(page).filter({ hasText: /Filled B .* #MOCK\d{6}/ })).toHaveCount(1);
  await expect(results(page).filter({ hasText: 'Quantity exceeds freeze limit' })).toHaveCount(1);

  await button(page, 'Retry failed legs').click();
  await expect(panel(page)).toContainText(/Filled #MOCK\d{6}/); // the buy's row still says so while editing
  const include = panel(page).getByRole('checkbox', { name: /^Include / });
  await expect(include.nth(0)).not.toBeChecked();
  await expect(include.nth(1)).toBeChecked();

  const fewer = panel(page).getByRole('button', { name: /^Fewer lots, / }).nth(1);
  for (let i = 0; i < 27; i++) await fewer.click();
  await button(page, 'Execute all').click();
  await expect(confirmLines(page)).toHaveCount(1, T);
  await expect(confirmLines(page).first()).toContainText(/^\s*SELL /);
});
