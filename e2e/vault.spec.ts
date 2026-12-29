import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { request as pwRequest } from '@playwright/test';
import { expect, openPortalSettings, test, uniq } from './fixtures.ts';
import type { VaultView } from '../shared/types.ts';

/**
 * The token vault (docs/vault.md, w512): an owner adds a secret in the settings sheet, sees its fingerprint and last four
 * characters only, and removes it; a member cannot reach the vault at all. The e2e server has a key (e2e/server.ts).
 */

test('vault: only an owner reaches it; a member gets 403', async ({ authed: page }) => {
  const r = await page.request.get('/api/vault');
  expect(r.ok()).toBeTruthy();
  expect(((await r.json()) as VaultView).status.key).toBe('loaded');
  const mate = await pwRequest.newContext({ baseURL: test.info().project.use.baseURL });
  await expect(async () => {
    const l = await mate.post('/api/login', { data: { username: 'teammate', password: 'e2e-teammate-456' } });
    expect(l.ok(), await l.text()).toBeTruthy();
  }).toPass({ intervals: [100, 200, 400, 800], timeout: 15_000 });
  for (const call of [mate.get('/api/vault'), mate.post('/api/vault', { data: { name: 'x', kind: 'env', env: 'X_TOKEN', value: 'abcdefgh', share: 'anyone' } }), mate.delete('/api/vault/x')]) {
    expect((await call).status()).toBe(403);
  }
  await mate.dispose();
});

test('vault: add a secret in the settings sheet; it shows only its last four, never comes back, and goes', async ({ authed: page }) => {
  const name = uniq('v').toLowerCase().replace(/[^a-z0-9-]/g, '');
  const value = randomBytes(18).toString('base64url');
  const vault = (await openPortalSettings(page)).getByTestId('vault');
  await expect(vault.getByTestId('vault-key')).toHaveText(/^Unlocked: the portal can hand out what is saved here/);
  await vault.getByRole('button', { name: 'Add a token' }).click();
  await vault.getByLabel('name').fill(name);
  await vault.getByLabel('kind').selectOption('env');
  await vault.getByLabel('variable').fill('FFE2E_TOKEN');
  await vault.getByLabel('share').selectOption('anyone');
  await vault.getByLabel('computers').fill('m3');
  await vault.getByLabel('value').fill(value);
  const added = page.waitForResponse((r) => r.url().endsWith('/api/vault') && r.request().method() === 'POST');
  await vault.getByRole('button', { name: 'Add', exact: true }).click();
  const res = await added;
  expect(res.ok(), await res.text()).toBeTruthy();
  expect(await res.text()).not.toContain(value);
  const row = vault.getByTestId(`vault-${name}`);
  await expect(row).toContainText(`…${value.slice(-4)}`);
  await expect(row).toContainText('FFE2E_TOKEN');
  await expect(row).toContainText("any run · for worker runs and the portal's own agents · on m3");
  // The row shows as soon as the list comes back; the add form (a controlled input, whose value attribute holds the
  // typed token) closes a tick later. page.content() read in between found the token (WebKit, 2026-10-09).
  await expect(vault.getByLabel('value')).toHaveCount(0);
  expect(await page.content()).not.toContain(value);
  expect(await (await page.request.get('/api/vault')).text()).not.toContain(value);

  await row.getByRole('button', { name: 'Remove' }).click();
  await row.getByRole('button', { name: /^Really remove\?/ }).click();
  await expect(row).toHaveCount(0);
});

test('vault (w785): a Claude token takes the account email at add time; it can be set, changed and cleared afterwards without the token; absent shows "email not recorded"', async ({ authed: page }) => {
  const name = `vault-e2e-${uniq('c').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`;
  const value = `sk-ant-oat01-${randomBytes(40).toString('base64url')}`;
  const vault = (await openPortalSettings(page)).getByTestId('vault');
  await vault.getByRole('button', { name: 'Add a token' }).click();
  await vault.getByLabel('name').fill(name);
  await vault.getByLabel('kind').selectOption('claude');
  await vault.getByLabel('share').selectOption('anyone');
  await vault.getByLabel('account email').fill('e2e.one@example.com');
  await vault.getByLabel('value').fill(value);
  const added = page.waitForResponse((r) => r.url().endsWith('/api/vault') && r.request().method() === 'POST');
  await vault.getByRole('button', { name: 'Add', exact: true }).click();
  expect((await added).ok()).toBeTruthy();
  const row = vault.getByTestId(`vault-${name}`);
  await expect(row.getByTestId(`vault-email-${name}`)).toHaveText('e2e.one@example.com');
  // changed afterwards through Grant: the same entry, no token typed again
  await row.getByRole('button', { name: 'Grant' }).click();
  await row.getByLabel('account email').fill('e2e.two@example.com');
  await row.getByRole('button', { name: 'Save' }).click();
  await expect(row.getByTestId(`vault-email-${name}`)).toHaveText('e2e.two@example.com');
  // cleared: nothing is invented
  await row.getByRole('button', { name: 'Grant' }).click();
  await row.getByLabel('account email').fill('');
  await row.getByRole('button', { name: 'Save' }).click();
  await expect(row.getByTestId(`vault-email-${name}`)).toHaveText('email not recorded');
  // a bad address is refused by the server and changes nothing
  const bad = await page.request.patch(`/api/vault/${name}`, { data: { email: 'not an address' } });
  expect(bad.status()).toBe(400);
  expect(await (await page.request.get('/api/vault')).text()).not.toContain(value);
  await row.getByRole('button', { name: 'Remove' }).click();
  await row.getByRole('button', { name: /^Really remove\?/ }).click();
  await expect(row).toHaveCount(0);
});

/** No run is on this machine: a turn another test starts meanwhile would use the token, and its use then reads "use not known" (w11813). */
const NO_RUNS = ['e2e-no-runs'];

test("vault (w11810): an account's owner limits what a project may use of it, and clears the limit", async ({ authed: page }, info) => {
  const name = `vault-e2e-${uniq('p').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`;
  const me = (await (await page.request.get('/api/me')).json()) as { username: string; userId?: string };
  const owner = me.userId ?? me.username;
  const add = await page.request.post('/api/vault', { data: { name, kind: 'claude', value: `sk-ant-oat01-${randomBytes(40).toString('base64url')}`, share: 'owner', owner, machines: NO_RUNS } });
  expect(add.ok(), await add.text()).toBeTruthy();
  try {
    let vault = (await openPortalSettings(page)).getByTestId('vault');
    const row = () => vault.getByTestId(`vault-limit-${name}-@main`);
    await expect(row()).toContainText('used 0%');
    await row().getByRole('spinbutton').fill('40');
    await row().getByRole('button', { name: 'Set' }).click();
    await expect(row().getByRole('button', { name: 'Clear' })).toBeVisible();
    await vault.getByTestId('vault-limits').scrollIntoViewIfNeeded();
    await info.attach('limits', { body: await vault.getByTestId('vault-limits').screenshot(), contentType: 'image/png' });
    await page.reload();
    vault = (await openPortalSettings(page)).getByTestId('vault');
    await expect(row().getByRole('spinbutton')).toHaveValue('40');
    await row().getByRole('button', { name: 'Clear' }).click();
    await expect(row().getByRole('button', { name: 'Clear' })).toHaveCount(0);
    await expect(row().getByRole('spinbutton')).toHaveValue('');
    expect((await page.request.put('/api/vault/project-limits', { data: { account: name, project: '@main', percent: 0 } })).status()).toBe(400);
  } finally {
    await page.request.delete(`/api/vault/${name}`);
  }
});

test("vault (w11813): the admin limits another owner's account; the owner sees who did, can clear it, and has no list of people", async ({ authed: page, browser }, info) => {
  const name = `vault-e2e-${uniq('q').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`;
  const me = (await (await page.request.get('/api/me')).json()) as { username: string; userId?: string };
  const owner = me.userId ?? me.username;
  const add = await page.request.post('/api/vault', { data: { name, kind: 'claude', value: `sk-ant-oat01-${randomBytes(40).toString('base64url')}`, share: 'owner', owner, machines: NO_RUNS } });
  expect(add.ok(), await add.text()).toBeTruthy();
  const boss = await browser.newContext({ baseURL: info.project.use.baseURL, viewport: page.viewportSize() });
  try {
    await expect(async () => {
      const l = await boss.request.post('/api/login', { data: { username: 'boss', password: 'e2e-password-975' } });
      expect(l.ok(), await l.text()).toBeTruthy();
    }).toPass({ intervals: [100, 200, 400, 800], timeout: 15_000 });
    const bossPage = await boss.newPage();
    await bossPage.goto('/');
    const vault = (await openPortalSettings(bossPage)).getByTestId('vault');
    await vault.getByTestId('vault-whose').getByRole('combobox').selectOption(owner);
    const row = vault.getByTestId(`vault-limit-${name}-@main`);
    await row.getByRole('spinbutton').fill('70');
    await row.getByRole('button', { name: 'Set' }).click();
    await expect(row).toContainText('set by Project Admin');
    await vault.getByTestId('vault-whose').scrollIntoViewIfNeeded();
    await info.attach('admin', { body: await bossPage.screenshot({ path: process.env.W11813_STILL }), contentType: 'image/png' });

    const own = (await openPortalSettings(page)).getByTestId('vault');
    await expect(own.getByTestId(`vault-limit-${name}-@main`)).toContainText('set by Project Admin');
    await expect(own.getByTestId('vault-whose')).toHaveCount(0);
    expect((await page.request.get('/api/vault/lending?person=boss')).status()).toBe(403);
    await own.getByTestId(`vault-limit-${name}-@main`).getByRole('button', { name: 'Clear' }).click();
    await expect(own.getByTestId(`vault-limit-${name}-@main`)).toContainText('cleared by');
  } finally {
    await boss.close();
    await page.request.delete(`/api/vault/${name}`);
  }
});

test('vault (w1519): a GitHub App goes in from the page, its .pem chosen as a file; the key never comes back, and its allowlist changes without it', async ({ authed: page }) => {
  const name = `app-e2e-${uniq('a').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`;
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const body = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  const vault = (await openPortalSettings(page)).getByTestId('vault');
  await vault.getByRole('button', { name: 'Add a token or GitHub App' }).click();
  await vault.getByLabel('name').fill(name);
  await vault.getByLabel('kind').selectOption('github-app');
  await vault.getByLabel('share').selectOption('anyone');
  await vault.getByLabel('app id').fill('123456');
  await vault.getByLabel('app owners').fill('Gherik1');
  // A file that is no key: the label names it, the server refuses it and says why, without quoting it.
  await vault.getByLabel('pem file').setInputFiles({ name: 'notes.pem', mimeType: 'application/x-pem-file', buffer: Buffer.from('not a key at all') });
  await expect(vault.getByText('notes.pem loaded')).toBeVisible();
  const refused = page.waitForResponse((r) => r.url().endsWith('/api/vault') && r.request().method() === 'POST');
  await vault.getByRole('button', { name: 'Add', exact: true }).click();
  const bad = await refused;
  expect(bad.status()).toBe(400);
  expect(await bad.text()).toContain('not a GitHub App private key');
  // The real key, as GitHub's "Generate a private key" downloads it.
  await vault.getByLabel('pem file').setInputFiles({ name: 'final-factory-mods.private-key.pem', mimeType: 'application/x-pem-file', buffer: Buffer.from(pem) });
  await expect(vault.getByText('final-factory-mods.private-key.pem loaded')).toBeVisible();
  const added = page.waitForResponse((r) => r.url().endsWith('/api/vault') && r.request().method() === 'POST');
  await vault.getByRole('button', { name: 'Add', exact: true }).click();
  const res = await added;
  expect(res.ok(), await res.text()).toBeTruthy();
  const row = vault.getByTestId(`vault-${name}`);
  await expect(row).toContainText(`…${body.slice(-4)}`);
  await expect(row.getByTestId(`vault-github-app-${name}`)).toContainText('App ID 123456; installations of Gherik1');
  await expect(vault.getByLabel('value')).toHaveCount(0);
  for (const text of [await page.content(), await (await page.request.get('/api/vault')).text()]) expect(text).not.toContain(body.slice(64, 128));
  // Grant: the allowlist and uninstall-others change on the page, the key untouched.
  await row.getByRole('button', { name: 'Grant' }).click();
  await row.getByLabel('app owners').fill('Gherik1, Other-Modder');
  await row.getByLabel('uninstall others').check();
  await row.getByRole('button', { name: 'Save' }).click();
  await expect(row.getByTestId(`vault-github-app-${name}`)).toContainText('installations of Gherik1, Other-Modder (uninstalls the others)');
  await expect(row).toContainText(`…${body.slice(-4)}`);
  // GitHub refuses the made-up App ID, so the app gets a banner once it has been checked: wait for that check where it runs.
  const banner = page.locator('.gbar', { hasText: name });
  await expect(banner).toBeVisible({ timeout: 15_000 }).catch(() => undefined);

  await row.getByRole('button', { name: 'Remove' }).click();
  await row.getByRole('button', { name: /^Really remove\?/ }).click();
  await expect(row).toHaveCount(0);
  // Its banner goes with it, not at the next 20-second refresh: left up, it covered the orchestrator's visual baseline in the
  // test that ran next (w1745, ff-factory #528's first CI run).
  await expect(banner).toHaveCount(0, { timeout: 5_000 });
});

test('vault (w9742): groups personal entries under People and shared/build entries under Global, and Add form lets user pick scope', async ({ authed: page }) => {
  const personalName = `gh-e2e-${uniq('p').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`;
  const steamName = `steam-e2e-${uniq('s').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`;
  const ghVal = `github_pat_${randomBytes(24).toString('base64url').replace(/[^A-Za-z0-9_]/g, 'a').slice(0, 34)}`;
  const steamVal = `steam-pw-${randomBytes(12).toString('base64url')}`;

  // Seed one personal non-standard GitHub entry and one global build/release entry owned by a person (like lothsahn-steam).
  const r1 = await page.request.post('/api/vault', { data: { name: personalName, kind: 'github', owner: 'tester', share: 'owner', roles: ['workers', 'standing'], machines: ['*'], value: ghVal } });
  expect(r1.ok(), await r1.text()).toBeTruthy();
  const r2 = await page.request.post('/api/vault', { data: { name: steamName, kind: 'env', env: 'FFSTEAM_PASSWORD', owner: 'tester', share: 'anyone', roles: ['releases'], machines: ['*'], value: steamVal } });
  expect(r2.ok(), await r2.text()).toBeTruthy();

  try {
    const vault = (await openPortalSettings(page)).getByTestId('vault');
    const personGroup = vault.getByTestId('vault-group-person-tester');
    const globalGroup = vault.getByTestId('vault-group-global');

    await expect(personGroup).toBeVisible();
    await expect(personGroup.getByTestId(`vault-${personalName}`)).toBeVisible();
    await expect(personGroup.getByTestId(`vault-scope-${personalName}`)).toHaveText(/^Personal · /);

    await expect(globalGroup).toBeVisible();
    await expect(globalGroup.getByTestId(`vault-${steamName}`)).toBeVisible();
    await expect(globalGroup.getByTestId(`vault-scope-${steamName}`)).toHaveText('Global');

    // Add form scope selector switches cleanly between Personal and Global and shows matching host path hint.
    await vault.getByRole('button', { name: 'Add a token or GitHub App' }).click();
    await vault.getByLabel('scope').selectOption('personal');
    await expect(vault.getByTestId('vault-add-scope-hint')).toContainText('people/');
    await vault.getByLabel('scope').selectOption('global');
    await expect(vault.getByTestId('vault-add-scope-hint')).toContainText('vault-extra/');
  } finally {
    await page.request.delete(`/api/vault/${personalName}`).catch(() => undefined);
    await page.request.delete(`/api/vault/${steamName}`).catch(() => undefined);
  }
});

test('vault (w10803): Grant editor exposes share (owner vs anyone) and Antigravity sign-in panel omits stale "No run uses it yet." copy', async ({ authed: page }) => {
  const name = `vault-share-${uniq('s').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8)}`;
  const value = `sk-ant-oat01-${randomBytes(40).toString('base64url')}`;
  const vault = (await openPortalSettings(page)).getByTestId('vault');

  // Add an owned Claude token defaulting to owner-only share.
  await vault.getByRole('button', { name: 'Add a token' }).click();
  await vault.getByLabel('name').fill(name);
  await vault.getByLabel('kind').selectOption('claude');
  await vault.getByLabel('owner').selectOption({ index: 1 });
  await vault.getByLabel('share').selectOption('owner');
  await vault.getByLabel('value').fill(value);
  const added = page.waitForResponse((r) => r.url().endsWith('/api/vault') && r.request().method() === 'POST');
  await vault.getByRole('button', { name: 'Add', exact: true }).click();
  expect((await added).ok()).toBeTruthy();

  const row = vault.getByTestId(`vault-${name}`);
  await expect(row).toContainText("'s own work only");

  // Toggle share to anyone via Grant editor.
  await row.getByRole('button', { name: 'Grant' }).click();
  await expect(row.getByLabel('share')).toHaveValue('owner');
  await row.getByLabel('share').selectOption('anyone');
  const updated = page.waitForResponse((r) => r.url().endsWith(`/api/vault/${name}`) && r.request().method() === 'PATCH');
  await row.getByRole('button', { name: 'Save' }).click();
  expect((await updated).ok()).toBeTruthy();
  await expect(row).toContainText('any run (');

  // Toggle share back to owner.
  await row.getByRole('button', { name: 'Grant' }).click();
  await expect(row.getByLabel('share')).toHaveValue('anyone');
  await row.getByLabel('share').selectOption('owner');
  await row.getByRole('button', { name: 'Save' }).click();
  await expect(row).toContainText("'s own work only");

  // Antigravity sign-in panel should not show the stale "No run uses it yet." copy.
  await vault.getByTestId('agy-signin-open').click();
  await expect(vault.getByTestId('agy-signin')).not.toContainText('No run uses it yet.');

  await row.getByRole('button', { name: 'Remove' }).click();
  await row.getByRole('button', { name: /^Really remove\?/ }).click();
  await expect(row).toHaveCount(0);
});
