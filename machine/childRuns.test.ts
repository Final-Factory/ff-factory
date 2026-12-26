// w11548 (docs/multi-project.md 3.2): what a project's child daemon holds its runs to, whatever its cell sends. The rules
// take their platform, so Windows, macOS and Linux are all covered on any of them; the last tests drive a real Daemon.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { EventEmitter } from 'node:events';
import type { LaunchSpec } from '../server/launch.ts';
import type { SessionHandle } from '../server/sessions.ts';
import type { FromDaemon, ToDaemon } from '../server/machineProtocol.ts';
import type { SandboxPoolSettings, SessionInfo } from '../shared/types.ts';
import { ghBriefLine, LOGIN_NOT_LENT, NO_GITHUB_TOKEN, NO_PROJECT_GITHUB } from '../shared/ghLogin.ts';
import { tmpDir } from '../server/testTmp.ts';
import { childEnv } from './childDaemons.ts';
import { assertNoLink, carriesFence, childFenceOn, childOwnEnv, childPoolSettings, fencedChildSpec, isChild, isLightChild, isOwnRun, lightChildRefusal, ownRunId, realPlace, withGhToken, withGithubNote } from './childRuns.ts';
import { Daemon, withRootDefaults, type DaemonConfig, type Probes } from './daemon.ts';
import { FenceGate, fenceWanted } from './fenceGate.ts';
import { hostFiles } from './hostLook.ts';
import { ownerRunWiring } from './ownerSecrets.ts';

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

  test(`${os.platform}: a run sent without a sandbox is given a folder in the child's root and fenced there`, () => {
    const was = `${os.root}${os.sep}daemon${os.sep}agents${os.sep}7`;
    const r = make({ cwd: was, env: { FF_STANDING_AGENT: 'Night Watch' }, append: `Work in ${was}.`, guard: { ...guard(was), standing: { folder: was } } as unknown as LaunchSpec['guard'] });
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
    const far = make({ cwd: os.out });
    assert.ok('spec' in far && far.spec.cwd === at('own-abc-1'));
  });

  test(`${os.platform}: a run whose folder is not in the child's sandbox root is refused with the reason`, () => {
    for (const cwd of [os.out, os.root, pool, `${os.root}-other${os.sep}sandboxes${os.sep}a`, at('..', '..', 'x'), 'a', '']) {
      const r = make({ sandbox: 'agent1', cwd });
      assert.ok('refuse' in r, cwd);
      assert.match(r.refuse, /demo's daemon on this computer runs agents only inside its own folder.*cannot be fenced/);
    }
    // A link in the sandbox root that leads out of it.
    const link = make({ sandbox: 'agent1', cwd: at('agent1') }, 'abc-1', (p) => (p === at('agent1') ? os.out : p));
    assert.ok('refuse' in link);
    assert.ok('spec' in make({ sandbox: 'agent1', cwd: at('agent1') }));
    for (const [s, session] of [[{ sandbox: '../x', cwd: at('a') }], [{ cwd: at('a') }, '../../x'], [{ sandbox: 'a', cwd: at('a'), init: { files: { '../x.md': '' } } }], [{ sandbox: 'a', cwd: at('a'), init: { files: { 'a:b': '' } } }]] as [Partial<LaunchSpec>, string?][])
      assert.ok('refuse' in make(s, session), JSON.stringify(s));
  });

  test(`${os.platform}: nothing the cell sends chooses the fence, the programs started or what they load`, () => {
    const env = { PATH: 'x', Path: 'x', LD_PRELOAD: 'x', DYLD_INSERT_LIBRARIES: 'x', PYTHONPATH: 'x', NODE_OPTIONS: 'x', HOME: 'x', GH_CONFIG_DIR: 'x', GIT_CONFIG_COUNT: '1', GIT_SSH_COMMAND: 'x', GH_TOKEN: 'its-own', FF_SESSION_ID: 's' };
    const r = make({ sandbox: 'a', cwd: at('a'), env, fence: 'x', writeLock: ['x'], claudeExecutable: 'x', stdioMcp: {} } as unknown as Partial<LaunchSpec>);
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

  test(`${os.platform}: a folder reached through a link is not one the daemon makes, fills or deletes`, () => {
    const p = [os.root, 'sandboxes', 'agent-work', 'agent1'].join(os.sep);
    assertNoLink(os.root, p, os.platform, same);
    const linked = (q: string) => (q.includes('agent-work') ? q.replace(os.root, os.out) : q);
    assert.throws(() => assertNoLink(os.root, p, os.platform, linked), /a link leads out of its place/);
    // One that stays inside the root is refused too: the daemon's own folder is there.
    assert.throws(() => assertNoLink(os.root, p, os.platform, (q) => q.replace('agent-work', 'daemon')), /a link/);
    assert.throws(() => assertNoLink(os.root, os.root, os.platform, same), /a link/);
    assert.throws(() => assertNoLink(os.root, os.out, os.platform, same), /a link/);
  });

  test(`${os.platform}: a cell's FF_ variables are the known ones; none that names a folder or program of the daemon's`, () => {
    const cwd = [os.root, 'sandboxes', 'agent-work', 'agent1'].join(os.sep);
    const env = { FF_AGY_HOME: os.out, ff_agy_home: os.out, FF_AGY_PATH: 'x', FF_PYTHON: 'x', FF_GH_APP_HELPER: 'x', FF_AGY_BUNDLE: 'b', FF_SESSION_ID: 's', FFU_MUTE: '1', GH_TOKEN: 't', MCP_TIMEOUT: '1' };
    const r = fencedChildSpec(specOf({ sandbox: 'agent1', cwd, env, childFenced: true }), { session: 's', root: os.root, sandboxRoot: `${os.root}${os.sep}sandboxes`, platform: os.platform, real: same });
    assert.ok('spec' in r);
    assert.deepEqual(Object.keys(r.spec.env!).sort(), ['FFU_MUTE', 'FF_AGY_BUNDLE', 'FF_SESSION_ID', 'GH_TOKEN', 'MCP_TIMEOUT']);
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

test('realPlace resolves the part that exists and refuses a link that leads nowhere', { skip: process.platform === 'win32' ? 'making a link needs a privilege on Windows' : false }, (t) => {
  const dir = fs.realpathSync(tmpDir('w11548-real-', t));
  fs.mkdirSync(path.join(dir, 'a'));
  fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'in'));
  fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'dangling'));
  assert.equal(realPlace(path.join(dir, 'in', 'new', 'x'), process.platform), path.join(dir, 'a', 'new', 'x'));
  assert.equal(realPlace(path.join(dir, 'dangling', 'x'), process.platform), undefined);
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
  const gh = { checkedAt: '', ok: false, error: LOGIN_NOT_LENT };
  assert.match(ghBriefLine('pc', gh, undefined, []), /GitHub token: none: this project has no GitHub token of its own/);
  assert.match(ghBriefLine('pc', gh, 'vault-1', []), /use vault-1 from the vault/);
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
  const cfg = withRootDefaults({ portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), project: 'demo', parentAdmission: path.join(root, 'channel.json'), claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, agentHosts: false, sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 0, maxAgents: 4, maxUnity: 0 }, ...over } as unknown as DaemonConfig);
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

test('a real light child: its fence is on whatever its file says; an unfenceable run and a refused message are answered; the login is never read', (t) => {
  const c = childDaemon(t, { workerFence: undefined, writeLock: false, workerIntegrity: undefined });
  assert.equal(c.x.fence.state.state, 'setting_up', 'the fence is wanted though no key asks for it');
  c.run('s-out', { sandbox: 'agent1', cwd: path.dirname(c.root) });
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

test('a real full child: no fence is forced, and an unsandboxed run still never gets the login', (t) => {
  const c = childDaemon(t, { sharedRoot: true });
  assert.equal(c.x.fence.state.state, 'off');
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

test('a real light child makes, fills and deletes nothing through a link a run planted', async (t) => {
  const c = childDaemon(t, {});
  const other = path.join(path.dirname(c.root), 'other');
  const theirs = path.join(other, 'agent1');
  fs.mkdirSync(theirs, { recursive: true });
  fs.writeFileSync(path.join(theirs, 'keep.txt'), 'x');
  const pool = path.join(c.root, 'sandboxes');
  fs.symlinkSync(other, path.join(pool, 'agent-work'), 'junction');
  const x = c.x as unknown as { light: { create(id: string): string; remove(id: string, o: object): Promise<string>; emptyTrash(): Promise<string[]> }; placeMoved(s: LaunchSpec): string | undefined; inbox(f: string, r: object): Promise<string> };
  assert.throws(() => x.light.create('agent2'), /a link leads out of its place/);
  await assert.rejects(x.light.remove('agent1', { force: true }), /a link leads out of its place/);
  fs.mkdirSync(path.join(other, '.trash-agent3-1'));
  assert.deepEqual(await x.light.emptyTrash(), []);
  const cwd = path.join(pool, 'agent-work', 'agent1');
  assert.match(String(x.placeMoved(specOf({ cwd }))), /cannot be fenced/);
  await assert.rejects(x.inbox(cwd, { id: 'att_abcdefghijkl', name: 'a.txt' }), /cannot be fenced/);
  assert.deepEqual(fs.readdirSync(other).sort(), ['.trash-agent3-1', 'agent1']);
  assert.deepEqual(fs.readdirSync(theirs), ['keep.txt']);
});

test('a real light child ends an agent host with no mark of the fence, whatever protocol it speaks', async (t) => {
  const c = childDaemon(t, {});
  const x = c.x as unknown as { hosted: boolean; hostsRoot: string; adoptHosts(): void };
  const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => void proc.kill('SIGKILL'));
  const over = new Promise((r) => proc.once('exit', r));
  const f = hostFiles(path.join(x.hostsRoot, 's-old'));
  fs.mkdirSync(path.dirname(f.host), { recursive: true });
  fs.writeFileSync(f.host, JSON.stringify({ sessionId: 's-old', pid: proc.pid, hostProtocol: -1, startedAt: new Date().toISOString() }));
  fs.writeFileSync(f.place, JSON.stringify({ cwd: c.root, sandbox: 'agent1' }));
  Object.defineProperty(x, 'hosted', { value: true });
  x.adoptHosts();
  await over;
});
