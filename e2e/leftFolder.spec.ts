import type { Page } from '@playwright/test';
import type { AppState } from '../shared/types.ts';
import { ALPHA, expect, sandboxHash, signIn, test } from './fixtures.ts';

// WebKit: the page's service worker would make its requests, past page.route.
test.use({ serviceWorkers: 'block' });

/** The app as it is, with one more folder on ALPHA's computer: the light folder a disconnected project left (w11573). */
async function withLeftFolder(page: Page) {
  const [mid, slot] = ALPHA.split('/');
  const add = (state: AppState) => {
    const m = state.machines?.find((x) => x.id === mid);
    if (!m) return;
    const like = m.sandboxes!.find((s) => s.id === slot)!;
    m.sandboxes = [...m.sandboxes!.filter((s) => s.id !== 'agent91'), { ...like, id: 'agent91', kind: 'light', sessionIds: [], otherPortal: true, leftBy: 'wingman', free: false }];
  };
  // As e2e/fleet.spec.ts: a saved copy of the state would bring a delta, which `add` cannot rewrite.
  await page.addInitScript(() => void indexedDB.deleteDatabase('ff-page'));
  await page.route(/\/api\/state(\?|$)/, async (route) => {
    const res = await route.fetch();
    const state = (await res.json()) as AppState;
    add(state);
    await route.fulfill({ response: res, json: state });
  });
  await page.routeWebSocket(/\/ws(\?|$)/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      const ev = JSON.parse(String(m)) as { type: string; state?: AppState };
      if (ev.type === 'machine') return; // It would carry the computer without the folder.
      if (ev.type === 'state') add(ev.state!);
      ws.send(JSON.stringify(ev));
    });
  });
  await signIn(page);
  return { mid: mid!, ref: `${mid}/agent91` };
}

test('a folder a disconnected project left says whose it was; deleting it asks first, and a refusal is shown', async ({ page }) => {
  const { mid, ref } = await withLeftFolder(page);
  const asked: string[] = [];
  await page.route('**/left-folders/*', (r) => {
    asked.push(`${r.request().method()} ${new URL(r.request().url()).pathname}`);
    return r.fulfill({ status: 409, json: { error: 'it holds work saved nowhere else' } });
  });
  await page.goto(`/${sandboxHash(ref)}`);
  const note = page.getByTestId('left-folder');
  await expect(note).toContainText('The project wingman left this folder');
  const free = note.getByRole('button', { name: 'Delete the folder' });
  page.once('dialog', (d) => void d.dismiss());
  await free.click();
  expect(asked).toEqual([]);
  page.once('dialog', (d) => void d.accept());
  await free.click();
  await expect(page.getByText('it holds work saved nowhere else')).toBeVisible();
  expect(asked).toEqual([`DELETE /api/machines/${mid}/left-folders/agent91`]);
});
