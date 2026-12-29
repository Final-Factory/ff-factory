// w10948 (docs/vault.md §2, §17): only an entry's owner or the admin changes its sharing, and an owner leaves out any
// project, one they hold no role in included. A local hub and a local project portal, with made-up entries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Auth } from './auth.ts';
import { Vault, newKeyText, sharingChanges, type VaultEntryMeta } from './vault.ts';

const PW = randomBytes(12).toString('hex');
/** Fake tokens built at run time, so no scanner mistakes them for real ones. */
const tok = (c: string) => `sk-ant-oat01-${c.repeat(44)}`;
type T = { after: (fn: () => void | Promise<void>) => void };
/** Undone last first, each even when another fails: a portal still running holds its folder open. */
function undo(t: T): (fn: () => void | Promise<void>) => void {
  const steps: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    for (const step of steps.reverse()) await Promise.resolve().then(step).catch((e) => console.error(e));
  });
  return (fn) => steps.push(fn);
}

function tmp(t: T): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w10948-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return dir;
}

function vaultIn(base: string): Vault {
  const keyFile = path.join(base, 'vault.key');
  if (!fs.existsSync(keyFile)) fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  fs.chmodSync(keyFile, 0o600);
  fs.mkdirSync(path.join(base, 'data'), { recursive: true });
  return new Vault({ file: path.join(base, 'data', 'vault.json'), key: () => ({ file: keyFile }) });
}

const entriesOf = (base: string): VaultEntryMeta[] => {
  const file = path.join(base, 'data', 'vault.json');
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: VaultEntryMeta[] }).entries : [];
};

async function startPortal(t: T, base: string, extra: Record<string, unknown>): Promise<string> {
  const repo = path.join(base, 'repo');
  const home = path.join(base, 'home');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const config = path.join(base, 'config.json');
  fs.writeFileSync(
    config,
    JSON.stringify({
      port: 0,
      host: '127.0.0.1',
      trustProxy: false,
      dataDir: path.join(base, 'data'),
      sandboxRoot: path.join(base, 'sandboxes'),
      repo: { url: repo, basePath: repo },
      unity: { editorPath: path.join(base, 'no-unity', 'Unity.exe'), watchdog: { stallMinutes: 0, runningPollSeconds: 0, autoDismiss: false } },
      voice: { enabled: false, autoInstall: false, tts: false },
      hostGuard: { pollSeconds: 0 },
      orchestrator: { notifyOnWorkerEvents: false },
      vault: { keyFile: path.join(base, 'vault.key') },
      ...extra,
    }),
  );
  const env: NodeJS.ProcessEnv = { ...process.env, FFSB_DRY_RUN: '1', FFSB_CONFIG: config, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), FFSB_SECRETS_DIR: path.join(base, 'secrets') };
  for (const k of ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'DISCORD_TOKEN']) delete env[k];
  const child = spawn(process.execPath, [path.join(import.meta.dirname, 'index.ts')], { cwd: path.join(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await exited;
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const up = /on (http:\/\/127\.0\.0\.1:\d+) /;
  for (const end = Date.now() + 90_000; !up.test(log); ) {
    if (child.exitCode !== null) assert.fail(`the portal exited (${child.exitCode}):\n${log}`);
    if (Date.now() > end) assert.fail(`no start within 90 s:\n${log}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  return up.exec(log)![1];
}

const until = async (what: () => string, ok: () => boolean) => {
  for (const end = Date.now() + 40_000; !ok(); ) {
    if (Date.now() > end) assert.fail(`timed out waiting for ${what()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

test('sharingChanges: only a real change of owner, share, roles, machines or back on counts', () => {
  const e = { name: 'n', kind: 'claude', owner: 'ben', share: 'anyone', roles: ['workers', 'standing'], machines: ['*'] } as unknown as VaultEntryMeta;
  assert.deepEqual(sharingChanges(e, { owner: 'Ben', share: 'pool' as 'anyone', roles: ['standing', 'workers'], machines: ['*'], email: 'x@example.com', disabled: true }), [], 'the same grant sent again, an email and switching off');
  assert.deepEqual(sharingChanges(e, { owner: '', share: 'owner', roles: ['workers'], machines: ['m5'] }), ['owner', 'share', 'roles', 'machines']);
  assert.deepEqual(sharingChanges({ ...e, disabled: true }, { disabled: false }), ['enabled']);
});

test('a hub and a project portal: who changes sharing, and leaving out a project one does not own', { timeout: 240_000 }, async (t) => {
  const later = { after: undo(t) };
  const hubBase = tmp(later);
  const cellBase = tmp(later);
  const secrets = path.join(hubBase, 'secrets', 'cells');
  fs.mkdirSync(secrets, { recursive: true });
  const secretFile = path.join(secrets, 'gizmo');
  fs.writeFileSync(secretFile, `${randomBytes(32).toString('hex')}\n`);

  const hubVault = vaultIn(hubBase);
  hubVault.add({ name: 'vault-ben-1', kind: 'claude', value: tok('a'), owner: 'ben', share: 'anyone' });
  hubVault.add({ name: 'vault-ben-env', kind: 'env', env: 'MADE_UP_TOKEN', value: 'made-up-value', owner: 'ben', share: 'owner' });
  hubVault.add({ name: 'vault-loth-1', kind: 'claude', value: tok('b'), owner: 'loth', share: 'anyone' });
  hubVault.add({ name: 'vault-loth-own', kind: 'claude', value: tok('c'), owner: 'loth', share: 'owner' });
  const google = JSON.stringify({ v: 1, files: { '.gemini/oauth_creds.json': Buffer.from('made up').toString('base64') } });
  hubVault.add({ name: 'vault-loth-google', kind: 'antigravity', value: google, owner: 'loth', share: 'owner' });
  hubVault.add({ name: 'vault-nobody', kind: 'env', env: 'OTHER_TOKEN', value: 'made-up-value-2', share: 'anyone' });
  vaultIn(cellBase);

  const cell = await startPortal(later, cellBase, { cellMode: { project: 'gizmo', hubPeer: 'loopback', secretFile } });
  const hubData = path.join(hubBase, 'data');
  fs.writeFileSync(path.join(hubData, 'projects.json'), JSON.stringify({ projects: [{ id: 'gizmo', name: 'Gizmo', cell: { port: Number(new URL(cell).port) } }] }));
  const auth = new Auth(hubData, { trustProxy: false });
  await auth.setUser('ben', PW, { role: 'owner' });
  await auth.setUser('loth', PW, { role: 'owner' });
  await auth.setUser('kim', PW, { role: 'member' });
  auth.setGrants('ben', { admin: true });
  auth.setGrants('loth', { portal: true }); // a portal owner with no role in gizmo
  const hub = await startPortal(later, hubBase, { vault: { keyFile: path.join(hubBase, 'vault.key'), pool: { weeklyCapPercent: { 'vault-ben-1': 95, 'vault-loth-own': 80 } } } });

  const login = async (username: string) => {
    const r = await fetch(`${hub}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: PW }) });
    assert.equal(r.status, 200, `${username} logs in`);
    return /ffsb_session=[a-f0-9]{64}/.exec(r.headers.get('set-cookie') ?? '')![0];
  };
  const [ben, loth, kim] = [await login('ben'), await login('loth'), await login('kim')];
  const send = async (cookie: string, method: string, p: string, body?: unknown) => {
    const r = await fetch(`${hub}${p}`, { method, headers: { cookie, origin: hub, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, body: (await r.json()) as { error?: string; projects?: { project: string; on: boolean; chosen: boolean; entries: string[] }[] } };
  };
  const inCell = () => entriesOf(cellBase).map((e) => e.name).sort().join();
  const settle = (want: string) => until(() => `the project's entries to be [${want}]; they are [${inCell()}]`, () => inCell() === want);

  // The default (w10805): shared entries go to a project their owner holds no role in; one for its owner alone does not.
  await settle('vault-ben-1,vault-loth-1');

  // 1. Another portal owner changes nothing of ben's sharing, of any kind.
  const before = JSON.stringify(entriesOf(hubBase));
  for (const [name, patch] of [
    ['vault-ben-1', { share: 'owner' }],
    ['vault-ben-1', { owner: 'loth' }],
    ['vault-ben-1', { roles: ['workers'] }],
    ['vault-ben-1', { machines: ['m5'] }],
    ['vault-ben-env', { share: 'anyone' }],
    ['vault-ben-env', { owner: '' }],
  ] as const) {
    const r = await send(loth, 'PATCH', `/api/vault/${name}`, patch);
    assert.equal(r.status, 403, `loth sets ${JSON.stringify(patch)} on ${name}`);
    assert.match(r.body.error ?? '', /only ben or the admin changes its sharing/);
  }
  assert.equal(JSON.stringify(entriesOf(hubBase)), before, 'nothing written');
  // What is no change of sharing still goes: the Grant form sends every field, and anyone may switch a bad entry off.
  assert.equal((await send(loth, 'PATCH', '/api/vault/vault-ben-1', { share: 'anyone', roles: ['workers', 'standing'], machines: ['*'], email: 'ben@example.com' })).status, 200);
  assert.equal((await send(loth, 'PATCH', '/api/vault/vault-ben-env', { disabled: true })).status, 200);
  assert.equal((await send(loth, 'PATCH', '/api/vault/vault-ben-env', { disabled: false })).status, 403, 'only ben switches it back on');
  assert.equal((await send(ben, 'PATCH', '/api/vault/vault-ben-env', { disabled: false })).status, 200);
  assert.equal((await send(loth, 'PATCH', '/api/vault/vault-nobody', { roles: ['workers'] })).status, 200, 'an entry nobody owns stays any portal owner\'s to manage');
  // The owner changes their own, the admin anyone's.
  assert.equal((await send(loth, 'PATCH', '/api/vault/vault-loth-own', { roles: ['workers'] })).status, 200);
  assert.equal((await send(ben, 'PATCH', '/api/vault/vault-loth-own', { roles: ['workers', 'standing'] })).status, 200);

  // 2. loth holds no role in gizmo, sees it in their list, and leaves it out: their entry goes, ben's stays.
  const seen = await send(loth, 'GET', '/api/vault/lending');
  assert.deepEqual(seen.body.projects, [{ project: 'gizmo', name: 'Gizmo', on: true, chosen: false, entries: ['vault-loth-1'] }]);
  const off = await send(loth, 'PUT', '/api/vault/lending', { project: 'gizmo', on: false });
  assert.equal(off.status, 200, String(off.body.error));
  assert.deepEqual(off.body.projects, [{ project: 'gizmo', name: 'Gizmo', on: false, chosen: true, entries: [] }]);
  await settle('vault-ben-1');
  assert.equal((await send(loth, 'PUT', '/api/vault/lending', { project: 'gizmo', on: null })).status, 200);
  await settle('vault-ben-1,vault-loth-1');
  assert.equal((await send(loth, 'PUT', '/api/vault/lending', { project: 'no-such', on: false })).status, 404);
  assert.equal((await send(kim, 'PUT', '/api/vault/lending', { project: 'gizmo', on: false })).status, 403, 'a member who owns no entry chooses nothing');

  // 3. The hub's vault key goes wrong: it cannot tell which entries gizmo gets, so gizmo hears of no account it does not get.
  const known = () => {
    const file = path.join(cellBase, 'data', 'hub-account-state.json');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  };
  await until(() => `the usage of gizmo's accounts; it has ${known()}`, () => known().includes('vault-ben-1'));
  assert.ok(!known().includes('vault-loth-google'), "loth's own Google sign-in is not gizmo's to hear of");
  // w11814: the main portal's weekly caps of the accounts gizmo gets, and of no other.
  const capped = () => (JSON.parse(known()) as { weeklyCaps?: Record<string, number> }).weeklyCaps;
  const benId = entriesOf(hubBase).find((e) => e.name === 'vault-ben-1')!.id;
  assert.deepEqual(capped(), { [benId]: 95 });
  const inGizmo = await (await fetch(`${hub}/p/gizmo/api/vault`, { headers: { cookie: ben, origin: hub } })).text();
  assert.match(inGizmo, /\(cap 95%, set on the main portal\)/, 'the running project judges the account by it');
  fs.writeFileSync(path.join(hubBase, 'vault.key'), newKeyText(), { mode: 0o600 });
  const told = async () => {
    assert.equal((await send(loth, 'PUT', '/api/vault/lending', { project: 'gizmo', on: true })).status, 200); // pushes at once
    return known().includes('vault-loth-google');
  };
  for (const stop = Date.now() + 5_000; Date.now() < stop; await new Promise((r) => setTimeout(r, 250))) assert.ok(!(await told()), 'an account gizmo does not get was named to it');
  assert.equal(inCell(), 'vault-ben-1,vault-loth-1', 'and it keeps what it had');
  assert.deepEqual(capped(), { [benId]: 95 }, 'the caps too');
  const list = execFileSync(process.execPath, [path.join(import.meta.dirname, 'vaultCli.ts'), 'list'], { env: { ...process.env, FFSB_CONFIG: path.join(cellBase, 'config.json') }, encoding: 'utf8' });
  assert.match(list, /vault-ben-1 .*weekly \?.* \(cap 95%, set on the main portal\)/);
  assert.doesNotMatch(list, /vault-loth-1 .*\(cap/);
});
