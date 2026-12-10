import { expect, go, test } from './fixtures.ts';

/**
 * w8984 (the w8938 walk, phone): the Overview's header keeps its words apart and its switch off the screen's edge, and
 * the search page's hint reads in full rather than cut in the box.
 */
test("the Overview's header puts its summary on a line of its own on a phone, with the switch inset from the edge", async ({ authed: page }) => {
  await go(page, '#/overview');
  const head = page.locator('.overview > .page-head');
  const title = head.locator('.page-title');
  const sum = head.locator('.overview-sum');
  const mode = page.getByTestId('overview-mode');
  await expect(sum).toBeVisible();
  const [t, s, m] = [await title.boundingBox(), await sum.boundingBox(), await mode.boundingBox()];
  const width = page.viewportSize()!.width;
  if (width <= 860) {
    // Under the title, lined up with it, and the switch at least 8 px from the right edge.
    expect(s!.y).toBeGreaterThanOrEqual(t!.y + t!.height - 1);
    // Where its words start (the span itself spans the header's width, indented by its padding).
    const words = await sum.evaluate((el) => {
      const r = document.createRange();
      r.selectNodeContents(el);
      return r.getBoundingClientRect().x;
    });
    expect(Math.abs(words - t!.x)).toBeLessThanOrEqual(4);
    expect(width - (m!.x + m!.width)).toBeGreaterThanOrEqual(8);
  } else {
    // On a desktop it stays on the title's line, after it.
    expect(Math.abs(s!.y + s!.height / 2 - (t!.y + t!.height / 2))).toBeLessThanOrEqual(6);
    expect(s!.x).toBeGreaterThan(t!.x + t!.width);
  }
});

test("the search page's hint about quoted phrases reads in full until the first search", async ({ authed: page }) => {
  await go(page, '#/search');
  const box = page.locator('.search-input input');
  await expect(box).toHaveAttribute('placeholder', 'Search every transcript');
  // The placeholder fits its box: no cut words.
  expect(await box.evaluate((el: HTMLInputElement) => {
    const c = document.createElement('canvas').getContext('2d')!;
    const cs = getComputedStyle(el);
    c.font = `${cs.fontSize} ${cs.fontFamily}`;
    return c.measureText(el.placeholder).width <= el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  })).toBe(true);
  const hint = page.getByTestId('search-hint');
  await expect(hint).toHaveText(/put a phrase in "quotes" to keep its words together/);
  await box.fill('no-such-word-anywhere-w8984');
  await box.press('Enter');
  await expect(page.locator('.search-results')).toContainText('No matches');
  await expect(hint).toHaveCount(0);
});
