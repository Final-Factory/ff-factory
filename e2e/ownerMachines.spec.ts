import type { Page } from '@playwright/test';
import { expect, isMobile, openSidebar, signIn, test } from './fixtures.ts';

// w11546 (docs/multi-project.md §3.2): the admin's setting that lets a project's owner connect computers to their project.
// A service worker answers before page.route sees the request (WebKit).
test.use({ serviceWorkers: 'block' });

const ADMIN = 'boss';
const ADMIN_PASSWORD = 'e2e-password-975';

/** Stills for review, written only when TABS_SHOTS names a folder. */
async function still(page: Page, name: string) {
  const dir = process.env.TABS_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/owner-${name}-${isMobile(page) ? 'phone' : 'desktop'}.png`, animations: 'disabled' });
}

test('w11546: who connects computers is the admin\'s setting, off, and "their own" asks whose each computer is', async ({ page }) => {
  await signIn(page, ADMIN, ADMIN_PASSWORD);
  // The answer is a copy with the setting changed here, so the server's own stays off for the tests beside this one.
  let owners = { mode: 'off', owners: {} as Record<string, string | null> };
  await page.route('**/api/admin/people', async (r) => {
    const res = await r.fetch();
    const body = await res.json();
    expect(body.ownerMachines).toEqual({ mode: 'off', owners: {} });
    await r.fulfill({ response: res, json: { ...body, ownerMachines: owners } });
  });
  await page.route('**/api/admin/owner-machines', async (r) => {
    const b = r.request().postDataJSON() as typeof owners;
    owners = { mode: b.mode ?? owners.mode, owners: { ...owners.owners, ...b.owners } };
    await r.fulfill({ json: { ownerMachines: owners } });
  });
  await page.goto('/');
  await page.getByTestId('project-tab-wingman').click();
  await page.getByTestId('project-down-settings').click();
  const box = page.getByTestId('owner-machines-admin');
  const mode = box.getByLabel('Who connects computers to a project');
  await expect(mode).toHaveValue('off');
  await expect(box.getByLabel(/^Whose computer/)).toHaveCount(0);
  await box.scrollIntoViewIfNeeded();
  await still(page, 'admin-off');
  page.once('dialog', (d) => void d.accept());
  await mode.selectOption('own');
  await expect(box.getByLabel(/^Whose computer/).first()).toBeVisible();
  await box.scrollIntoViewIfNeeded();
  await still(page, 'admin-own');
});

test("w11546: an owner connects, changes and disconnects a computer in their project's settings, inside the room there is", async ({ authed: page }) => {
  // No cell runs here: Wingman's page is answered by the hub's own server, whose owner the tester is.
  await page.route('**/p/wingman/api/**', async (r) => r.fulfill({ response: await r.fetch({ url: r.request().url().replace('/p/wingman/api/', '/api/') }) }));
  await page.routeWebSocket(/\/p\/wingman\/ws/, (ws) => void ws.connectToServer());
  type Row = { id: string; name?: string; online: boolean; usable: boolean; share?: { cap: number; reserve: number }; room?: { slots: number; maxCap: number; maxReserve: number }; refusal?: string };
  const machines: Row[] = [
    { id: 'den-pc', name: 'Den PC', online: true, usable: true, room: { slots: 6, maxCap: 4, maxReserve: 1 } },
    { id: 'studio', name: 'Studio', online: true, usable: true, share: { cap: 2, reserve: 1 }, room: { slots: 6, maxCap: 6, maxReserve: 6 } },
    { id: 'laptop', online: false, usable: true, room: { slots: 2, maxCap: 2, maxReserve: 2 }, refusal: 'machine laptop is offline: its daemon takes an assignment over its link' },
    { id: 'busy', online: true, usable: true, room: { slots: 3, maxCap: 0, maxReserve: 0 }, refusal: 'every agent slot of busy is reserved for other projects' },
  ];
  let on = false;
  const sent: unknown[] = [];
  await page.route('**/api/admin/projects/wingman/machines', (r) => r.fulfill({ json: on ? { on, profile: 'light', machines } : { on, machines: [] } }));
  await page.route('**/api/admin/projects/wingman/machines/*', async (r) => {
    const m = machines.find((x) => r.request().url().endsWith(`/${x.id}`))!;
    const body = r.request().method() === 'PUT' ? (r.request().postDataJSON() as { cap: number; reserve: number }) : undefined;
    sent.push([r.request().method(), m.id, body]);
    if (body) m.share = { cap: body.cap, reserve: body.reserve };
    else delete m.share;
    await r.fulfill({ json: { project: { id: 'wingman', name: 'Wingman', machines: {} } } });
  });
  const open = async () => {
    await page.goto('/p/wingman/');
    await (await openSidebar(page)).getByRole('button', { name: 'Settings' }).click();
    await expect(page.getByTestId('pool-settings')).toBeVisible();
  };
  await open();
  await expect(page.getByTestId('owner-computers'), 'off: nothing is offered').toHaveCount(0);
  on = true;
  await open();
  const box = page.getByTestId('owner-computers');
  await box.scrollIntoViewIfNeeded();
  await expect(box.getByTestId('owner-computer-studio')).toContainText('up to 2 agents, 1 kept for this project');
  await box.getByLabel('Computer to connect').selectOption('den-pc');
  const cap = box.getByLabel('Most agents at once on Den PC');
  await cap.fill('9');
  await expect(cap).toHaveValue('4');
  await box.scrollIntoViewIfNeeded();
  await still(page, 'pick');
  await box.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(box.getByTestId('owner-computer-den-pc')).toContainText('up to 4 agents');
  await box.getByTestId('owner-computer-studio').getByRole('button', { name: 'Change' }).click();
  await box.getByLabel('Most agents at once on Studio').fill('3');
  await still(page, 'change');
  await box.getByRole('button', { name: 'Save' }).click();
  await expect(box.getByTestId('owner-computer-studio')).toContainText('up to 3 agents');
  page.once('dialog', (d) => void d.accept());
  await box.getByTestId('owner-computer-den-pc').getByRole('button', { name: 'Disconnect' }).click();
  await expect(box.getByTestId('owner-computer-den-pc')).toHaveCount(0);
  expect(sent).toEqual([
    ['PUT', 'den-pc', { cap: 4, reserve: 0, profile: 'light' }],
    ['PUT', 'studio', { cap: 3, reserve: 1, profile: 'light' }],
    ['DELETE', 'den-pc', undefined],
  ]);
});
