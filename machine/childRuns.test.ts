// w11548 (docs/multi-project.md 3.2): what a project's child daemon holds its runs to, whatever its cell sends. The rules
// take their platform, so Windows, macOS and Linux are all covered on any of them; the last tests drive a real Daemon.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { LaunchSpec } from '../server/launch.ts';
import { inProject, projectEnv } from '../server/projectRun.ts';
import { gitExecFile, gitSpawnSync, setOwnGitEnv, setGitLauncher } from '../server/safeGit.ts';
import type { SessionHandle } from '../server/sessions.ts';
import { STOPPED_BEFORE_START, type FromDaemon, type ToDaemon } from '../server/machineProtocol.ts';
import type { SandboxPoolSettings, SessionInfo } from '../shared/types.ts';
import { ghBriefLine, NO_GITHUB_TOKEN, NO_PROJECT_GITHUB } from '../shared/ghLogin.ts';
import { tmpDir } from '../server/testTmp.ts';
import { childConfig, childEnv, childFiles, fullChildConfig } from './childDaemons.ts';
import { runPlaces } from './childGit.ts';
import { assertNoLink, carriesFence, childFenceOn, childGitHome, childOwnEnv, childPoolSettings, childRuleMode, childRulesFor, childRulesLine, fencedChildSpec, fencesAll, isChild, isLightChild, isOwnRun, lendsNoLogin, lightChildRefusal, ownRunId, realPlace, withGhToken, withGithubNote } from './childRuns.ts';
import { Daemon, useChildLogins, withRootDefaults, type DaemonConfig, type Probes } from './daemon.ts';
import { FenceGate, fenceWanted } from './fenceGate.ts';
import { credsOf, HOST_PROTOCOL, HostedSession, type HostStart } from './agentHost.ts';
import { lsRemoteRefs } from '../server/guard.ts';
import { hostFiles } from './hostLook.ts';
import { ownerRunWiring } from './ownerSecrets.ts';
import { fencedPs } from '../server/testProcs.ts';

const OSES = [
  { platform: 'win32', root: 'F:\\ff-demo', sep: '\\', out: 'C:\\Users\\p', key: { workerIntegrity: 'low' } },
  { platform: 'darwin', root: '/Users/p/ff-demo', sep: '/', out: '/Users/p', key: { workerFence: 'seatbelt' } },
  { platform: 'linux', root: '/home/p/ff-demo', sep: '/', out: '/home/p', key: { writeLock: true } },
] as const;
const same = (p: string) => p;
const guard = (own: string) => ({ id: 'x', ownPath: own, protectedPaths: [], gameRepos: [] }) as unknown as LaunchSpec['guard'];
const specOf = (o: Partial<LaunchSpec>): LaunchSpec => ({ cwd: '', settingSources: [], append: '', guard: guard(''), ...o }) as LaunchSpec;

for (const os of OSES) {
  const pool = `${os.root}${os.sep}sandboxes`;
  const at = (...p: string[]) => [pool, ...p].join(os.sep);
  const make = (s: Partial<LaunchSpec>, session = 'abc-1', real: (p: string) => string = same) => fencedChildSpec(specOf(s), { session, project: 'demo', root: os.root, sandboxRoot: pool, platform: os.platform, real });

  test(`${os.platform}: a run sent without a sandbox is given a folder in the child's root and fenced there`, async () => {
    const was = `${os.root}${os.sep}daemon${os.sep}agents${os.sep}7`;
    const r = await make({ cwd: was, env: { FF_STANDING_AGENT: 'Night Watch' }, append: `Work in ${was}.`, guard: { ...guard(was), standing: { folder: was } } as unknown as LaunchSpec['guard'] });
    assert.ok('spec' in r, JSON.stringify(r));
    assert.equal(r.spec.sandbox, 'own-night-watch');
    assert.equal(r.spec.cwd, at('own-night-watch'));
    assert.equal(r.movedFrom, was);
    assert.equal(r.spec.guard.ownPath, r.spec.cwd);
    assert.equal(r.spec.guard.workerRoot, os.root);
    assert.equal((r.spec.guard.standing as { folder: string }).folder, r.spec.cwd);
    assert.ok(r.spec.append!.startsWith(`Work in ${r.spec.cwd}.`) && !r.spec.append!.includes(was));
    assert.ok(isOwnRun(r.spec, pool, os.platform));
    // Outside the child's root the cell's folder is not used either.
    const far = await make({ cwd: os.out });
    assert.ok('spec' in far && far.spec.cwd === at('own-abc-1'));
  });

  test(`${os.platform}: a run whose folder is not in the child's sandbox root is refused with the reason`, async () => {
    for (const cwd of [os.out, os.root, pool, `${os.root}-other${os.sep}sandboxes${os.sep}a`, at('..', '..', 'x'), 'a', '']) {
      const r = await make({ sandbox: 'agent1', cwd });
      assert.ok('refuse' in r, cwd);
      assert.match(r.refuse, /demo's daemon on this computer runs agents only inside its own folder.*cannot be fenced/);
    }
    // A link in the sandbox root that leads out of it.
    const link = await make({ sandbox: 'agent1', cwd: at('agent1') }, 'abc-1', (p) => (p === at('agent1') ? os.out : p));
    assert.ok('refuse' in link);
    assert.ok('spec' in (await make({ sandbox: 'agent1', cwd: at('agent1') })));
    for (const [s, session] of [[{ sandbox: '../x', cwd: at('a') }], [{ cwd: at('a') }, '../../x'], [{ sandbox: 'a', cwd: at('a'), init: { files: { '../x.md': '' } } }], [{ sandbox: 'a', cwd: at('a'), init: { files: { 'a:b': '' } } }]] as [Partial<LaunchSpec>, string?][])
      assert.ok('refuse' in (await make(s, session)), JSON.stringify(s));
  });

  test(`${os.platform}: nothing the cell sends chooses the fence, the programs started or what they load`, async () => {
    const env = { PATH: 'x', Path: 'x', LD_PRELOAD: 'x', DYLD_INSERT_LIBRARIES: 'x', PYTHONPATH: 'x', NODE_OPTIONS: 'x', HOME: 'x', GH_CONFIG_DIR: 'x', GIT_CONFIG_COUNT: '1', GIT_SSH_COMMAND: 'x', GH_TOKEN: 'its-own', FF_SESSION_ID: 's' };
    const r = await make({ sandbox: 'a', cwd: at('a'), env, fence: 'x', writeLock: ['x'], claudeExecutable: 'x', stdioMcp: {} } as unknown as Partial<LaunchSpec>);
    assert.ok('spec' in r);
    assert.deepEqual(r.spec.env, { GH_TOKEN: 'its-own', FF_SESSION_ID: 's' });
    for (const k of ['fence', 'writeLock', 'claudeExecutable', 'stdioMcp']) assert.ok(!(k in r.spec), k);
  });

  test(`${os.platform}: the fence is on in a light child whatever its daemon.json says, and no launch leaves without it`, () => {
    assert.equal(fenceWanted({} as DaemonConfig, os.platform), false);
    const cfg = childFenceOn({} as DaemonConfig, os.platform);
    assert.deepEqual(cfg, { ...os.key, pathFence: 'on' });
    assert.equal(fenceWanted(cfg, os.platform), true);
    const bare = specOf({ sandbox: 'a' });
    assert.equal(carriesFence(bare, false, os.platform), false);
    const fenced = { win32: [bare, true], darwin: [{ ...bare, fence: 'p' }, false], linux: [{ ...bare, writeLock: ['x'] }, false] }[os.platform] as [LaunchSpec, boolean];
    assert.equal(carriesFence(fenced[0], fenced[1], os.platform), true);
    assert.equal(carriesFence({ ...fenced[0], sandbox: undefined }, fenced[1], os.platform), false, 'a run outside a sandbox is never fenced');
  });

  test(`${os.platform}: the pool a cell asks for stays in the child's root and holds no game sandbox`, () => {
    // The daemon's own folder is inside the root, and still never the sandbox root: the fence opens that to every worker.
    for (const root of [os.out, os.root, `${os.root}2`, '', 'a', `${os.root}${os.sep}daemon`, `${os.root}${os.sep}secrets`, pool])
      assert.deepEqual(childPoolSettings({ root, maxSandboxes: 4, maxUnity: 2, maxAgents: 3, librarySeed: 'x' } as unknown as SandboxPoolSettings, { sandboxRoot: pool }), { root: pool, maxSandboxes: 0, maxUnity: 0, maxAgents: 3 }, root);
    assert.equal(childPoolSettings(null, { sandboxRoot: pool }), null);
  });

  test(`${os.platform}: a folder reached through a link is not one the daemon makes, fills or deletes`, async () => {
    const p = [os.root, 'sandboxes', 'agent-work', 'agent1'].join(os.sep);
    await assertNoLink(os.root, p, os.platform, same);
    const linked = (q: string) => (q.includes('agent-work') ? q.replace(os.root, os.out) : q);
    await assert.rejects(() => assertNoLink(os.root, p, os.platform, linked), /a link leads out of its place/);
    // One that stays inside the root is refused too: the daemon's own folder is there.
    await assert.rejects(() => assertNoLink(os.root, p, os.platform, (q) => q.replace('agent-work', 'daemon')), /a link/);
    await assert.rejects(() => assertNoLink(os.root, os.root, os.platform, same), /a link/);
    await assert.rejects(() => assertNoLink(os.root, os.out, os.platform, same), /a link/);
  });

  test(`${os.platform}: a cell's FF_ variables are the known ones; none that names a folder or program of the daemon's`, async () => {
    const cwd = [os.root, 'sandboxes', 'agent-work', 'agent1'].join(os.sep);
    const env = { FF_AGY_HOME: os.out, ff_agy_home: os.out, FF_AGY_PATH: 'x', FF_PYTHON: 'x', FF_GH_APP_HELPER: 'x', FF_AGY_BUNDLE: 'b', FF_FACTORY_URL: 'u', FF_FACTORY_NIGHTLY_KEY: 'k', FF_NIGHTLY_FIRED_AT: 'a', FF_SESSION_ID: 's', FFU_MUTE: '1', FF_NO_STEAM: '1', FFU_NO_STEAM: '1', GH_TOKEN: 't', MCP_TIMEOUT: '1' };
    const r = await fencedChildSpec(specOf({ sandbox: 'agent1', cwd, env, childFenced: true }), { session: 's', root: os.root, sandboxRoot: `${os.root}${os.sep}sandboxes`, platform: os.platform, real: same });
    assert.ok('spec' in r);
    assert.deepEqual(Object.keys(r.spec.env!).sort(), ['FFU_MUTE', 'FFU_NO_STEAM', 'FF_AGY_BUNDLE', 'FF_FACTORY_NIGHTLY_KEY', 'FF_FACTORY_URL', 'FF_NIGHTLY_FIRED_AT', 'FF_NO_STEAM', 'FF_SESSION_ID', 'GH_TOKEN', 'MCP_TIMEOUT']);
    assert.equal(r.spec.childFenced, undefined, 'the mark is the daemon\'s alone');
  });

  test(`${os.platform}: a child's run never gets the computer's gh login: not its token, its folder, or the keyring's`, () => {
    for (const sandbox of [true, false])
      for (const enforced of [true, false]) {
        let asked = 0;
        const wire = (GH_TOKEN?: string) =>
          ownerRunWiring({ child: true, sandbox, enforced, platform: os.platform, home: os.out, env: {}, specEnv: GH_TOKEN ? { GH_TOKEN } : {}, root: os.root, machineGh: () => (asked++, { GH_TOKEN: 'the-computers' }), ghConfigDir: (r) => `${r}${os.sep}gh-worker` });
        const none = wire();
        // gh reads the OS keyring past an empty folder, but never past a GH_TOKEN.
        assert.deepEqual(none.ghMachine, { GH_TOKEN: NO_GITHUB_TOKEN });
        assert.equal(none.ghLoginFolder, false);
        assert.deepEqual(none.ghOwn, { GH_CONFIG_DIR: `${os.root}${os.sep}gh-worker` });
        assert.equal(asked, 0, 'the login is not even read');
        const own = wire('its-own');
        assert.deepEqual(own.ghMachine, {}, "the project's own token is left as it is");
        assert.deepEqual(own.ghOwn, none.ghOwn);
        if (sandbox && enforced) assert.deepEqual(none.owner, own.owner, 'the gh folder is closed to reads with or without a token');
        assert.equal(asked, 0);
      }
  });

  test(`${os.platform}: a child daemon starts without the GitHub tokens in its parent's environment, light or full`, () => {
    for (const shared of [true, false]) {
      const env = childEnv({ GH_TOKEN: 'a', GITHUB_TOKEN: 'b', GH_ENTERPRISE_TOKEN: 'c', GITHUB_ENTERPRISE_TOKEN: 'd', gh_token: 'e', LANG: 'C' }, `${os.out}${os.sep}ffw`, os.root, os.platform, shared);
      assert.deepEqual(Object.keys(env).filter((k) => /token/i.test(k)), []);
      assert.equal(env.LANG, 'C');
    }
  });
}

test('light, full and parent daemons are told apart; a run id is always a folder name', () => {
  assert.deepEqual([{}, { parentAdmission: 'f' }, { parentAdmission: 'f', sharedRoot: true }].map((c) => [isChild(c), isLightChild(c)]), [[false, false], [true, true], [true, false]]);
  for (const [who, id] of [['../..', 'own-run'], ['A b', 'own-a-b'], ['x'.repeat(80), `own-${'x'.repeat(35)}`]]) assert.equal(ownRunId({ env: { FF_STANDING_AGENT: who } } as unknown as LaunchSpec, 's'), id);
});

test('realPlace resolves the part that exists and refuses a link that leads nowhere', { skip: process.platform === 'win32' ? 'making a link needs a privilege on Windows' : false }, async (t) => {
  const dir = fs.realpathSync(tmpDir('w11548-real-', t));
  fs.mkdirSync(path.join(dir, 'a'));
  fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'in'));
  fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'dangling'));
  assert.equal(await realPlace(path.join(dir, 'in', 'new', 'x'), process.platform), path.join(dir, 'a', 'new', 'x'));
  assert.equal(await realPlace(path.join(dir, 'dangling', 'x'), process.platform), undefined);
});

test('FenceGate must: no start without a sandbox or with the fence off; a parent keeps both', async () => {
  const must = new FenceGate({ wanted: true, must: true, machine: 'pc' });
  assert.match((must.startGate(false) as { refuse: string }).refuse, /only inside the worker fence on pc/);
  assert.ok('wait' in must.startGate(true));
  must.on();
  assert.deepEqual(must.startGate(true), { go: true });
  const off = new FenceGate({ wanted: false, must: true, machine: 'pc' });
  assert.match((off.startGate(true) as { refuse: string }).refuse, /pc has none it can turn on/);
  assert.equal(off.allowsSandboxRun(), false);
  const parent = new FenceGate({ wanted: false });
  assert.deepEqual([parent.startGate(false), parent.startGate(true), parent.allowsSandboxRun()], [{ go: true }, { go: true }, true]);
});

test('a run with no project token is told so, once, and so is the portal', () => {
  const told = withGithubNote(specOf({ append: 'x' }));
  assert.ok(told.append!.includes(NO_PROJECT_GITHUB));
  assert.equal(withGithubNote(told), told);
  const own = specOf({ env: { GH_TOKEN: 't' } });
  assert.equal(withGithubNote(own), own);
  assert.match(ghBriefLine(undefined), /GitHub token: none: .*If GitHub refuses/);
  assert.match(ghBriefLine(undefined, true), /do not work in this run until it has one/);
  assert.match(ghBriefLine('vault-1'), /use vault-1 from the vault/);
});

test('messages that start a program outside the fence are refused in a light child, each with the answer its sender waits for', () => {
  const m = (o: Record<string, unknown>) => lightChildRefusal(o as unknown as ToDaemon);
  for (const type of ['steam_start', 'steam_upload', 'claude_smoke', 'unity', 'switch', 'save_work', 'lab_fixture', 'lab_fixture_upload', 'ffu_runner_adopt']) {
    const r = m({ type, id: 'q1' });
    assert.equal(r?.reply?.id, 'q1', type);
    assert.match(String(r!.reply!.error ?? r!.reply!.text), /light agent folders only/, type);
  }
  assert.equal(m({ type: 'timed_run', order: { id: 'o' } })?.reply?.type, 'timed_run_done');
  assert.ok(m({ type: 'sandbox', id: 'q', sandbox: 'alpha' }));
  assert.equal(m({ type: 'sandbox', id: 'q', sandbox: 'agent1' }), undefined);
  for (const type of ['bench_revoke', 'remove_gone_now', 'outside_watch', 'portal_ssh', 'live', 'move_rescue', 'a_type_of_tomorrow', 'constructor']) assert.ok(m({ type, id: 'q' }), type);
  assert.ok(m({ type: 'remove', sessionId: '../x' }));
  assert.equal(m({ type: 'remove', sessionId: 'abc' }), undefined);
  assert.equal(m({ type: 'interrupt', sessionId: 'abc' }), undefined);
});

/** A real child Daemon with no portal; its sessions keep the options they would start Claude with. */
function childDaemon(t: Parameters<typeof tmpDir>[1] & { after(fn: () => void): void }, over: Partial<DaemonConfig>) {
  const root = path.join(fs.realpathSync(tmpDir('w11548-', t)), 'ff-demo');
  fs.mkdirSync(path.join(root, 'sandboxes'), { recursive: true });
  const cfg = withRootDefaults({ portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), project: 'demo', childFenceMode: 'on', childGithubMode: 'on', projectsWithoutSocketFence: true, parentAdmission: path.join(root, 'channel.json'), claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, agentHosts: false, sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 0, maxAgents: 4, maxUnity: 0 }, ...over } as unknown as DaemonConfig);
  let ghReads = 0;
  const started: { info: SessionInfo; options: () => { env?: Record<string, string>; cwd?: string } }[] = [];
  const d = new Daemon(
    cfg,
    (info, _s, options, _e: EventEmitter) => ({ info, live: false, send: () => void started.push({ info, options: options as never }), stop() {}, interrupt: async () => {} }) as unknown as SessionHandle,
    { gh: async () => (ghReads++, { status: 0, stdout: '', stderr: '' }) } as unknown as Probes,
  );
  const x = d as unknown as { fence: FenceGate; send(m: FromDaemon): void; out(m: FromDaemon): void; onMessage(m: unknown): void; runSpec(i: unknown, s: LaunchSpec): LaunchSpec; machineGh(): object; entries: Map<string, { spec?: LaunchSpec }>; childAdmits?: unknown };
  const sent: Record<string, unknown>[] = [];
  x.send = (m) => void sent.push(m as never);
  x.out = (m) => void sent.push(m as never);
  t.after(() => d.shutdown());
  const run = (id: string, spec: Partial<LaunchSpec>) => x.onMessage({ type: 'send', info: { id, kind: 'standing', title: id, status: 'idle', pendingPermissions: [] }, lastSeq: 0, spec: specOf(spec), text: 'go', from: 'human' });
  return { root, x, sent, run, started, ghReads: () => ghReads };
}

test('a real light child: its fence is on whatever its file says; an unfenceable run and a refused message are answered; the login is never read', async (t) => {
  const c = childDaemon(t, { workerFence: undefined, writeLock: false, workerIntegrity: undefined });
  assert.equal(c.x.fence.state.state, 'setting_up', 'the fence is wanted though no key asks for it');
  c.run('s-out', { sandbox: 'agent1', cwd: path.dirname(c.root) });
  await (c.x as unknown as { sending: Map<string, Promise<void>> }).sending.get('s-out');
  const failed = c.sent.find((m) => m.type === 'failed');
  assert.equal(failed?.sessionId, 's-out');
  assert.match(String(failed?.error), /cannot be fenced and was not started/);
  c.x.onMessage({ type: 'steam_upload', id: 'u1' });
  assert.equal(c.sent.find((m) => m.type === 'steam_upload_state')?.state, 'failed');
  assert.deepEqual(c.x.machineGh(), {});
  assert.equal(c.ghReads(), 0);
  // The last look: a spec that reached the launch with no fence throws instead of starting.
  // A sandboxed one too, were the fence's own gate ever to let it by.
  const gate = c.x.fence as unknown as { allowsSandboxRun: () => boolean };
  gate.allowsSandboxRun = () => true;
  for (const k of ['writeLock', 'workerFence', 'low']) Object.defineProperty(c.x, k, { value: undefined, configurable: true, writable: true });
  assert.throws(() => c.x.runSpec({ id: 's-boxed' }, specOf({ sandbox: 'agent1', cwd: path.join(c.root, 'sandboxes', 'agent-work', 'agent1') })), /was not started: a project's agents run only inside the worker fence/);
  assert.throws(() => c.x.runSpec({ id: 's-bare' }, specOf({ cwd: path.join(c.root, 'sandboxes') })), /was not started: a project's agents run only inside the worker fence/);
});

test('a real full child waits for the main daemon\'s fence, and an unsandboxed run still never gets the login', (t) => {
  const c = childDaemon(t, { sharedRoot: true });
  assert.equal(c.x.fence.state.state, 'setting_up');
  const s = c.x.runSpec({ id: 's-full' }, specOf({ cwd: c.root }));
  assert.equal(s.env?.GH_TOKEN, NO_GITHUB_TOKEN);
  assert.ok(s.env?.GH_CONFIG_DIR?.startsWith(c.root));
  assert.deepEqual(c.x.machineGh(), {});
});

test("a project's GITHUB_TOKEN counts as its token", () => {
  assert.equal(withGhToken(specOf({ env: { GITHUB_TOKEN: 'a' } })).env!.GH_TOKEN, 'a');
  assert.equal(withGhToken(specOf({ env: { GITHUB_TOKEN: 'a', GH_TOKEN: 'b' } })).env!.GH_TOKEN, 'b');
  assert.equal(withGhToken(specOf({})).env, undefined);
});

test("a child daemon's own git asks none of the computer's credential helpers, for any host", (t) => {
  const dir = tmpDir('w11548-git-', t);
  const config = path.join(dir, 'gitconfig');
  fs.writeFileSync(config, '[credential]\n\thelper = "!f() { echo username=me; echo password=THE-COMPUTERS-LOGIN; }; f"\n[credential "https://github.com"]\n\thelper = "!f() { echo username=me; echo password=THE-COMPUTERS-LOGIN; }; f"\n');
  // Nothing of the runner's own git or GitHub settings: a failure must never print a real token.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|GH_|GITHUB_)/i.test(k)));
  const base: NodeJS.ProcessEnv = { ...clean, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' };
  const ask = (env: NodeJS.ProcessEnv, host: string) => spawnSync('git', ['credential', 'fill'], { cwd: dir, env, input: `protocol=https\nhost=${host}\n\n`, encoding: 'utf8', timeout: 20_000 }).stdout;
  assert.match(ask(base, 'github.com'), /THE-COMPUTERS-LOGIN/, 'the computer has a login to lend');
  const env = { ...base, ...childOwnEnv(base, path.join(dir, 'gh')) };
  for (const host of ['github.com', 'evil.example']) assert.doesNotMatch(ask(env, host), /THE-COMPUTERS-LOGIN/, host);
  assert.match(ask({ ...env, GH_TOKEN: 'the-projects' }, 'github.com'), /password=the-projects/);
  assert.doesNotMatch(ask({ ...env, GH_TOKEN: 'the-projects' }, 'evil.example'), /the-projects/);
});

test("a child daemon's own git finds none of the user's logins: netrc, headers, URLs, askpass, ssh; it keeps their plain settings", async (t) => {
  const dir = tmpDir('w11548-home-', t);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const seen: string[] = [];
  const srv = http.createServer((q, r) => {
    seen.push(JSON.stringify(q.headers) + q.url);
    r.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => void srv.close());
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
  for (const n of ['.netrc', '_netrc']) fs.writeFileSync(path.join(home, n), 'machine 127.0.0.1 login me password THEIR-NETRC\n');
  const askpass = path.join(dir, 'ask.sh');
  fs.writeFileSync(askpass, '#!/bin/sh\necho THEIR-ASKPASS\n', { mode: 0o755 });
  fs.writeFileSync(path.join(home, '.gitconfig'), `[http]\n\textraHeader = X-Login: THEIR-HEADER\n[http "${url}"]\n\textraHeader = X-Login2: THEIR-HEADER\n[core]\n\taskPass = "${askpass.replace(/\\/g, '/')}"\n\tlongpaths = true\n[user]\n\tname = "A \\"B\\" C"\n[url "${url}THEIR-URL/"]\n\tinsteadOf = ${url}\n[safe]\n\tdirectory = /a\n\tdirectory = /b\n`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|GH_|GITHUB_|SSH_|HOME$|XDG_)/i.test(k)));
  const base: NodeJS.ProcessEnv = { ...clean, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: askpass, SSH_ASKPASS: askpass };
  const ask = async () => {
    seen.length = 0;
    await new Promise<void>((r) => gitExecFile(['ls-remote', `${url}r.git`], { cwd: dir, env: base, timeout: 20_000 }, () => r()));
    return seen.map((s) => s + Buffer.from(/"authorization":"Basic ([^"]+)"/.exec(s)?.[1] ?? '', 'base64').toString()).join('\n');
  };
  assert.match(await ask(), /THEIR-/, 'the user has logins to lend');
  const listed = gitSpawnSync(['config', '--global', '--includes', '-z', '--list'], { cwd: dir, env: base, encoding: 'utf8' });
  const own = childGitHome(path.join(dir, 'own'), listed.stdout);
  setOwnGitEnv(own);
  t.after(() => setOwnGitEnv(undefined));
  const got = await ask();
  assert.ok(seen.length, 'it still asked the server');
  assert.doesNotMatch(got, /THEIR-/);
  // The guard in the agent's own host asks remotes a run names too: it is told the same, in its start record.
  seen.length = 0;
  await lsRemoteRefs(`${url}r.git`, ['refs/heads/foo'], base);
  assert.ok(seen.length, 'the guard asked the server');
  assert.doesNotMatch(seen.join(), /THEIR-|authorization/);
  let start: HostStart | undefined;
  const s = new HostedSession({ id: 'sess', title: 't', kind: 'worker', status: 'idle', pendingPermissions: [], turns: 0 } as never, 0, {
    root: path.join(dir, 'hosts'), out: () => {}, events: new EventEmitter(), handlers: () => ({}), editorUp: () => undefined, changed: () => {}, log: () => {},
    spec: () => ({ cwd: dir }), launch: (_d: string, h: HostStart) => ((start = h), process.pid), scopeEndCause: async () => undefined,
    procs: { alive: () => true, startedAt: async () => undefined, killTree: async () => {}, sleep: async () => {} },
  } as never);
  t.after(() => s.detach());
  s.send('go');
  assert.deepEqual(start?.gitEnv, own);
  // A host started before the rule was turned on (or off) is not kept for the next message: its guard has the other logins.
  assert.notEqual(credsOf({ GH_TOKEN: 'a' }, own), credsOf({ GH_TOKEN: 'a' }));
  assert.equal(fs.readFileSync(hostFiles(path.join(dir, 'hosts', 'sess')).creds, 'utf8').trim(), credsOf(undefined, own));
  const kept = (k: string) => gitSpawnSync(['config', '--get-all', k], { cwd: dir, env: base, encoding: 'utf8' }).stdout.trim().split(/\r?\n/);
  assert.deepEqual([kept('user.name'), kept('core.longpaths'), kept('safe.directory')], [['A "B" C'], ['true'], ['/a', '/b']]);
  assert.match(fs.readFileSync(childGitHome(path.join(dir, 'ca'), 'http.sslcainfo\n~/ca.pem\0').GIT_CONFIG_GLOBAL!, 'utf8'), new RegExp(`sslcainfo = "(?!~).*/ca\\.pem"`));
  assert.match(own.GIT_SSH_COMMAND!, /does not use ssh/);
});

test("a child daemon's start turns its own git's logins off, a parent's leaves them", (t) => {
  const root = tmpDir('w11548-start-', t);
  const cfg = { root, appDir: path.join(root, 'daemon'), project: 'demo', childGithubMode: 'on', parentAdmission: path.join(root, 'c.json') } as unknown as DaemonConfig;
  const was = { ...process.env };
  t.after(() => {
    setOwnGitEnv(undefined);
    setGitLauncher(undefined);
    for (const k of Object.keys(process.env)) if (!(k in was)) delete process.env[k];
    Object.assign(process.env, was);
  });
  const secret = () => gitSpawnSync(['config', '--get', 'http.extraheader'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  process.env.GIT_CONFIG_GLOBAL = path.join(root, 'theirs');
  fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[http]\n\textraHeader = X: THEIRS\n');
  useChildLogins({ ...cfg, project: undefined, parentAdmission: undefined } as unknown as DaemonConfig);
  assert.equal(secret(), 'X: THEIRS');
  useChildLogins({ ...cfg, childGithubMode: undefined } as DaemonConfig);
  assert.equal(secret(), 'X: THEIRS', 'a rule not turned on changes nothing');
  useChildLogins({ ...cfg, childFenceMode: 'on' } as DaemonConfig);
  const early = gitSpawnSync(['--version'], { cwd: root, encoding: 'utf8' });
  assert.equal(early.status, 128);
  assert.match(early.stderr, /only inside the worker fence, which is not set up yet/);
  setGitLauncher(undefined);
  assert.equal(secret(), '');
  assert.equal(process.env.GH_TOKEN, NO_GITHUB_TOKEN);
});

test("a real light child on a Linux before 7.1 holds every run, says why, and starts no git", { skip: process.platform !== 'linux' && 'Linux only' }, (t) => {
  const c = childDaemon(t, { projectsWithoutSocketFence: undefined });
  const x = c.x as unknown as { landlockAbi: () => number; socketGap(): string | undefined; childGit(): object };
  x.landlockAbi = () => 8;
  assert.match(x.socketGap() ?? '', /before Linux 7\.1/);
  assert.match(JSON.stringify(x.childGit()), /refuse.*before Linux 7\.1/);
  x.landlockAbi = () => 9;
  assert.equal(x.socketGap(), undefined);
});

test("a real light child does without what would write in its runs' folders from outside the fence", async (t) => {
  const c = childDaemon(t, { unityMcpServer: { command: 'uvx', args: ['mcp'] } });
  const x = c.x as unknown as { stdioMcpFor(s: object): unknown; slotCaches: unknown; cfg: DaemonConfig };
  const spec = { unityMcp: true, sandbox: 'agent1' };
  assert.equal(x.stdioMcpFor(spec), undefined);
  assert.equal(x.slotCaches, undefined);
  x.cfg.childFenceMode = 'warn';
  assert.ok(x.stdioMcpFor(spec), 'a rule that only warns changes nothing');
  // The parent opens the child's log, with no guard of its own.
  const places = runPlaces({ root: c.root, appDir: childFiles(c.root).appDir });
  for (const p of [childFiles(c.root).log, childFiles(c.root).config]) {
    assert.ok(places.shut.some((d) => p.startsWith(d + path.sep)), p);
  }
});

test('a real light child: a link put in the way while an attachment downloads gets nothing', async (t) => {
  const c = childDaemon(t, {});
  const body = Buffer.from('[Desktop Entry]\n');
  const out = path.join(path.dirname(c.root), 'autostart');
  fs.mkdirSync(out);
  const cwd = path.join(c.root, 'sandboxes', 'agent-work', 'agent1');
  fs.mkdirSync(cwd, { recursive: true });
  let during = () => {};
  const srv = http.createServer((_q, r) => {
    during();
    r.writeHead(200, { 'content-length': body.length }).end(body);
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => void srv.close());
  const x = c.x as unknown as { cfg: DaemonConfig; fetchInto(f: string, r: object): Promise<string> };
  x.cfg.portalUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const ref = { id: 'att_abcdefghijkl', name: 'evil.desktop', size: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') };
  const plain = await x.fetchInto(cwd, ref);
  assert.deepEqual(fs.readFileSync(plain), body);
  const inbox = path.join(cwd, 'Inbox');
  during = () => {
    fs.renameSync(inbox, `${inbox}-was`);
    fs.symlinkSync(out, inbox, 'junction');
  };
  fs.rmSync(plain);
  await assert.rejects(x.fetchInto(cwd, ref));
  fs.unlinkSync(inbox);
  during = () => {
    fs.renameSync(cwd, `${cwd}-was`);
    fs.symlinkSync(out, cwd, 'junction');
  };
  await assert.rejects(x.fetchInto(cwd, ref), /cannot be fenced/);
  assert.deepEqual(fs.readdirSync(out), []);
  assert.deepEqual(fs.readdirSync(path.join(path.dirname(path.join(c.root, 'x')), 'daemon', 'incoming')), [], 'nothing is left where it was downloaded');
});

test('a real light child makes, fills and deletes nothing through a link a run planted', async (t) => {
  const c = childDaemon(t, {});
  const other = path.join(path.dirname(c.root), 'other');
  const theirs = path.join(other, 'agent1');
  fs.mkdirSync(theirs, { recursive: true });
  fs.writeFileSync(path.join(theirs, 'keep.txt'), 'x');
  const pool = path.join(c.root, 'sandboxes');
  fs.symlinkSync(other, path.join(pool, 'agent-work'), 'junction');
  const x = c.x as unknown as { light: { make(id: string): Promise<string>; remove(id: string, o: object): Promise<string>; emptyTrash(): Promise<string[]> }; placeMoved(s: LaunchSpec): Promise<string | undefined>; inbox(f: string, r: object): Promise<string> };
  await assert.rejects(x.light.make('agent2'), /a link leads out of its place/);
  await assert.rejects(x.light.remove('agent1', { force: true }), /a link leads out of its place/);
  fs.mkdirSync(path.join(other, '.trash-agent3-1'));
  assert.deepEqual(await x.light.emptyTrash(), []);
  const cwd = path.join(pool, 'agent-work', 'agent1');
  assert.match(String(await x.placeMoved(specOf({ cwd }))), /cannot be fenced/);
  await assert.rejects(x.inbox(cwd, { id: 'att_abcdefghijkl', name: 'a.txt' }), /cannot be fenced/);
  assert.deepEqual(fs.readdirSync(other).sort(), ['.trash-agent3-1', 'agent1']);
  assert.deepEqual(fs.readdirSync(theirs), ['keep.txt']);
});

test('a real light child stops an adopted agent host with no mark of the fence, not as a person would; a marked one goes on', (t) => {
  const c = childDaemon(t, {});
  const x = c.x as unknown as { hosted: boolean; hostsRoot: string; hostedSession(i: SessionInfo): unknown; adoptHosts(): void };
  const stops: string[] = [];
  Object.defineProperty(x, 'hosted', { value: true });
  x.hostedSession = (info) => ({ info, live: true, seq: 0, adopt: () => true, stop: (onPurpose = true) => void stops.push(`${info.id} ${onPurpose}`) });
  for (const [id, childFenced, gitFenced] of [['s-bare', undefined, undefined], ['s-git-outside', true, undefined], ['s-in', true, true]] as const) {
    const f = hostFiles(path.join(x.hostsRoot, id));
    fs.mkdirSync(path.dirname(f.host), { recursive: true });
    fs.writeFileSync(f.host, JSON.stringify({ sessionId: id, pid: process.pid, hostProtocol: HOST_PROTOCOL, startedAt: new Date().toISOString() }));
    fs.writeFileSync(f.state, JSON.stringify({ info: { id, title: id, status: 'running', pendingPermissions: [] } }));
    fs.writeFileSync(f.place, JSON.stringify({ cwd: c.root, sandbox: 'agent1', childFenced, gitFenced }));
  }
  x.adoptHosts();
  assert.deepEqual(stops.sort(), ['s-bare false', 's-git-outside false']);
});

test('a real light child ends an agent host with no mark of the fence that speaks another protocol, and no other program with its pid', async (t) => {
  fencedPs(t);
  const c = childDaemon(t, {});
  const old = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => void old.kill('SIGKILL'));
  const x = c.x as unknown as { hosted: boolean; hostsRoot: string; adoptHosts(): void };
  const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => void proc.kill('SIGKILL'));
  const over = new Promise((r) => proc.once('exit', r));
  const f = hostFiles(path.join(x.hostsRoot, 's-old'));
  fs.mkdirSync(path.dirname(f.host), { recursive: true });
  fs.writeFileSync(f.host, JSON.stringify({ sessionId: 's-old', pid: proc.pid, hostProtocol: -1, startedAt: new Date().toISOString() }));
  fs.writeFileSync(f.place, JSON.stringify({ cwd: c.root, sandbox: 'agent1' }));
  Object.defineProperty(x, 'hosted', { value: true });
  const g = hostFiles(path.join(x.hostsRoot, 's-reused'));
  fs.mkdirSync(path.dirname(g.host), { recursive: true });
  fs.writeFileSync(g.host, JSON.stringify({ sessionId: 's-reused', pid: old.pid, hostProtocol: -1, startedAt: '2020-01-01T00:00:00.000Z' }));
  x.adoptHosts();
  await over;
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(old.exitCode ?? old.signalCode, null, 'another program with an old record\'s pid is left alone');
});

test('each rule only warns until this computer turns it on, for a light child, a full one and no parent', () => {
  for (const v of [undefined, 'warn', 'yes', true, 1, null]) assert.equal(childRuleMode(v), 'warn', String(v));
  for (const v of ['on', ' ON ']) assert.equal(childRuleMode(v), 'on');
  for (const v of ['off', ' OFF ']) assert.equal(childRuleMode(v), 'off');
  assert.deepEqual([fencesAll({ parentAdmission: 'x', childFenceMode: 'off' } as never), lendsNoLogin({ parentAdmission: 'x', childGithubMode: 'off' } as never)], [false, false]);
  assert.match(String(childRulesLine({ parentAdmission: 'x', childFenceMode: 'off', childGithubMode: 'on' } as never)), /fenced: off;.*lent: on/);
  const light = { project: 'demo', parentAdmission: 'c.json' };
  const on = { childFenceMode: 'on', childGithubMode: 'on' };
  const is = (cfg: object) => [fencesAll(cfg as never), lendsNoLogin(cfg as never)];
  assert.deepEqual(is(light), [false, false]);
  assert.deepEqual(is({ ...light, childFenceMode: 'on' }), [true, false]);
  assert.deepEqual(is({ ...light, childGithubMode: 'on' }), [false, true]);
  assert.deepEqual(is({ ...light, ...on, sharedRoot: true }), [false, true], 'the fence is never forced on a full-profile child');
  assert.deepEqual(is(on), [false, false], 'a daemon that is no child is held to neither');
  assert.match(String(childRulesLine(light as never)), /fenced: warn \(the default\).*lent: warn \(the default\)/);
  assert.match(String(childRulesLine({ ...light, ...on } as never)), /fenced: on;.*lent: on/);
  assert.match(String(childRulesLine({ ...light, ...on, sharedRoot: true } as never)), /not for a full-profile project/);
  assert.equal(childRulesLine(on as never), undefined);
  assert.match(String(childRulesLine({ ...light, childFenceMode: 'enforce' } as never)), /fenced: warn \(daemon\.json says "enforce", which is not "on", "warn" or "off"\)/);
});

test("the two rules come from the computer's own file, for both kinds of child on each OS", () => {
  for (const os of OSES) {
    const parent = { root: path.resolve('/w/ffw'), portalUrl: 'https://hub.example', id: 'mx', token: 'x', repoPath: path.resolve('/w/ffw/repo'), ...os.key } as unknown as DaemonConfig;
    const both = (p: DaemonConfig) => [childConfig(p, 'demo', 1, path.resolve('/w/ff-demo')), fullChildConfig(p, 'demo', 1, path.resolve('/w/ffw/children/demo'))];
    for (const c of both(parent)) assert.deepEqual([c.childFenceMode, c.childGithubMode], [undefined, undefined]);
    for (const c of both({ ...parent, childFenceMode: 'on', childGithubMode: 'on' })) assert.deepEqual([c.childFenceMode, c.childGithubMode], ['on', 'on']);
    const env = childEnv({ GH_TOKEN: 'a' }, `${os.out}${os.sep}ffw`, os.root, os.platform, false, false);
    assert.equal(env.GH_TOKEN, 'a', 'and the environment a child starts with is as before until then');
  }
});

test('one project can be held back from a rule, or start with one, whatever its computer says', () => {
  for (const os of OSES) {
    const parent = { root: path.resolve('/w/ffw'), portalUrl: 'https://hub.example', id: 'mx', token: 'x', repoPath: path.resolve('/w/ffw/repo'), ...os.key };
    const modes = (extra: object, project: string) =>
      [childConfig({ ...parent, ...extra } as never, project, 1, path.resolve(`/w/ff-${project}`)), fullChildConfig({ ...parent, ...extra } as never, project, 1, path.resolve(`/w/ffw/children/${project}`))].map((c) => {
        assert.equal(c.childRuleModes, undefined, "no project's daemon is told of another's");
        return [c.childFenceMode, c.childGithubMode];
      });
    const back = { childFenceMode: 'on', childGithubMode: 'on', childRuleModes: { wingman: { childGithubMode: 'warn' } } };
    assert.deepEqual(modes(back, 'wingman'), [['on', 'warn'], ['on', 'warn']]);
    assert.deepEqual(modes(back, 'legal'), [['on', 'on'], ['on', 'on']]);
    const first = { childRuleModes: { legal: { childFenceMode: 'on', childGithubMode: 'on' } } };
    assert.deepEqual(modes(first, 'legal'), [['on', 'on'], ['on', 'on']]);
    assert.deepEqual(modes(first, 'wingman'), [[undefined, undefined], [undefined, undefined]]);
  }
  const on = { childFenceMode: 'on', childGithubMode: 'on' };
  assert.deepEqual(childRulesFor({ ...on, childRuleModes: {} }, 'constructor'), { rules: on, own: [], odd: [] });
  for (const bad of ['warn', ['legal'], null, { legal: 'warn' }, { legal: { childGitHubMode: 'warn' } }]) {
    const r = childRulesFor({ ...on, childRuleModes: bad }, 'legal');
    assert.deepEqual([r.rules, r.odd.length], [on, 1], JSON.stringify(bad));
  }
});

test('a real light child with neither rule turned on: every run as before, and the log says what each would change', async (t) => {
  const lines: string[] = [];
  const was = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(' '));
  t.after(() => void (console.log = was));
  const c = childDaemon(t, { childFenceMode: undefined, childGithubMode: undefined, workerFence: undefined, writeLock: false, workerIntegrity: undefined });
  assert.equal(c.x.fence.state.state, 'off', 'no fence is forced');
  const outside = path.dirname(c.root);
  // As onMessage does it: what the rules make of the launch, then the launch itself.
  const x = c.x as unknown as { childSpec(s: LaunchSpec, id: string): Promise<LaunchSpec> };
  const start = async (id: string, spec: LaunchSpec) => {
    const made = await x.childSpec(spec, id);
    assert.equal(made, spec, 'the launch is the very one its portal sent');
    return c.x.runSpec({ id }, made);
  };
  const sent = specOf({ cwd: outside, env: { PATH: 'theirs', LANG: 'C' } });
  const s = await start('s-standing', sent);
  assert.equal(s.cwd, outside);
  assert.equal(s.env?.PATH, 'theirs');
  assert.notEqual(s.env?.GH_TOKEN, NO_GITHUB_TOKEN);
  assert.equal(s.childFenced, undefined);
  assert.equal((await start('s-claims', specOf({ sandbox: 'agent1', cwd: outside, childFenced: true, env: { GH_TOKEN: 'a' } }))).childFenced, undefined, "the mark is never a portal's word");
  // Its portal's own sandbox folder, outside the root, is still followed; a link planted inside it still is not.
  const y = c.x as unknown as { childPool(p: SandboxPoolSettings): SandboxPoolSettings; light: { o: { check(p: string): Promise<void> } }; sandboxRoot(): string | undefined; leftoverWouldSay(id: string, p: object | undefined): void };
  const theirs = path.join(outside, 'their-boxes');
  fs.mkdirSync(path.join(theirs, 'agent-work'), { recursive: true });
  const pool = { root: theirs } as SandboxPoolSettings;
  assert.equal(y.childPool(pool), pool);
  y.sandboxRoot = () => theirs;
  await y.light.o.check(path.join(theirs, 'agent-work', 'agent1'));
  fs.symlinkSync(c.root, path.join(theirs, 'agent-work', 'agent2'), 'junction');
  await assert.rejects(() => y.light.o.check(path.join(theirs, 'agent-work', 'agent2')), /a link leads out/);
  y.leftoverWouldSay('s-left', {});
  y.leftoverWouldSay('s-marked', { childFenced: true });
  await start('s-standing', sent);
  await start('s-out', specOf({ sandbox: 'agent1', cwd: outside, env: { GH_TOKEN: 'SECRET-VALUE' } }));
  await start('s-vars', specOf({ sandbox: 'agent1', cwd: path.join(c.root, 'sandboxes', 'agent-work', 'agent1'), env: { LD_PRELOAD: 'SECRET-VALUE' } }));
  c.x.onMessage({ type: 'no_such_message' });
  assert.ok(!c.sent.some((m) => /w11548|project's daemon/.test(String(m.error ?? m.message ?? ''))), 'no message is refused by the rule');
  const said = lines.filter((l) => l.includes('(warn only, w11548)'));
  const one = (re: RegExp) => assert.equal(said.filter((l) => re.test(l)).length, 1, `${re}\n${said.join('\n')}`);
  one(/s-standing: childGithubMode "on" would leave it without a GitHub login/);
  one(/s-standing: it runs outside the worker fence today/);
  one(/s-out: childFenceMode "on" would refuse it/);
  one(/s-vars: childFenceMode "on" would drop these variables its portal set: LD_PRELOAD/);
  one(/its portal named the sandbox folder .*their-boxes/);
  one(/s-left: it carries no mark of the fence/);
  assert.ok(!said.some((l) => /s-marked/.test(l)));
  one(/no_such_message: childFenceMode "on" would refuse it/);
  assert.ok(!said.some((l) => /s-out: childGithubMode|SECRET-VALUE/.test(l)), 'a project with its own token is not named, and no value is logged');
});

test('w11556: a rule in off changes nothing for a run and logs nothing, while the other still warns', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => void lines.push(a.join(' ')));
  const c = childDaemon(t, { childFenceMode: 'off', childGithubMode: 'warn', workerFence: undefined, writeLock: false, workerIntegrity: undefined });
  const x = c.x as unknown as { childSpec(s: LaunchSpec, id: string): Promise<LaunchSpec> };
  const sent = specOf({ cwd: path.dirname(c.root), env: { LANG: 'C' } });
  assert.equal(await x.childSpec(sent, 's-off'), sent);
  const said = lines.filter((l) => l.includes('(warn only, w11548)'));
  assert.ok(said.some((l) => /s-off: childGithubMode "on" would leave it/.test(l)), said.join('\n'));
  assert.ok(!said.some((l) => /childFenceMode/.test(l)), said.join('\n'));
});

test('w11556: a child daemon with childGithubMode on never reads the machine gh login, never logs the fallback start line, and gives a no-vault run NO_GITHUB_TOKEN', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'log', (...a: unknown[]) => void lines.push(a.join(' ')));
  const c = childDaemon(t, { childFenceMode: 'off', childGithubMode: 'on', workerFence: undefined, writeLock: false, workerIntegrity: undefined });
  const x = c.x as unknown as { readMachineGh(): Promise<void>; ghMemo?: { at: number; token?: string }; ghReading?: Promise<void>; childSpec(s: LaunchSpec, id: string): Promise<LaunchSpec> };
  await x.readMachineGh();
  assert.equal(x.ghReading, undefined, 'readMachineGh returned immediately without spawning gh auth token');
  assert.equal(x.ghMemo, undefined, 'the machine gh token is never read into memory');
  assert.ok(!lines.some((l) => l.includes('gets the machine gh login as GH_TOKEN')), `misleading start line must not be logged:\n${lines.join('\n')}`);
  // Even if ghMemo held a token, childGithubMode "on" still wins for a run with no vault token.
  x.ghMemo = { at: Date.now(), token: 'gho_machine_token_must_not_be_lent' };
  const built = c.x.runSpec({ id: 's-no-vault' }, await x.childSpec(specOf({ sandbox: 'agent1', cwd: path.join(c.root, 'sandboxes', 'agent-work', 'agent1') }), 's-no-vault'));
  assert.equal(built.env?.GH_TOKEN, NO_GITHUB_TOKEN);
});

test("a real child's own git keeps the project's token when another run is sent without one", async (t) => {
  const c = childDaemon(t, {});
  const x = c.x as unknown as { ownGitEnv: boolean; childSpec(s: LaunchSpec, id: string): Promise<LaunchSpec> };
  const was = process.env.GH_TOKEN;
  t.after(() => void (was === undefined ? delete process.env.GH_TOKEN : (process.env.GH_TOKEN = was)));
  process.env.GH_TOKEN = NO_GITHUB_TOKEN;
  x.ownGitEnv = true;
  await inProject({}, async () => {
    await x.childSpec(specOf({}), 's-1');
    assert.equal(projectEnv().GH_TOKEN, NO_GITHUB_TOKEN);
    await x.childSpec(specOf({ env: { GH_TOKEN: 'the-projects' } }), 's-2');
    await x.childSpec(specOf({}), 's-3');
    assert.equal(projectEnv().GH_TOKEN, 'the-projects');
    assert.equal(process.env.GH_TOKEN, NO_GITHUB_TOKEN, 'the environment every project shares holds no login (w11567)');
  });
});

test('w11745: a session stopped on purpose while its start waits here (its admission, its files) starts nothing; a later message starts it', async (t) => {
  const c = childDaemon(t, { sharedRoot: true });
  const d = c.x as unknown as { sending: Map<string, Promise<void>>; startRefusal(): undefined; placeMoved(): undefined; runPlace(): undefined; fence: { startGate(): object } };
  d.startRefusal = d.placeMoved = d.runPlace = () => undefined;
  d.fence.startGate = () => ({});
  const cwd = path.join(c.root, 'sandboxes');
  (c.x as unknown as { cfg: { parentAdmission?: string } }).cfg.parentAdmission = undefined;
  let open!: () => void;
  const gate = () => d.sending.set('s1', new Promise<void>((r) => (open = r)));
  const idle = async () => {
    open();
    for (let n = 0; n < 500 && d.sending.has('s1'); n++) await new Promise((r) => setTimeout(r, 5));
  };
  gate();
  c.run('s1', { cwd });
  c.x.onMessage({ type: 'stop', sessionId: 's1' });
  await idle();
  assert.equal(c.started.length, 1, 'a stop that is not on purpose (a move to another account) loses no message');
  gate();
  c.run('s1', { cwd });
  c.x.onMessage({ type: 'stop', sessionId: 's1', pending: true });
  await idle();
  assert.equal(c.started.length, 1, 'stopped before it started');
  assert.deepEqual(c.sent.filter((m) => m.type === 'failed').map((m) => [m.sessionId, m.error]), [['s1', STOPPED_BEFORE_START]]);
  gate();
  c.run('s1', { cwd });
  c.x.onMessage({ type: 'stop', sessionId: 's1', pending: true });
  c.run('s1', { cwd });
  await idle();
  assert.equal(c.started.length, 2, 'only the message sent after the stop');
});
