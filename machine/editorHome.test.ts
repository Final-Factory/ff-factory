// w5616: each fenced sandbox editor gets its own home (<root>/home/editors/<sandbox>), on Linux, macOS and Windows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { addMcpStatusDir, bridgeInfo, bridgeUpSince, mcpStatusDirs } from '../server/unityHang.ts';
import { seatbeltProfile, type WorkerFence } from '../server/workerFence.ts';
import { EDITOR_HOMES_CHILD, editorHomeDir, editorStatusDir, ensureEditorHome, existingEditorStatusDirs } from './editorHome.ts';
import { linuxEditorFenceFor, lowEditorFenceIn, macEditorFenceFor, seedLinuxEditorHome, type LowEditorFence } from './unity.ts';
import { writeLockArgs } from './writeLock.ts';

const ROOT = '/home/u/ffw';
const tmp = (t: TestContext) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'editorhome-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const read = (rel: string) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');

test('editorHomeDir: <root>/home/editors/<sandbox> for a valid sandbox id; undefined for one that cannot name a folder', () => {
  assert.equal(EDITOR_HOMES_CHILD, 'editors');
  assert.equal(editorHomeDir(ROOT, 'slot2'), path.join(ROOT, 'home', 'editors', 'slot2'));
  assert.equal(editorHomeDir(ROOT, 'w5616-a_b'), path.join(ROOT, 'home', 'editors', 'w5616-a_b'));
  for (const bad of [undefined, '', '..', '../x', 'a/b', 'a\\b', '.hidden', 'con', 'NUL', 'x'.repeat(65), 'a b']) assert.equal(editorHomeDir(ROOT, bad), undefined, String(bad));
  assert.notEqual(editorHomeDir(ROOT, 'slot1'), editorHomeDir(ROOT, 'slot2'));
});

test('ensureEditorHome: makes the folder, replaces a link or file a worker planted, and returns undefined (the shared home) when it cannot', (t) => {
  const root = tmp(t);
  const home = ensureEditorHome(root, 'slot2')!;
  assert.equal(home, path.join(root, 'home', 'editors', 'slot2'));
  assert.ok(fs.statSync(home).isDirectory());
  // A worker writes <root>/home/editors: a link planted at another slot's name is taken away, not followed.
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.rmSync(path.join(root, 'home', 'editors', 'slot3'), { recursive: true, force: true });
  fs.symlinkSync(outside, path.join(root, 'home', 'editors', 'slot3'));
  const three = ensureEditorHome(root, 'slot3')!;
  assert.ok(fs.lstatSync(three).isDirectory() && !fs.lstatSync(three).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.writeFileSync(path.join(root, 'home', 'editors', 'slot4'), 'a file');
  assert.ok(fs.lstatSync(ensureEditorHome(root, 'slot4')!).isDirectory());

  const lines: string[] = [];
  assert.equal(ensureEditorHome(root, 'slot5', (l) => lines.push(l), () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }), undefined);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /could not make .*slot5.*EACCES.*starts in the shared .*home/);
  // Review of #1816 (P2): a link planted at <root>/home/editors itself is replaced too, and nothing is made where it pointed.
  const elsewhere = path.join(root, 'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.rmSync(path.join(root, 'home', 'editors'), { recursive: true, force: true });
  fs.symlinkSync(elsewhere, path.join(root, 'home', 'editors'));
  const six = ensureEditorHome(root, 'slot6')!;
  assert.equal(six, path.join(root, 'home', 'editors', 'slot6'));
  assert.ok(!fs.lstatSync(path.join(root, 'home', 'editors')).isSymbolicLink(), 'the planted parent link is gone');
  assert.ok(fs.lstatSync(six).isDirectory());
  assert.deepEqual(fs.readdirSync(elsewhere), [], 'nothing was made through the link');
  const calls: string[] = [];
  assert.equal(ensureEditorHome(root, '../x', (l) => lines.push(l), (p) => calls.push(p)), undefined, 'an invalid id keeps the shared home');
  assert.deepEqual(calls, []);
  assert.equal(lines.length, 1, 'and says nothing: it is not a failure');
});

test('existingEditorStatusDirs: the status folder of each editor home already there, valid names only', () => {
  const dirs = existingEditorStatusDirs(ROOT, () => ['slot2', 'slot1', '..x', 'con', '.hidden']);
  assert.deepEqual(dirs, [path.join(ROOT, 'home', 'editors', 'slot1', '.unity-mcp'), path.join(ROOT, 'home', 'editors', 'slot2', '.unity-mcp')]);
  assert.deepEqual(existingEditorStatusDirs(path.join(os.tmpdir(), 'no-such-root-w5616')), []);
});

test('Linux: the fence names the slot\'s home for HOME and the status folder, and the shared home seeds it; no home keeps today\'s', { skip: process.platform === 'win32' && 'a POSIX fence: its paths are posix joins (review of #1816, P3-1)' }, () => {
  const home = editorHomeDir(ROOT, 'slot2')!;
  const rules = writeLockArgs({ root: ROOT, runtimeDir: '/run/user/1000', home });
  const f = linuxEditorFenceFor(rules, ROOT, 'enforce', home)!;
  assert.deepEqual(f.env, { HOME: home, UNITY_MCP_STATUS_DIR: path.join(home, '.unity-mcp') });
  assert.equal(f.seedFrom, path.posix.join(ROOT, 'home'));
  assert.ok(f.args.includes(path.join(home, '.config', 'unity3d')) && f.args.includes(path.join(home, '.local', 'share', 'unity3d')), 'the rules grant this home\'s prefs folders');
  assert.ok(f.args.includes(path.join(ROOT, 'home')), 'and keep the root child the workers write today');
  const shared = linuxEditorFenceFor(writeLockArgs({ root: ROOT, home: `${ROOT}/home` }), ROOT, 'enforce')!;
  assert.deepEqual(shared.env, { HOME: `${ROOT}/home`, UNITY_MCP_STATUS_DIR: `${ROOT}/home/.unity-mcp` });
  assert.equal(shared.seedFrom, undefined);
  assert.notEqual(linuxEditorFenceFor(rules, ROOT, 'enforce', editorHomeDir(ROOT, 'slot3'))!.env.HOME, f.env.HOME);
});

test('macOS: each sandbox\'s profile names its own home, HOME and CFFIXED_USER_HOME are it, and the rest of the profile is today\'s', { skip: process.platform === 'win32' && 'a POSIX fence: its paths are posix joins (review of #1816, P3-1)' }, () => {
  const worker: WorkerFence = { kind: 'seatbelt', root: ROOT, home: '/Users/u', darwinTemp: '/private/var/folders/x/T', darwinCache: '/private/var/folders/x/C', open: ['sandboxes', 'tmp', 'home'] };
  const one = editorHomeDir(ROOT, 'slot1')!;
  const two = editorHomeDir(ROOT, 'slot2')!;
  const f = macEditorFenceFor(worker, 'enforce', one)!;
  assert.deepEqual(f.env, { HOME: one, CFFIXED_USER_HOME: one, UNITY_MCP_STATUS_DIR: path.join(one, '.unity-mcp') });
  assert.equal(f.profile, seatbeltProfile({ ...worker, extraWritable: [one] }), 'built for this start, naming this home');
  assert.match(f.profile, new RegExp(`\\(subpath "${one}"\\)`));
  assert.doesNotMatch(f.profile, new RegExp(`\\(subpath "${two}"\\)`));
  assert.notEqual(macEditorFenceFor(worker, 'enforce', two)!.profile, f.profile);
  assert.equal(macEditorFenceFor(worker, 'warn', one)!.warn, true);
  const shared = macEditorFenceFor(worker, 'enforce')!;
  assert.deepEqual(shared.env, { HOME: `${ROOT}/home`, CFFIXED_USER_HOME: `${ROOT}/home`, UNITY_MCP_STATUS_DIR: `${ROOT}/home/.unity-mcp` });
  assert.equal(shared.profile, seatbeltProfile({ ...worker, extraWritable: [`${ROOT}/home`] }));
});

test('Windows: the Low fence of a sandbox has APPDATA, LOCALAPPDATA, USERPROFILE and the status folder in its own home; the rest is the base fence\'s', () => {
  const base: LowEditorFence = { launcher: 'L', unityDir: 'U', licensingIpc: 'ipc', gitDir: 'G', env: { APPDATA: 'shared-a', LOCALAPPDATA: 'shared-l', USERPROFILE: 'shared', UNITY_MCP_STATUS_DIR: 'shared-s', FOO: 'bar' } };
  const home = editorHomeDir(ROOT, 'slot2')!;
  const f = lowEditorFenceIn(base, home);
  assert.deepEqual(f.env, { APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), USERPROFILE: home, UNITY_MCP_STATUS_DIR: path.join(home, '.unity-mcp'), FOO: 'bar' });
  assert.equal(f.launcher, 'L');
  assert.equal(f.unityDir, 'U');
  assert.equal(f.licensingIpc, 'ipc');
  assert.equal(f.gitDir, 'G');
  assert.equal(base.env.APPDATA, 'shared-a', 'the base fence, which every sandbox shares, is not changed');
  // The same keys as the root-wide env the daemon makes (lowIntegrity.ts lowEnv), so the shared fallback and a slot's differ in the folder only.
  assert.deepEqual(Object.keys(f.env).sort(), ['APPDATA', 'FOO', 'LOCALAPPDATA', 'UNITY_MCP_STATUS_DIR', 'USERPROFILE']);
});

test('the daemon: editor starts get the sandbox\'s fence on every OS, and an editor home that cannot be made keeps the shared one', () => {
  const daemon = read('./daemon.ts');
  const sandboxes = read('./sandboxes.ts');
  assert.match(sandboxes, /fence: fence && \(\(\) => fence\(sb\.id\)\)/, 'each sandbox\'s editor asks for its own fence');
  assert.match(daemon, /\(sandbox\) => this\.editorFence\(sandbox\)/);
  const fence = daemon.slice(daemon.indexOf('private editorFence(sandbox?: string)'), daemon.indexOf('private macEditorMemo'));
  assert.match(fence, /this\.macEditorFence\(sandbox\)/);
  assert.match(fence, /this\.linuxEditorFence\(sandbox\)/);
  assert.match(fence, /lowEditorFenceIn\(ed, home\)/);
  const own = daemon.slice(daemon.indexOf('private ownEditorHome('), daemon.indexOf('private macEditorMemo'));
  assert.match(own, /ensureEditorHome\(root, sandbox/);
  assert.match(own, /if \(home\) addMcpStatusDir\(editorStatusDir\(home\)\)/, 'its status folder is read from this start');
  assert.match(daemon.slice(daemon.indexOf('private macEditorFence(sandbox'), daemon.indexOf('private linuxEditorMemo')), /if \(!home\) return base;/, 'macOS: no own home, the shared fence');
  assert.match(daemon.slice(daemon.indexOf('private linuxEditorFence(sandbox'), daemon.indexOf('private linuxEditorBase')), /if \(!home\) return base;/, 'Linux: no own home, the shared fence');
  assert.match(daemon, /this\.lockRules\(root, home, !!this\.lockMemo\?\.transcripts\), root, 'enforce', home\)/, 'Linux: the rules are made for the slot\'s home');
});

test('status folders: the daemon reads every slot\'s own folder and the shared one, and each editor is found where it writes', (t) => {
  const dir = tmp(t);
  const shared = path.join(dir, 'home', '.unity-mcp');
  const slotA = editorStatusDir(path.join(dir, 'home', 'editors', 'slotA'));
  const slotB = editorStatusDir(path.join(dir, 'home', 'editors', 'slotB'));
  const projA = path.join(dir, 'sandboxes', 'slotA');
  const projB = path.join(dir, 'sandboxes', 'slotB');
  const old = path.join(dir, 'sandboxes', 'old');
  for (const d of [shared, slotA, slotB]) fs.mkdirSync(d, { recursive: true });
  const status = (d: string, project: string, port: number, at: number) => {
    const f = path.join(d, `unity-mcp-status-${port}.json`);
    fs.writeFileSync(f, JSON.stringify({ project_path: path.join(project, 'Assets'), unity_port: port, reloading: false, last_heartbeat: new Date(at).toISOString() }));
    fs.utimesSync(f, at / 1000, at / 1000);
  };
  const now = Date.now();
  status(slotA, projA, 6401, now);
  status(slotB, projB, 6402, now);
  status(shared, old, 6400, now); // an editor started before the update, still writing the shared folder
  for (const d of [shared, slotA, slotB]) addMcpStatusDir(d);
  addMcpStatusDir(slotA); // each once
  const dirs = mcpStatusDirs();
  for (const d of [shared, slotA, slotB]) assert.equal(dirs.filter((x) => path.resolve(x) === path.resolve(d)).length, 1, d);
  assert.equal(bridgeInfo(projA).port, 6401);
  assert.equal(bridgeInfo(projB).port, 6402);
  assert.equal(bridgeInfo(old).port, 6400, 'an editor started before the update is still found');
  assert.equal(bridgeUpSince(projA, now - 10_000), true);
  assert.equal(bridgeUpSince(path.join(dir, 'sandboxes', 'none'), undefined), false);
});

test('Linux seeding: a home with no prefs takes the shared home\'s plain prefs file first, the real home\'s otherwise, and keeps its own', (t) => {
  const dir = tmp(t);
  const real = path.join(dir, 'real');
  const shared = path.join(dir, 'ffw', 'home');
  const mk = (base: string, rel: string[], text: string) => {
    fs.mkdirSync(path.join(base, ...rel), { recursive: true });
    fs.writeFileSync(path.join(base, ...rel, 'prefs'), text);
  };
  mk(real, ['.local', 'share', 'unity3d'], 'real editor prefs');
  mk(real, ['.config', 'unity3d'], 'real global prefs');
  mk(shared, ['.local', 'share', 'unity3d'], 'shared editor prefs');
  const home = path.join(dir, 'ffw', 'home', 'editors', 'slot2');
  const r = seedLinuxEditorHome(home, real, undefined, shared);
  assert.equal(r.seeded.length, 2);
  assert.equal(fs.readFileSync(path.join(home, '.local', 'share', 'unity3d', 'prefs'), 'utf8'), 'shared editor prefs', 'the shared home\'s prefs are the ones editors had');
  assert.equal(fs.readFileSync(path.join(home, '.config', 'unity3d', 'prefs'), 'utf8'), 'real global prefs', 'what the shared home lacks, the real home gives');
  fs.writeFileSync(path.join(home, '.local', 'share', 'unity3d', 'prefs'), 'its own');
  assert.deepEqual(seedLinuxEditorHome(home, real, undefined, shared).seeded, [], 'once: a prefs file already there is kept');
  assert.equal(fs.readFileSync(path.join(home, '.local', 'share', 'unity3d', 'prefs'), 'utf8'), 'its own');
  // No shared prefs given: as before.
  const other = path.join(dir, 'ffw', 'home', 'editors', 'slot3');
  seedLinuxEditorHome(other, real);
  assert.equal(fs.readFileSync(path.join(other, '.local', 'share', 'unity3d', 'prefs'), 'utf8'), 'real editor prefs');
});

test('Linux seeding: a link a worker planted as the shared home\'s prefs file is not read; the real home seeds', { skip: process.platform === 'win32' && 'a file symlink needs a privilege the run lacks' }, (t) => {
  const dir = tmp(t);
  const real = path.join(dir, 'real');
  const shared = path.join(dir, 'ffw', 'home');
  fs.mkdirSync(path.join(real, '.local', 'share', 'unity3d'), { recursive: true });
  fs.writeFileSync(path.join(real, '.local', 'share', 'unity3d', 'prefs'), 'real editor prefs');
  fs.writeFileSync(path.join(dir, 'secret'), 'the person\'s secret');
  fs.mkdirSync(path.join(shared, '.local', 'share', 'unity3d'), { recursive: true });
  fs.symlinkSync(path.join(dir, 'secret'), path.join(shared, '.local', 'share', 'unity3d', 'prefs'));
  const home = path.join(shared, 'editors', 'slot2');
  seedLinuxEditorHome(home, real, undefined, shared);
  assert.equal(fs.readFileSync(path.join(home, '.local', 'share', 'unity3d', 'prefs'), 'utf8'), 'real editor prefs');
});
