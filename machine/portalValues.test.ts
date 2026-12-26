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
import { folderProblem, placeProblem, poolRootProblem, portalValueProblem, runPlaceProblem, samePlace } from './portalValues.ts';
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
  assert.ok(said({ type: 'cleanup_config', config: { staleOutput: { nightlyRoots: ['/home/ben/ffw/../..'] } } }));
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

test('w11566: the sandbox folder a portal names is this computer\'s own, or on an older install never a drive, a home or the clone\'s', () => {
  const real = (p: string) => p;
  for (const os of OSES) {
    const x = os === 'win32' ? path.win32 : path.posix;
    const root = HOME_OF[os];
    const own = x.join(root, 'sandboxes');
    const o = { root, own, repoPath: x.join(root, 'repo'), appDir: x.join(root, 'daemon'), home: x.dirname(root), platform: os, real };
    const no = (sent: string | null, over: object = {}) => poolRootProblem(sent === null ? null : { root: sent }, { ...o, ...over });
    assert.equal(no(own), undefined);
    assert.equal(no(own + x.sep), undefined);
    assert.equal(no(null), undefined);
    if (os === 'win32') assert.equal(no(own.toUpperCase()), undefined);
    for (const bad of [root, x.dirname(root), x.join(root, 'repo'), x.join(own, '..', 'daemon'), `${own}/../daemon`, 'sandboxes']) assert.ok(no(bad), `${os} ${bad}`);
    assert.ok(poolRootProblem({ root: own, librarySeed: '../Library' }, o));
    // A root whose own pool this daemon does not know yet: inside it.
    assert.equal(no(own, { own: undefined }), undefined);
    assert.ok(no(x.join(x.dirname(root), 'Documents'), { own: undefined }));
    // An install from before worker roots: its portal decides.
    const old = { root: undefined, own: undefined };
    assert.equal(no(x.join(x.dirname(root), 'ff-sandboxes'), old), undefined);
    for (const bad of [x.parse(root).root, x.dirname(root), x.dirname(x.dirname(root)), x.join(root, 'repo'), x.join(root, 'repo', 'in'), x.join(root, 'daemon'), root]) assert.ok(no(bad, old), `${os} old ${bad}`);
  }
});

test('w11566: links and junctions are followed: what leads out is refused, what stays in is not', (t) => {
  const top = fs.realpathSync(tmpDir('w11566-', t));
  const [parent, out] = [path.join(top, 'parent'), path.join(top, 'out')];
  fs.mkdirSync(path.join(parent, 'real'), { recursive: true });
  fs.mkdirSync(out);
  fs.symlinkSync(out, path.join(parent, 'leaves'), 'junction');
  fs.symlinkSync(path.join(parent, 'real'), path.join(parent, 'stays'), 'junction');
  fs.symlinkSync(parent, path.join(top, 'alias'), 'junction');
  fs.symlinkSync(path.join(top, 'gone'), path.join(parent, 'dangles'), 'junction');
  assert.equal(placeProblem(path.join(parent, 'real'), parent), undefined);
  assert.equal(placeProblem(path.join(parent, 'new', 'deep'), parent), undefined, 'not made yet');
  assert.equal(placeProblem(path.join(parent, 'stays'), parent), undefined);
  assert.equal(placeProblem(path.join(top, 'alias', 'real'), parent), undefined, 'the parent under another name');
  assert.equal(placeProblem(path.join(parent, 'real'), path.join(top, 'alias')), undefined);
  for (const bad of ['leaves', 'leaves/new', 'dangles', 'dangles/new', '.', '..', '../out', '../parent-2']) assert.ok(placeProblem(path.join(parent, bad), parent), bad);
  assert.ok(samePlace(parent, path.join(top, 'alias')));
  assert.ok(!samePlace(parent, out));
  assert.match(runPlaceProblem({ cwd: path.join(parent, 'leaves'), parents: [parent], own: [] }) ?? '', /outside/);
  assert.match(runPlaceProblem({ cwd: parent, own: [{ dir: path.join(parent, 'leaves'), parent }] }) ?? '', /not where it belongs/);
  assert.ok(runPlaceProblem({ cwd: parent, parents: [], own: [] }), 'a computer with no such folder');
  assert.equal(runPlaceProblem({ cwd: path.join(parent, 'real'), parents: [out, parent], own: [{ dir: path.join(parent, 'h'), parent }] }), undefined);
});

/** A real Daemon with no portal, in a worker root of this test's; `victim` stands for a person's own folder beside it. */
function daemonIn(t: Parameters<typeof tmpDir>[1] & { after(fn: () => void): void }, over: Partial<DaemonConfig> = {}) {
  const top = fs.realpathSync(tmpDir('w11566-', t));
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
  const x = d as unknown as { send(m: unknown): void; out(m: unknown): void; onMessage(m: unknown): void; hostsRoot: string; sessionTemp(id: string): string; sandboxRoot(): string | undefined };
  const sent: { type: string; error?: string; text?: string }[] = [];
  x.send = x.out = (m) => void sent.push(m as never);
  t.after(() => d.shutdown());
  const agents = path.join(root, 'daemon', 'agents');
  const run = (id: string, spec: Partial<LaunchSpec> = {}, more: object = {}) =>
    x.onMessage({ type: 'send', info: { id, kind: 'standing', title: id, status: 'idle', pendingPermissions: [] }, lastSeq: 0, spec: { cwd: path.join(agents, 'watcher'), append: '', mcp: {}, ...spec }, text: 'go', from: 'human', ...more });
  const intact = () => assert.deepEqual([fs.readdirSync(top).sort(), fs.readdirSync(victim), fs.readFileSync(path.join(victim, 'thesis.txt'), 'utf8')], [['ffw', 'victim'], ['thesis.txt'], 'mine']);
  return { top, root, victim, agents, x, sent, started, run, intact };
}

test('w11566: a real daemon refuses a worker whose id or folder leads out, answers it, and touches nothing', (t) => {
  const c = daemonIn(t);
  const up = path.relative(c.x.hostsRoot, c.victim);
  for (const id of [up, up.replaceAll('/', '\\'), c.victim, '..', '.']) {
    c.run(id);
    assert.equal(c.sent.at(-1)?.type, 'failed', id);
    assert.match(c.sent.at(-1)?.error ?? '', /is not a worker's id; nothing was done/);
    c.x.onMessage({ type: 'remove', sessionId: id });
    c.intact();
  }
  for (const cwd of [c.victim, path.join(c.victim, 'new'), c.agents, c.root]) {
    c.run('90169263', { cwd });
    assert.match(c.sent.at(-1)?.error ?? '', /not a folder of this computer's workers/, cwd);
    c.intact();
  }
  c.run('90169263', { guard: { workerRoot: c.victim } as LaunchSpec['guard'] });
  assert.match(c.sent.at(-1)?.error ?? '', /worker root/);
  c.intact();
  assert.deepEqual(c.started, []);
  assert.ok(!fs.existsSync(c.agents), 'no folder was made for any of them');

  c.run('90169263', { guard: { workerRoot: c.root } as LaunchSpec['guard'] });
  assert.deepEqual(c.started, ['90169263'], JSON.stringify(c.sent.at(-1)));
});

test('w11566: a real daemon follows links right before it starts or removes a worker', (t) => {
  const c = daemonIn(t);
  fs.mkdirSync(c.agents, { recursive: true });
  fs.symlinkSync(c.victim, path.join(c.agents, 'linked'), 'junction');
  c.run('90169263', { cwd: path.join(c.agents, 'linked') });
  assert.match(c.sent.at(-1)?.error ?? '', /leads to .*victim/);
  fs.mkdirSync(c.x.hostsRoot, { recursive: true });
  fs.symlinkSync(c.victim, path.join(c.x.hostsRoot, '12455fde'), 'junction');
  c.run('12455fde');
  assert.match(c.sent.at(-1)?.error ?? '', /not where it belongs/);
  const temp = c.x.sessionTemp('56edf0bd');
  fs.mkdirSync(path.dirname(temp), { recursive: true });
  fs.symlinkSync(c.victim, temp, 'junction');
  c.run('56edf0bd');
  assert.match(c.sent.at(-1)?.error ?? '', /not where it belongs/);
  c.x.onMessage({ type: 'remove', sessionId: '56edf0bd' });
  assert.deepEqual(c.started, []);
  assert.deepEqual(fs.readdirSync(c.victim), ['thesis.txt']);
});

test('w11566: a real daemon keeps its own sandbox folder when its portal names another, and stays linked', (t) => {
  const c = daemonIn(t);
  const own = path.join(c.root, 'sandboxes');
  const welcome = (root: string) => c.x.onMessage({ type: 'welcome', machineId: 'pc', maxSessions: 3, sessions: [], sandboxes: { root, maxSandboxes: 1, maxAgentsPerSandbox: 1, maxUnity: 0, diskWarnGB: 1, diskCriticalGB: 1 } });
  welcome(own);
  assert.equal(c.x.sandboxRoot(), own);
  welcome(path.join(c.victim, 'pool'));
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
