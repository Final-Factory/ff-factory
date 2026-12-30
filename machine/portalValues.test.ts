/**
 * w11566: no name a portal sends makes a daemon create, fill, empty or delete a folder outside the one meant for it. Windows, macOS
 * and Linux paths are looked at on every OS; links are real ones, in this test's own temp folder.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { EventEmitter } from 'node:events';
import { Daemon, withRootDefaults, type DaemonConfig, type Probes } from './daemon.ts';
import { realPlace } from './childRuns.ts';
import { folderProblem, linkedProblem, placeProblem, poolRootProblem, portalValueProblem, runPlaceProblem, samePlace, withoutBadRoots } from './portalValues.ts';
import { tmpDir } from '../server/testTmp.ts';
import type { LaunchSpec } from '../server/launch.ts';
import type { SessionHandle } from '../server/sessions.ts';
import type { ToDaemon } from '../server/machineProtocol.ts';

const OSES = ['win32', 'darwin', 'linux'] as const;
const HOME_OF = { win32: 'D:\\work\\ffw', darwin: '/Users/ben/ffw', linux: '/home/ben/ffw' };
const said = (m: Record<string, unknown>, os: NodeJS.Platform = process.platform) => portalValueProblem(m as unknown as ToDaemon, os);
const send = (over: { id?: unknown; spec?: object; attachments?: unknown; sdk?: unknown } = {}, os: (typeof OSES)[number] = 'linux') => ({
  type: 'send',
  info: { id: 'id' in over ? over.id : '90169263', sdkSessionId: over.sdk },
  spec: { cwd: os === 'win32' ? 'D:\\work\\ffw\\sandboxes\\slot1' : `${HOME_OF[os]}/sandboxes/slot1`, sandbox: 'slot1', ...over.spec },
  attachments: over.attachments,
});

/** Names that lead out of a folder, or are another name for a folder in it, on some OS. */
const BAD_NAMES = [
  '..', '.', '../x', '..\\x', 'a/../../x', 'a/b', 'a\\b', '/etc', '/', 'C:', 'C:\\Users', 'c:x', 'C:/Users', '\\\\server\\share', '//server/share', '\\\\?\\C:\\x', '\\\\.\\pipe\\x',
  'abc.', 'abc ', 'abc. .', ' abc', '.. ', '...', '.git', '~', '~/x', '$HOME', '%TEMP%', 'a:stream', 'a\0b', 'a\nb', 'abc\n', '-rf', '--', 'con', 'NUL', 'com1', 'ABC', 'é', 'ａ', '', 'a'.repeat(300),
  undefined, null, 7, {}, ['abc'],
];

test('w11566: an id that is not plainly one folder\'s name is refused wherever a message names one, on every OS', () => {
  for (const os of OSES) {
    for (const bad of BAD_NAMES) {
      const at = `${os} ${JSON.stringify(bad)}`;
      assert.ok(said(send({ id: bad }, os), os), `send ${at}`);
      assert.ok(said({ type: 'remove', sessionId: bad }, os), `remove ${at}`);
      for (const op of ['create', 'delete', 'log', 'release', 'rename']) assert.ok(said({ type: 'sandbox', op, sandbox: bad, to: 'ok' }, os), `sandbox ${op} ${at}`);
      assert.ok(said({ type: 'sandbox', op: 'rename', sandbox: 'ok', to: bad }, os), `rename to ${at}`);
      assert.ok(said({ type: 'save_work', sandbox: bad, branch: 'w1-x' }, os), `save_work ${at}`);
      assert.ok(said({ type: 'move_rescue', session: bad, request: 'w1', save: true }, os), `move_rescue ${at}`);
      assert.ok(said({ type: 'timed_run', order: { id: 'tr_0123456789', save: { sha256: bad }, variants: [] } }, os), `timed save ${at}`);
      assert.ok(said({ type: 'timed_run', order: { id: 'tr_0123456789', save: { sha256: 'a'.repeat(64) }, variants: [{ pieces: [{ sha256: bad }] }] } }, os), `timed piece ${at}`);
      assert.ok(said(send({ attachments: [{ id: bad, name: 'a.zip' }] }, os), os), `attachment ${at}`);
      if (bad !== 'ABC') assert.ok(said({ type: 'steam_upload', id: bad, session: '90169263' }, os), `steam_upload ${at}`);
      if (bad !== 'ABC') assert.ok(said({ type: 'timed_run', order: { id: bad, save: { sha256: 'a'.repeat(64) }, variants: [] } }, os), `timed_run ${at}`);
      // One a message may leave out.
      if (bad === undefined || bad === null || bad === '') continue;
      assert.ok(said(send({ spec: { sandbox: bad } }, os), os), `spec.sandbox ${at}`);
      for (const type of ['switch', 'unity', 'live']) assert.ok(said({ type, sandbox: bad, branch: 'w1-x' }, os), `${type} ${at}`);
      assert.ok(said({ type: 'fs', op: 'read', path: 'x', sessionId: bad }, os), `fs ${at}`);
    }
  }
});

test('w11566: what real portals send passes, on every OS', () => {
  for (const os of OSES) {
    for (const id of ['90169263', '12455fde', 'w-held', 'go', 's', 'w3610-worker', 'r80b00fe']) {
      assert.equal(said(send({ id }, os), os), undefined, id);
      assert.equal(said({ type: 'remove', sessionId: id }, os), undefined, id);
    }
    for (const sandbox of ['slot1', 'agent12', 'ffbox', 'own-90169263', 'w11566-portal-ids', undefined, '']) assert.equal(said(send({ spec: { sandbox } }, os), os), undefined, String(sandbox));
    // A person's own file names.
    for (const name of ['Player.log', 'My save (2) – köpia.zip', '日本語 セーブ.zip', "Ben's base, final.zip", 'a..b.txt', '.hidden', 'ends in a dot.'])
      assert.equal(said(send({ attachments: [{ id: 'att_0123456789ab', name }] }, os), os), undefined, name);
    assert.equal(said(send({ sdk: '5ac46df3-0d88-4b87-af98-1fe22783fe66', spec: { init: { files: { 'NOTES.md': '' } }, env: { HOME: '/x', GH_TOKEN: 't' } } }, os), os), undefined);
    assert.equal(said({ type: 'sandbox', op: 'create', sandbox: 'agent3', branch: '', base: '' }, os), undefined, 'a light folder has no branch');
    assert.equal(said({ type: 'switch', branch: 'w1-x', createFrom: 'origin/master' }, os), undefined);
    assert.equal(said({ type: 'steam_upload', id: 'steam-mb1x2y3z-a1b2c3', session: '90169263' }, os), undefined);
    assert.equal(said({ type: 'move_rescue', session: '90169263', request: 'unknown', save: false }, os), undefined);
    assert.equal(said({ type: 'timed_run', order: { id: 'tr_0123456789', save: { sha256: 'a'.repeat(64) }, variants: [{ pieces: [{ sha256: 'B'.repeat(64) }] }] } }, os), undefined);
    assert.equal(said({ type: 'cleanup_config', config: { staleOutput: { nightlyRoots: ['F:\\ffw\\nightly', '/home/ben/ffw/nightly'] } } }, os), undefined, 'one list for every computer');
    for (const type of ['welcome', 'resumable', 'stop', 'interrupt', 'status_now']) assert.equal(said({ type }, os), undefined, type);
  }
});

test('w11566: files, git refs and variables that reach outside are refused', () => {
  for (const name of ['../x', '..', 'a/b', 'a\\b', 'C:x', 'x\0', '', 3]) {
    assert.ok(said(send({ attachments: [{ id: 'att_0123456789ab', name }] })), `attachment ${name}`);
    if (name !== '') assert.ok(said(send({ sdk: name })), `sdkSessionId ${name}`);
  }
  for (const name of ['../x', '.bashrc', 'a/b', 'a\\b', 'C:x', 'x.', 'x ', 'nul.md', '']) assert.ok(said(send({ spec: { init: { files: { [name]: '' } } } })), `seed ${name}`);
  for (const ref of ['--upload-pack=x', '-f', 'a b', 'a\nb']) {
    assert.ok(said({ type: 'switch', branch: 'w1-x', createFrom: ref }), ref);
    assert.ok(said({ type: 'sandbox', op: 'adopt', sandbox: 'a', path: '/r/a', branch: 'x', base: ref }, 'linux'), ref);
  }
  for (const k of ['CLAUDE_CONFIG_DIR', 'claude_config_dir', 'FF_AGY_HOME']) assert.ok(said(send({ spec: { env: { [k]: '/x' } } })), k);
    assert.ok(said({ type: 'sandbox', id: 'q', op: 'delete', sandbox: 'agent1', looseFor: '../victim' }));
    assert.ok(said({ type: 'sandbox', id: 'q', op: 'delete', sandbox: 'agent1', looseFor: 5 }));
});

test('w11566: a message that is not one is refused, and never throws', () => {
  for (const m of [null, undefined, 7, 'send', [], {}, { type: 'send' }, { type: 'send', info: { id: 'abc' } }, { type: 'timed_run' }, { type: 'timed_run', order: { id: 'a', save: {}, variants: 7 } }])
    assert.doesNotThrow(() => portalValueProblem(m as unknown as ToDaemon));
  assert.ok(portalValueProblem(null as unknown as ToDaemon));
  assert.ok(said({ type: 'send', info: { id: 'abc' } }));
  for (const type of ['constructor', '__proto__', 'toString']) assert.equal(said({ type }), undefined, 'no such message: nothing acts on it');
});

test('w11566: a folder\'s full path is this OS\'s own kind, with no way up and no other computer', () => {
  for (const p of ['D:\\work\\ffw', 'V:/ffw/sandboxes', 'D:\\', 'C:\\Program Files (x86)\\x']) assert.equal(folderProblem(p, ['win32']), undefined, p);
  for (const p of ['work', 'D:', 'D:work', '\\work', '/work', '\\\\server\\share\\x', '//server/share', '\\\\?\\D:\\x', '\\\\.\\D:\\x', 'D:\\a\\..\\b', 'D:/a/../b', 'D:\\a\\.. \\b', 'D:\\a.\\b', 'D:\\a \\b', 'D:\\a:s', 'D:\\a\0', '', 5]) assert.ok(folderProblem(p, ['win32']), String(p));
  for (const os of ['darwin', 'linux'] as const) {
    for (const p of ['/', '/home/ben/ffw', '/Volumes/My Disk/ffw.', '/home/a\\b']) assert.equal(folderProblem(p, [os]), undefined, p);
    for (const p of ['home', './x', '~/x', '//server/share', '/a/../b', '/a/..', 'D:\\x', '/a\n', '']) assert.ok(folderProblem(p, [os]), p);
  }
});

test('w11566: the sandbox folder a portal names is this computer\'s own, or on an older install never a drive, a home or the clone\'s', async () => {
  const real = (p: string) => p;
  for (const os of OSES) {
    const x = os === 'win32' ? path.win32 : path.posix;
    const root = HOME_OF[os];
    const own = x.join(root, 'sandboxes');
    const o = { root, own, repoPath: x.join(root, 'repo'), appDir: x.join(root, 'daemon'), home: x.dirname(root), platform: os, real };
    const no = (sent: string | null, over: object = {}) => poolRootProblem(sent === null ? null : { root: sent }, { ...o, ...over });
    assert.equal(await no(own), undefined);
    assert.equal(await no(own + x.sep), undefined);
    assert.equal(await no(null), undefined);
    if (os === 'win32') assert.equal(await no(own.toUpperCase()), undefined);
    for (const bad of [root, x.dirname(root), x.join(root, 'repo'), x.join(own, '..', 'daemon'), `${own}/../daemon`, 'sandboxes']) assert.ok(await no(bad), `${os} ${bad}`);
    assert.ok(await poolRootProblem({ root: own, librarySeed: '../Library' }, o));
    // A root whose own pool this daemon does not know yet: inside it.
    assert.equal(await no(own, { own: undefined }), undefined);
    assert.ok(await no(x.join(x.dirname(root), 'Documents'), { own: undefined }));
    // An install from before worker roots: its portal decides.
    const old = { root: undefined, own: undefined };
    assert.equal(await no(x.join(x.dirname(root), 'ff-sandboxes'), old), undefined);
    assert.equal(await no(root, { ...old, appDir: x.join(x.dirname(root), 'app') }), undefined, 'one that holds the clone: no sandbox is made over it');
    for (const bad of [x.parse(root).root, x.dirname(root), x.dirname(x.dirname(root)), x.join(root, 'repo'), x.join(root, 'repo', 'in'), x.join(root, 'daemon'), root]) assert.ok(await no(bad, old), `${os} old ${bad}`);
  }
});

test('w11566: links and junctions are followed: what leads out is refused, what stays in is not', async (t) => {
  const top = fs.realpathSync(tmpDir('w11566-', t));
  const [parent, out] = [path.join(top, 'parent'), path.join(top, 'out')];
  fs.mkdirSync(path.join(parent, 'real'), { recursive: true });
  fs.mkdirSync(out);
  fs.symlinkSync(out, path.join(parent, 'leaves'), 'junction');
  fs.symlinkSync(path.join(parent, 'real'), path.join(parent, 'stays'), 'junction');
  fs.symlinkSync(parent, path.join(top, 'alias'), 'junction');
  fs.symlinkSync(path.join(top, 'gone'), path.join(parent, 'dangles'), 'junction');
  assert.equal(await placeProblem(path.join(parent, 'real'), parent), undefined);
  assert.equal(await placeProblem(path.join(parent, 'new', 'deep'), parent), undefined, 'not made yet');
  assert.equal(await placeProblem(path.join(parent, 'stays'), parent), undefined);
  assert.equal(await placeProblem(path.join(top, 'alias', 'real'), parent), undefined, 'the parent under another name');
  assert.equal(await placeProblem(path.join(parent, 'real'), path.join(top, 'alias')), undefined);
  for (const bad of ['leaves', 'leaves/new', 'dangles', 'dangles/new', '.', '..', '../out', '../parent-2']) assert.ok(await placeProblem(path.join(parent, bad), parent), bad);
  assert.ok(await samePlace(parent, path.join(top, 'alias')));
  assert.ok(!(await samePlace(parent, out)));
  assert.match((await runPlaceProblem({ cwd: path.join(parent, 'leaves'), parents: [parent], own: [] })) ?? '', /outside/);
  assert.match((await runPlaceProblem({ cwd: parent, own: [{ dir: path.join(parent, 'leaves'), parent }] })) ?? '', /not where it belongs/);
  assert.ok(await runPlaceProblem({ cwd: parent, parents: [], own: [] }), 'a computer with no such folder');
  assert.equal(await runPlaceProblem({ cwd: path.join(parent, 'real'), parents: [out, parent], own: [{ dir: path.join(parent, 'h'), parent }] }), undefined);
});

/** A real Daemon with no portal, in a worker root of this test's; `victim` stands for a person's own folder beside it. */
function daemonIn(t: Parameters<typeof tmpDir>[1] & { after(fn: () => void): void }, over: Partial<DaemonConfig> = {}) {
  // Removed when this file's process exits: the daemon still writes for a moment after its test ends.
  const top = fs.realpathSync(tmpDir('w11566-'));
  const root = path.join(top, 'ffw');
  const victim = path.join(top, 'victim');
  fs.mkdirSync(path.join(root, 'sandboxes'), { recursive: true });
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(victim, 'thesis.txt'), 'mine');
  const cfg = withRootDefaults({ portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), claude: 'definitely-not-a-claude-binary', maxEventsFile: null, ...over } as DaemonConfig);
  const started: string[] = [];
  const d = new Daemon(
    cfg,
    (info, _s, _o, _e: EventEmitter) => ({ info, live: false, send: () => void started.push(info.id), stop() {}, interrupt: async () => {} }) as unknown as SessionHandle,
    { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as unknown as Probes,
  );
  const x = d as unknown as { send(m: unknown): void; out(m: unknown): void; onMessage(m: unknown): void; hostsRoot: string; sessionTemp(id: string): string; sandboxRoot(): string | undefined; sending: Map<string, Promise<void>> };
  const sent: { type: string; error?: string; text?: string }[] = [];
  x.send = x.out = (m) => void sent.push(m as never);
  t.after(() => d.shutdown());
  const agents = path.join(root, 'daemon', 'agents');
  const run = async (id: string, spec: Partial<LaunchSpec> = {}, more: object = {}) => {
    x.onMessage({ type: 'send', info: { id, kind: 'standing', title: id, status: 'idle', pendingPermissions: [] }, lastSeq: 0, spec: { cwd: path.join(agents, 'watcher'), append: '', mcp: {}, ...spec }, text: 'go', from: 'human', ...more });
    await x.sending.get(id);
  };
  const intact = () => assert.deepEqual([fs.readdirSync(top).sort(), fs.readdirSync(victim), fs.readFileSync(path.join(victim, 'thesis.txt'), 'utf8')], [['ffw', 'victim'], ['thesis.txt'], 'mine']);
  return { top, root, victim, agents, d, x, sent, started, run, intact };
}

test('w11566: a real daemon refuses a worker whose id or folder leads out, answers it, and touches nothing', async (t) => {
  const c = daemonIn(t);
  const up = path.relative(c.x.hostsRoot, c.victim);
  for (const id of [up, up.replaceAll('/', '\\'), c.victim, '..', '.']) {
    await c.run(id);
    assert.equal(c.sent.at(-1)?.type, 'failed', id);
    assert.match(c.sent.at(-1)?.error ?? '', /is not a worker's id; nothing was done/);
    c.x.onMessage({ type: 'remove', sessionId: id });
    c.intact();
  }
  for (const cwd of [c.victim, path.join(c.victim, 'new'), c.agents, c.root]) {
    await c.run('90169263', { cwd });
    assert.match(c.sent.at(-1)?.error ?? '', /not a folder of this computer's workers/, cwd);
    c.intact();
  }
  await c.run('90169263', { guard: { workerRoot: c.victim } as LaunchSpec['guard'] });
  assert.match(c.sent.at(-1)?.error ?? '', /worker root/);
  c.intact();
  assert.deepEqual(c.started, []);
  assert.ok(!fs.existsSync(c.agents), 'no folder was made for any of them');

  await c.run('90169263', { guard: { workerRoot: c.root } as LaunchSpec['guard'] });
  assert.deepEqual(c.started, ['90169263'], JSON.stringify(c.sent.at(-1)));
});

test('w11566: a real daemon follows links right before it starts or removes a worker', async (t) => {
  const c = daemonIn(t);
  fs.mkdirSync(c.agents, { recursive: true });
  fs.symlinkSync(c.victim, path.join(c.agents, 'linked'), 'junction');
  await c.run('90169263', { cwd: path.join(c.agents, 'linked') });
  assert.match(c.sent.at(-1)?.error ?? '', /leads to .*victim/);
  fs.mkdirSync(c.x.hostsRoot, { recursive: true });
  fs.symlinkSync(c.victim, path.join(c.x.hostsRoot, '12455fde'), 'junction');
  await c.run('12455fde');
  assert.match(c.sent.at(-1)?.error ?? '', /not where it belongs/);
  const temp = c.x.sessionTemp('56edf0bd');
  fs.mkdirSync(path.dirname(temp), { recursive: true });
  fs.symlinkSync(c.victim, temp, 'junction');
  await c.run('56edf0bd');
  assert.match(c.sent.at(-1)?.error ?? '', /not where it belongs/);
  c.x.onMessage({ type: 'remove', sessionId: '56edf0bd' });
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(c.started, []);
  assert.deepEqual(fs.readdirSync(c.victim), ['thesis.txt']);
});

test('w11566: a real daemon keeps its own sandbox folder when its portal names another, and stays linked', async (t) => {
  const c = daemonIn(t);
  const own = path.join(c.root, 'sandboxes');
  const welcome = async (root: string) => {
    c.x.onMessage({ type: 'welcome', machineId: 'pc', maxSessions: 3, sessions: [], sandboxes: { root, maxSandboxes: 1, maxAgentsPerSandbox: 1, maxUnity: 0, diskWarnGB: 1, diskCriticalGB: 1 } });
    await new Promise((r) => setTimeout(r, 30));
  };
  await welcome(own);
  assert.equal(c.x.sandboxRoot(), own);
  await welcome(path.join(c.victim, 'pool'));
  assert.equal(c.x.sandboxRoot(), own);
  assert.ok(c.sent.some((m) => m.type === 'worker_fence'), 'the rest of the welcome was followed');
  c.intact();
});

test('w11566: each refused message with an answer gets it', (t) => {
  const c = daemonIn(t);
  for (const [m, type] of [
    [{ type: 'sandbox', id: 'q', op: 'delete', sandbox: '../victim' }, 'sandbox_result'],
    [{ type: 'steam_upload', id: '../../victim', action: 'upload', session: 'abc' }, 'steam_upload_state'],
    [{ type: 'timed_run', order: { id: 'tr_1', save: { sha256: '../../victim' }, variants: [] } }, 'timed_run_done'],
    [{ type: 'switch', id: 'q', branch: 'x', sandbox: '../victim' }, 'switch_result'],
    [{ type: 'save_work', id: 'q', branch: 'x', sandbox: '../victim' }, 'save_result'],
    [{ type: 'move_rescue', id: 'q', session: '../victim', request: 'w1', save: true }, 'move_rescue_result'],
    [{ type: 'fs', id: 'q', op: 'read', path: 'x', sessionId: '../victim' }, 'fs_result'],
  ] as const) {
    c.x.onMessage(m);
    assert.equal(c.sent.at(-1)?.type, type);
    c.intact();
  }
  c.x.onMessage(null);
});

test('w11566: a mistyped nightly folder is refused by itself, and the clean-up keeps its other settings', async (t) => {
  const good = ['F:\\ffw\\nightly', '/home/ben/ffw/nightly'];
  const bad = ['~/nightly', 'nightly', '\\\\nas\\nightly', '/home/ben/ffw/../..', '/\\nas\\share\\x', '/x\\..\\..\\Users'];
  const r = withoutBadRoots({ mode: 'on', staleOutput: { mode: 'on', nightlyRoots: [good[0], ...bad, good[1]] } });
  assert.deepEqual(r.config, { mode: 'on', staleOutput: { mode: 'on', nightlyRoots: good } });
  assert.equal(r.refused.length, bad.length);
  const c = daemonIn(t);
  c.x.onMessage({ type: 'cleanup_config', config: { everyMinutes: 77, staleOutput: { nightlyRoots: [c.victim, '~/nightly'] } } });
  await c.d.written();
  const kept = JSON.parse(fs.readFileSync(path.join(c.root, 'daemon', 'cleanup.json'), 'utf8'));
  assert.equal(kept.everyMinutes, 77);
  assert.deepEqual(kept.staleOutput.nightlyRoots, [c.victim]);
});

test('w11566: linkedProblem: a folder is itself in its root, whatever the root is reached by', async (t) => {
  const top = fs.realpathSync(tmpDir('w11566-', t));
  const root = path.join(top, 'drive');
  fs.mkdirSync(path.join(root, 'slot1'), { recursive: true });
  fs.mkdirSync(path.join(root, 'slot2'));
  const alias = path.join(top, 'sandboxes');
  fs.symlinkSync(root, alias, 'junction');
  fs.symlinkSync(path.join(root, 'slot2'), path.join(root, 'slot3'), 'junction');
  for (const r of [root, alias]) {
    assert.equal(await linkedProblem(path.join(r, 'slot1'), r), undefined);
    assert.equal(await linkedProblem(path.join(r, 'not-there', 'yet'), r), undefined);
    assert.match((await linkedProblem(path.join(r, 'slot3'), r)) ?? '', /is a link/, 'another worker\'s folder in the same root');
    assert.ok(await linkedProblem(r, r));
    assert.ok(await linkedProblem(path.join(r, '..', 'x'), r));
  }
  assert.equal(await linkedProblem(path.join(root, '..dots'), root), undefined);
  assert.equal(await linkedProblem('/w/slot1', '/w', 'darwin', (p) => p.replace('slot', 'Slot')), undefined, 'a Mac takes them for one');
});

test('w11566: a run works in the sandbox it names, not in another one', async () => {
  const real = (p: string) => p;
  const at = (cwd: string) => runPlaceProblem({ cwd, parents: ['/w/sandboxes'], place: '/w/sandboxes/slot1', own: [] }, 'linux', real);
  assert.equal(await at('/w/sandboxes/slot1'), undefined);
  assert.match((await at('/w/sandboxes/slot2')) ?? '', /its sandbox is at/);
});

test('w11859: realPlace, linkedProblem, and daemon message delivery perform no synchronous fs.realpathSync on the main event loop', async (t) => {
  const c = daemonIn(t);
  const top = fs.realpathSync(tmpDir('w11859-', t));
  const root = path.join(top, 'drive');
  fs.mkdirSync(path.join(root, 'slot1'), { recursive: true });
  fs.mkdirSync(path.join(root, 'slot2'));
  const alias = path.join(top, 'sandboxes');
  fs.symlinkSync(root, alias, 'junction');
  fs.symlinkSync(path.join(root, 'slot2'), path.join(root, 'slot3'), 'junction');
  fs.symlinkSync(path.join(top, 'gone'), path.join(root, 'dangling'), 'junction');
  fs.mkdirSync(c.agents, { recursive: true });
  fs.symlinkSync(c.victim, path.join(c.agents, 'linked'), 'junction');

  const orig = {
    realpathSync: fs.realpathSync,
    realpathNative: fs.realpathSync.native,
    lstatSync: fs.lstatSync,
  };
  const boom = (name: string) => () => {
    throw new Error(`unexpected sync fs call: ${name}`);
  };
  try {
    (fs as unknown as Record<string, unknown>).realpathSync = Object.assign(boom('realpathSync'), { native: boom('realpathSync.native') });
    (fs as unknown as Record<string, unknown>).lstatSync = boom('lstatSync');

    assert.equal(await realPlace(path.join(alias, 'slot1', 'new'), process.platform), path.join(root, 'slot1', 'new'));
    assert.equal(await realPlace(path.join(root, 'dangling', 'x'), process.platform), undefined);
    assert.equal(await linkedProblem(path.join(alias, 'slot1'), alias), undefined);
    assert.equal(await linkedProblem(path.join(alias, 'not-there', 'yet'), alias), undefined);
    assert.match((await linkedProblem(path.join(alias, 'slot3'), alias)) ?? '', /is a link/);
    assert.match((await runPlaceProblem({ cwd: path.join(c.agents, 'linked'), parents: [c.agents], own: [] })) ?? '', /outside/);

    // Restore lstatSync before full daemon delivery (prepare/notePlacement may inspect paths),
    // while keeping realpathSync / realpathSync.native blocked across deliver -> refusal -> runPlace -> linkedProblem -> settled -> realPlace.
    (fs as unknown as Record<string, unknown>).lstatSync = orig.lstatSync;
    await c.run('90169263', { cwd: path.join(c.agents, 'linked') });
    assert.match(c.sent.at(-1)?.error ?? '', /leads to .*victim/);
    await c.run('90169263', { guard: { workerRoot: c.root } as LaunchSpec['guard'] });
    assert.deepEqual(c.started, ['90169263']);
  } finally {
    (fs as unknown as Record<string, unknown>).realpathSync = orig.realpathSync;
    (fs.realpathSync as unknown as Record<string, unknown>).native = orig.realpathNative;
    (fs as unknown as Record<string, unknown>).lstatSync = orig.lstatSync;
  }
});

test('w11566: light folders are neither made nor deleted through a link, their loose files neither copied through one', async (t) => {
  const c = daemonIn(t);
  const answer = async (m: object) => {
    const had = c.sent.length;
    c.x.onMessage({ type: 'sandbox', id: 'q', ...m });
    for (let i = 0; i < 400 && !c.sent.slice(had).some((x) => x.type === 'sandbox_result'); i++) await new Promise((r) => setTimeout(r, 25));
    return JSON.stringify(c.sent.slice(had).find((x) => x.type === 'sandbox_result'));
  };
  c.x.onMessage({ type: 'welcome', machineId: 'pc', maxSessions: 3, sessions: [], sandboxes: { root: path.join(c.root, 'sandboxes'), maxSandboxes: 1, maxAgentsPerSandbox: 1, maxUnity: 0, diskWarnGB: 1, diskCriticalGB: 1 } });
  const work = path.join(c.root, 'sandboxes', 'agent-work');
  fs.symlinkSync(c.victim, work, 'junction');
  assert.match(await answer({ op: 'create', sandbox: 'agent1' }), /is a link/);
  c.intact();
  fs.unlinkSync(work);
  assert.match(await answer({ op: 'create', sandbox: 'agent1' }), /Made light folder agent1/);
  const temp = c.x.sessionTemp('56edf0bd');
  fs.mkdirSync(path.dirname(temp), { recursive: true });
  fs.symlinkSync(c.victim, temp, 'junction');
  assert.match(await answer({ op: 'delete', sandbox: 'agent1', retire: true, looseFor: '56edf0bd', loose: 'on' }), /is a link.*nothing was deleted/);
  assert.ok(fs.existsSync(path.join(work, 'agent1')));
  fs.symlinkSync(c.victim, path.join(work, 'agent2'), 'junction');
  assert.match(await answer({ op: 'delete', sandbox: 'agent2', force: true }), /is a link|no light folder/);
  c.intact();
});
