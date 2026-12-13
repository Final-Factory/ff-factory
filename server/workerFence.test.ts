import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildOptions, type LaunchSpec } from './launch.ts';
import { SANDBOX_EXEC, fenceEnv, fenceFor, fencedArgv, ownTranscriptOf, seatbeltProfile, sessionIdOf, slotFenceFor, slotForHome, TASK_RULES, type WorkerFence } from './workerFence.ts';
import type { SlotScope } from '../machine/slotFence.ts';
import { ensureReadBackDirs, LOGIN_LABEL_ON_SYSTEM_DRIVE, loginFenceFiles, judgeReadProbe, READ_PROBE_SCRIPT, readFenceMode, readFenceModeFile, readFenceOnHeld, readFenceProbeTargets, readRulesForNewRun, secretsDirs, writeInPlace, writeReadFenceMode } from '../machine/readFence.ts';
import { ensureSlotHome, projectSlug } from './claudeHome.ts';
import { tmpDir } from './testTmp.ts';

const F: WorkerFence = { kind: 'seatbelt', root: '/Users/p/ffw', home: '/Users/p', darwinTemp: '/private/var/folders/xx/T', darwinCache: '/private/var/folders/xx/C' };

test('fenceFor: off unless the setting is "seatbelt" on a Mac with a root and sandbox-exec', () => {
  const base = { setting: 'seatbelt', root: '/r', platform: 'darwin' as const, home: '/h', exists: () => true, getconf: (n: string) => `/t/${n}` };
  assert.equal(fenceFor({ ...base, setting: undefined }), undefined);
  assert.equal(fenceFor({ ...base, setting: 'other' }), undefined);
  assert.equal(fenceFor({ ...base, platform: 'linux' }), undefined);
  assert.equal(fenceFor({ ...base, platform: 'win32' }), undefined);
  assert.equal(fenceFor({ ...base, root: undefined }), undefined);
  assert.equal(fenceFor({ ...base, exists: () => false }), undefined);
  const f = fenceFor(base);
  assert.equal(f?.kind, 'seatbelt');
  // fenceFor resolves what getconf answers (a missing folder by path.resolve), so off macOS '/t/...' gains a drive (w5808)
  assert.equal(f?.darwinTemp, path.resolve('/t/DARWIN_USER_TEMP_DIR'));
});

test('the profile opens only the root folders workers write: no blanket root, no portal, instances or runners (w5569)', () => {
  const p = seatbeltProfile(F);
  assert.ok(!p.includes('(subpath "/Users/p/ffw")'), 'no blanket grant of the root');
  for (const c of ['tmp', 'sandboxes', 'repo', 'cache', 'tools']) assert.ok(p.includes(`(subpath "${path.posix.join('/Users/p/ffw', c)}")`), c);
  for (const c of ['instances', 'demos', 'ben-factory', 'ffu-runners']) assert.ok(!p.includes(path.posix.join('/Users/p/ffw', c)), c);
  const back = p.lastIndexOf('(deny file-link file-write*\n');
  for (const c of ['daemon', 'secrets']) assert.ok(p.indexOf(path.posix.join('/Users/p/ffw', c)) > back, `${c} only in the read-only block`);
  const f = fenceFor({ setting: 'seatbelt', root: '/r', platform: 'darwin', home: '/h', exists: () => true, getconf: (n) => `/t/${n}`, workFolders: [path.join('/r', 'work', 'temp'), path.join('/r', 'secrets', 'x')] });
  assert.ok(f?.open?.includes('work') && f.open.includes('tmp'));
  assert.ok(!f?.open?.includes('secrets') && !f?.open?.includes('daemon'));
});

test('the profile refuses every write, then allows the worker folders, then takes the daemon and secrets back', () => {
  const p = seatbeltProfile(F);
  const at = (s: string) => {
    const i = p.indexOf(s);
    assert.ok(i >= 0, `missing: ${s}`);
    return i;
  };
  assert.ok(at('(allow default)') < at('(deny file-write*)'));
  assert.ok(at('(deny file-write*)') < at('(subpath "/Users/p/ffw/tmp")'));
  const back = p.lastIndexOf('(deny file-link file-write*\n');
  assert.ok(back > at('(subpath "/Users/p/ffw/tmp")'), 'the read-only denies come after the worker folders (later rules win)');
  assert.ok(p.indexOf(`(subpath "${path.posix.join('/Users/p/ffw', 'repo')}")`) < back, 'the main clone stays writable: worktree git writes its index and objects there');
  for (const s of ['(subpath "/Users/p/ffw/daemon")', '(subpath "/Users/p/ffw/secrets")', '(literal "/Users/p/ffw/root.json")']) assert.ok(at(s) > back, s);
  // No blanket home or /tmp allowance: only named paths in them.
  assert.ok(!p.includes('(subpath "/Users/p")'));
  assert.ok(!p.includes('(subpath "/private/tmp")'));
  assert.ok(!p.includes('(subpath "/tmp")'));
  assert.ok(p.includes('(subpath "/Users/p/.ff-factory/unity-slots")'));
});

test('a path with a quote or backslash cannot break out of its SBPL string', () => {
  const p = seatbeltProfile({ ...F, root: '/Users/p/f"f\\w', extraWritable: ['/x") (allow file-write* (subpath "/']});
  assert.ok(p.includes('(subpath "/Users/p/f\\"f\\\\w/tmp")'));
  assert.ok(!p.includes('(subpath "/")'));
});

test('fencedArgv runs the command under sandbox-exec with the profile inline; fenceEnv moves Claude Code temp into the root', () => {
  const a = fencedArgv(F, '/bin/claude', ['--x']);
  assert.deepEqual([a[0], a[1], a[3], a[4]], [SANDBOX_EXEC, '-p', '/bin/claude', '--x']);
  assert.equal(a[2], seatbeltProfile(F));
  assert.deepEqual(fenceEnv(F), { CLAUDE_CODE_TMPDIR: '/Users/p/ffw/tmp/claude-code', DISABLE_AUTOUPDATER: '1', TMPPREFIX: '/Users/p/ffw/tmp/zsh' });
  // w5693/w5745: uv's folders come from sandboxUvEnv, inside the workers' cache, which the profile opens
  assert.ok(seatbeltProfile(F).includes('(subpath "/Users/p/ffw/cache")'), 'the workers\' cache is open');
});

test('buildOptions sets spawnClaudeCodeProcess only for a fenced spec', () => {
  const spec = { cwd: '.', settingSources: [], append: '', strictMcp: true, guard: { id: 'slotX', ownPath: '.', protectedPaths: [] } } as unknown as LaunchSpec;
  assert.equal(buildOptions(spec, {}, {}).spawnClaudeCodeProcess, undefined);
  assert.equal(typeof buildOptions({ ...spec, fence: F }, {}, {}).spawnClaudeCodeProcess, 'function');
});

// The kernel's own verdict, on a Mac only (CI runs on Linux).
// Inside a fenced worker a second sandbox is refused ("sandbox_apply: Operation not permitted", exit 71, m5, w5397).
const mac = process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC);
const nested = mac && spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status !== 0;
test('live: a fenced shell writes in the root and is refused outside it and in the read-only folders', { skip: (!mac && 'needs macOS sandbox-exec') || (nested && 'already inside a sandbox (a fenced worker): sandbox-exec cannot nest') }, () => {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'fence-root-'));
  const outside = fs.mkdtempSync(path.join(tmp, 'fence-out-'));
  fs.mkdirSync(path.join(root, 'daemon'));
  try {
    // The test's own temp sits in the Darwin temp folder, which the fence allows: give it none so `outside` is outside.
    const f: WorkerFence = { kind: 'seatbelt', root, home: fs.realpathSync(os.homedir()), darwinTemp: path.join(root, 'no-darwin-temp'), darwinCache: path.join(root, 'no-darwin-cache') };
    const sh = (cmd: string) => {
      const [c, ...a] = fencedArgv(f, '/bin/sh', ['-c', cmd]);
      return spawnSync(c, a, { encoding: 'utf8' });
    };
    assert.equal(sh(`echo ok > "${root}/in"`).status, 0);
    const out = sh(`echo no > "${outside}/out"`);
    assert.notEqual(out.status, 0);
    assert.match(out.stderr, /Operation not permitted/);
    assert.ok(!fs.existsSync(path.join(outside, 'out')));
    assert.notEqual(sh(`echo no > "${root}/daemon/x"`).status, 0);
    // w5543: the Medium agents' Claude folder, made or not, is read-only to a fenced worker
    fs.mkdirSync(path.join(root, 'claude-medium'));
    assert.notEqual(sh(`echo no > "${root}/claude-medium/settings.json"`).status, 0);
    assert.notEqual(sh(`mkdir -p "${root}/claude-medium/plugins"`).status, 0);
    // w5565: the daemon's and Medium agents' uv cache, made or not
    assert.notEqual(sh(`mkdir -p "${root}/cache-medium/uv"`).status, 0);
    fs.mkdirSync(path.join(root, 'cache-medium', 'uv'), { recursive: true });
    assert.notEqual(sh(`echo no > "${root}/cache-medium/uv/x"`).status, 0);
    assert.notEqual(sh(`ln -s "${outside}" "${root}/l" && echo no > "${root}/l/x"`).status, 0, 'a symlink out of the root is still outside');
    assert.ok(!fs.existsSync(path.join(outside, 'x')));
    assert.equal(sh(`cat "${root}/in" > /dev/null`).status, 0, 'reads are unchanged');
    // A sandbox is a worktree of <root>/repo, whose git data lives in the main clone: a fenced commit must work.
    const git = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, encoding: 'utf8' });
    git(root, 'init', '-q', '-b', 'master', 'repo');
    git(path.join(root, 'repo'), '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(path.join(root, 'repo'), 'worktree', 'add', '-q', path.join(root, 'sandboxes', 's1'), '-b', 's1');
    const c = sh(`cd "${root}/sandboxes/s1" && echo x > f && git add f && git -c user.name=t -c user.email=t@t commit -q -m t`);
    assert.equal(c.status, 0, `a commit in a sandbox worktree: ${c.stderr}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('w5546: the profile closes the daemon folder, secrets and root.json to reads, then gives back what workers read there', () => {
  const p = seatbeltProfile({ ...F, appDir: '/Users/p/ffw/daemon', readAllowed: ['/Users/p/ffw/daemon/gh-app/sessions/s1'] });
  const deny = p.indexOf('(deny file-read-data');
  const allow = p.indexOf('(allow file-read-data');
  assert.ok(deny > 0 && allow > deny, 'the read allow comes after the read deny (later rules win)');
  const denied = p.slice(deny, allow);
  for (const s of ['(subpath "/Users/p/ffw/daemon")', '(subpath "/Users/p/ffw/secrets")', '(literal "/Users/p/ffw/root.json")']) assert.ok(denied.includes(s), s);
  const back = p.slice(allow);
  for (const s of ['(subpath "/Users/p/ffw/daemon/logs")', '(subpath "/Users/p/ffw/daemon/src")', '(subpath "/Users/p/ffw/daemon/gh-app/bin")', '(subpath "/Users/p/ffw/daemon/unity-mcp")', '(literal "/Users/p/ffw/daemon/sandboxes.json")', '(subpath "/Users/p/ffw/daemon/gh-app/sessions/s1")', '(subpath "/Users/p/ffw/daemon/rust-1.94.0")'])
    assert.ok(back.includes(s), s);
  for (const s of ['tokens.json', 'daemon.json', '"/Users/p/ffw/daemon/hosts', 'root.json', 'root-backup.json', 'secrets']) assert.ok(!back.includes(s), `never given back: ${s}`);
  // Only file contents: stat and realpath of the closed paths still work (file-read-metadata is not denied).
  assert.ok(!p.includes('(deny file-read*'));
  // A daemon folder outside the root is closed to reads and writes too.
  const out = seatbeltProfile({ ...F, appDir: '/Users/p/.ff-factory' });
  assert.ok(out.slice(out.indexOf('(deny file-read-data'), out.indexOf('(allow file-read-data')).includes('(subpath "/Users/p/.ff-factory")'));
  assert.ok(out.includes('(allow file-read-data\n  (literal "/Users/p/.ff-factory")') || out.includes('(literal "/Users/p/.ff-factory")'));
});

test('live w5546: a fenced shell cannot read secrets, root.json or a closed daemon file, and reads the given-back ones', { skip: (!mac && 'needs macOS sandbox-exec') || (nested && 'already inside a sandbox (a fenced worker): sandbox-exec cannot nest') }, () => {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'fence-read-'));
  try {
    const d = path.join(root, 'daemon');
    for (const x of ['secrets', 'daemon/logs', 'daemon/gh-app/sessions/s1', 'daemon/gh-app/sessions/s2']) fs.mkdirSync(path.join(root, x), { recursive: true });
    for (const x of ['secrets/machine-token', 'root.json', 'daemon/daemon.json', 'daemon/gh-app/tokens.json', 'daemon/logs/daemon.log', 'daemon/gh-app/sessions/s1/tokens.json', 'daemon/gh-app/sessions/s2/tokens.json', 'daemon/sandboxes.json']) fs.writeFileSync(path.join(root, x), 'x');
    const f: WorkerFence = { kind: 'seatbelt', root, home: fs.realpathSync(os.homedir()), darwinTemp: path.join(root, 'no-t'), darwinCache: path.join(root, 'no-c'), appDir: d, readAllowed: [path.join(d, 'gh-app/sessions/s1')] };
    const reads = (rel: string) => {
      const [c, ...a] = fencedArgv(f, '/bin/sh', ['-c', `cat "${path.join(root, rel)}" > /dev/null`]);
      return spawnSync(c, a, { encoding: 'utf8' }).status === 0;
    };
    for (const rel of ['secrets/machine-token', 'root.json', 'daemon/daemon.json', 'daemon/gh-app/tokens.json', 'daemon/gh-app/sessions/s2/tokens.json']) assert.equal(reads(rel), false, `refused: ${rel}`);
    for (const rel of ['daemon/logs/daemon.log', 'daemon/sandboxes.json', 'daemon/gh-app/sessions/s1/tokens.json']) assert.equal(reads(rel), true, `read: ${rel}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w5546: with the read fence switched off the profile has no read rules; the write half stays', () => {
  const p = seatbeltProfile({ ...F, appDir: '/Users/p/ffw/daemon', readOff: true });
  assert.ok(!p.includes('(deny file-read-data'), 'no read deny');
  assert.match(p, /read fence is switched off/);
  assert.ok(p.includes('(deny file-write'), 'writes are still fenced');
});

test('w5546: writeInPlace keeps the file (same inode), so a Landlock grant or a Windows label on it holds; the marker and the given-back folders', (t) => {
  const dir = tmpDir('ffrf-', t);
  const f = path.join(dir, 'cleanup-facts.json');
  writeInPlace(f, '{"a":"long contents here"}');
  const ino = fs.statSync(f).ino;
  writeInPlace(f, '{"b":1}');
  assert.equal(fs.statSync(f).ino, ino, 'the same file');
  assert.equal(fs.readFileSync(f, 'utf8'), '{"b":1}', 'cut to the new length');
  assert.equal(readFenceMode(dir), 'off', 'off by default');
  // w6434 (B4 of #1193): Linux holds `on` at warn until `app` is the code link (the next test); the other OSes never hold it.
  assert.match(readFenceOnHeld(dir, 'linux') ?? '', /not the code link yet/);
  assert.equal(readFenceOnHeld(dir, 'darwin'), undefined);
  assert.equal(readFenceOnHeld(dir, 'win32'), undefined);
  writeReadFenceMode(dir, 'warn');
  assert.equal(readFenceMode(dir), 'warn');
  writeReadFenceMode(dir, 'on');
  assert.equal(readFenceMode(dir), 'on');
  fs.writeFileSync(readFenceModeFile(dir), 'garbage');
  assert.equal(readFenceMode(dir), 'off', 'anything else reads as off');
  writeReadFenceMode(dir, 'off');
  assert.equal(fs.existsSync(readFenceModeFile(dir)), false);
  ensureReadBackDirs(dir);
  for (const d of ['logs', 'rpc', 'unity-mcp', 'unity-slots', 'gh-app/bin', 'gh-app/sessions']) assert.ok(fs.statSync(path.join(dir, d)).isDirectory(), d);
});

test('w6434: Linux enforces on only behind the code link; read-fence-off takes the rules off the next run, with nobody at the machine', { skip: process.platform === 'win32' && 'needs symlinks (the code link is Linux only)' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w6434-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeReadFenceMode(dir, 'on');
  assert.equal(readRulesForNewRun(dir, true, 'linux'), false, 'no app at all: held');
  fs.mkdirSync(path.join(dir, 'app'));
  assert.match(readFenceOnHeld(dir, 'linux') ?? '', /not the code link yet/, 'a real app folder (the old layout): held');
  assert.equal(readRulesForNewRun(dir, true, 'linux'), false);
  assert.equal(readRulesForNewRun(dir, true, 'darwin'), true, 'macOS has no such hold');
  fs.rmSync(path.join(dir, 'app'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'code', 'app'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'elsewhere'));
  fs.symlinkSync('elsewhere', path.join(dir, 'app'));
  assert.match(readFenceOnHeld(dir, 'linux') ?? '', /not the code link yet/, 'a link to anything but code/app: held (w6443)');
  fs.rmSync(path.join(dir, 'app'));
  fs.symlinkSync(path.join('code', 'app'), path.join(dir, 'app'));
  assert.equal(readFenceOnHeld(dir, 'linux'), undefined, 'the code link: not held');
  assert.equal(readRulesForNewRun(dir, true, 'linux'), true, 'on, the link and a passing probe: the next run gets the read rules');
  assert.equal(readRulesForNewRun(dir, false, 'linux'), false, 'a probe that has not passed: warn');
  // The way back is only the mode file, as daemon_control read-fence-off writes it: read at each run's start, no restart.
  writeReadFenceMode(dir, 'off');
  assert.equal(readRulesForNewRun(dir, true, 'linux'), false, 'read-fence-off: the next run has no read rules');
  writeReadFenceMode(dir, 'warn');
  assert.equal(readRulesForNewRun(dir, true, 'linux'), false);
});

test('w5563: sessionIdOf reads the conversation a claude argv runs', () => {
  assert.equal(sessionIdOf(['--output-format', 'stream-json', '--resume', 'abcdef12-3456']), 'abcdef12-3456');
  assert.equal(sessionIdOf(['--session-id', '4476260e-3192-4e62-b3ac-23e3de4f85e4', '--verbose']), '4476260e-3192-4e62-b3ac-23e3de4f85e4');
  assert.equal(sessionIdOf(['--resume=abcdef12-3456']), 'abcdef12-3456');
  assert.equal(sessionIdOf(['--resume', '../../x"y']), undefined, 'no id that is not a file name (nor a regex)');
  assert.equal(sessionIdOf(['--verbose']), undefined);
});

test("w5563: the profile takes the Claude home's transcripts back after the root's open folders (w5569), but this conversation's own, and before the read-only folders", () => {
  const sid = '4476260e-3192-4e62-b3ac-23e3de4f85e4';
  const p = seatbeltProfile(F, { projects: '/Users/p/ffw/claude/projects', sid });
  const at = (s: string) => {
    const i = p.indexOf(s);
    assert.ok(i >= 0, `missing: ${s}`);
    return i;
  };
  const root = at('  (subpath "/Users/p/ffw/claude")');
  const deny = at('(deny file-link file-write* (subpath "/Users/p/ffw/claude/projects"))');
  const own = at(`(allow file-link file-write* (regex #"^/Users/p/ffw/claude/projects/[^/]+/${sid}\\.jsonl$") (regex #"^/Users/p/ffw/claude/projects/[^/]+/${sid}(/|$)"))`);
  assert.ok(root < deny && deny < own && own < at('(subpath "/Users/p/ffw/daemon")'), 'later rules win');
  assert.ok(!seatbeltProfile(F).includes('claude/projects'), 'no conversation named: no transcript rule');
  // regex characters in the path are escaped
  assert.ok(seatbeltProfile(F, { projects: '/Users/p.q/ffw/claude/projects', sid }).includes('^/Users/p\\.q/ffw/claude/projects/'));
});

test("w5563: ownTranscriptOf names the conversation in a Claude home inside the root, and makes the cwd's project folder first", (t) => {
  const root = fs.realpathSync(tmpDir('fence-own-', t));
  const f: WorkerFence = { ...F, root };
  const cwd = path.join(root, 'sandboxes', 's1');
  const env = { CLAUDE_CONFIG_DIR: path.join(root, 'claude') };
  const own = ownTranscriptOf(f, { args: ['--session-id', 'abcdef12-3456'], cwd, env });
  assert.deepEqual(own, { projects: path.join(root, 'claude', 'projects'), sid: 'abcdef12-3456' });
  assert.ok(fs.statSync(path.join(root, 'claude', 'projects', projectSlug(cwd))).isDirectory());
  assert.equal(ownTranscriptOf(f, { args: ['--session-id', 'abcdef12-3456'], cwd, env: { CLAUDE_CONFIG_DIR: '/elsewhere/claude' } }), undefined, 'a home outside the root is refused whole already');
  assert.equal(ownTranscriptOf(f, { args: [], cwd, env }), undefined);
});

test("w5616: ownTranscriptOf in a slot's own Claude home names the shared projects folder its link leads to", { skip: process.platform === 'win32' && 'the write lock is macOS and Linux; on Windows the transcript lock labels it (transcriptLabels.test.ts)' }, (t) => {
  const root = fs.realpathSync(tmpDir('fence-own-slot-', t));
  const f: WorkerFence = { ...F, root };
  const cwd = path.join(root, 'sandboxes', 's1');
  const shared = path.join(root, 'claude');
  const slot = ensureSlotHome(shared, 'slot1', undefined)!.dir;
  const args = ['--session-id', 'abcdef12-3456'];
  const own = ownTranscriptOf(f, { args, cwd, env: { CLAUDE_CONFIG_DIR: slot } });
  assert.deepEqual(own, { projects: path.join(shared, 'projects'), sid: 'abcdef12-3456' }, 'not <slot>/projects, which is only a link');
  assert.ok(fs.statSync(path.join(shared, 'projects', projectSlug(cwd))).isDirectory(), "the cwd's project folder is made in the shared transcripts");
  assert.deepEqual(ownTranscriptOf(f, { args, cwd, env: { CLAUDE_CONFIG_DIR: shared } }), own, 'the same rule as the shared home gives');
  // a projects link that leads outside the root is refused whole, as a home outside it is
  const outside = fs.realpathSync(tmpDir('fence-own-out-', t));
  const evil = path.join(shared, 'ff-slots', 'evil');
  fs.mkdirSync(evil);
  fs.symlinkSync(outside, path.join(evil, 'projects'), 'dir');
  assert.equal(ownTranscriptOf(f, { args, cwd, env: { CLAUDE_CONFIG_DIR: evil } }), undefined);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing made where the link leads');
  // review w7005: a link to elsewhere in the root gives no rule either, as on Linux (machine/writeLock.ts transcriptRules)
  const inRoot = path.join(root, 'cache');
  fs.mkdirSync(inRoot);
  const swapped = path.join(shared, 'ff-slots', 'swapped');
  fs.mkdirSync(swapped);
  fs.symlinkSync(inRoot, path.join(swapped, 'projects'), 'dir');
  assert.equal(ownTranscriptOf(f, { args, cwd, env: { CLAUDE_CONFIG_DIR: swapped } }), undefined);
  assert.deepEqual(fs.readdirSync(inRoot), [], 'nothing made where the link leads');
});

test("live w5563: a fenced process writes its own conversation's transcript and folder, and no other's", { skip: (!mac && 'needs macOS sandbox-exec') || (nested && 'already inside a sandbox (a fenced worker): sandbox-exec cannot nest') }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'fence-tx-')));
  try {
    const sid = '11111111-2222-4333-8444-555555555555';
    const other = '99999999-2222-4333-8444-555555555555';
    const f: WorkerFence = { kind: 'seatbelt', root, home: fs.realpathSync(os.homedir()), darwinTemp: path.join(root, 'no-darwin-temp'), darwinCache: path.join(root, 'no-darwin-cache') };
    const cwd = path.join(root, 'sandboxes', 's1');
    fs.mkdirSync(cwd, { recursive: true });
    const env = { CLAUDE_CONFIG_DIR: path.join(root, 'claude') };
    const dir = path.join(root, 'claude', 'projects', projectSlug(cwd));
    const own = ownTranscriptOf(f, { args: ['--resume', sid], cwd, env });
    fs.writeFileSync(path.join(dir, `${other}.jsonl`), 'theirs\n');
    const sh = (cmd: string) => {
      const [c, ...a] = fencedArgv(f, '/bin/sh', ['-c', cmd], own);
      return spawnSync(c, a, { encoding: 'utf8', cwd });
    };
    assert.equal(sh(`echo mine >> "${dir}/${sid}.jsonl"`).status, 0, 'its own transcript');
    assert.equal(sh(`mkdir -p "${dir}/${sid}/subagents" && echo x > "${dir}/${sid}/subagents/a.jsonl"`).status, 0, 'its own folder');
    assert.notEqual(sh(`echo planted >> "${dir}/${other}.jsonl"`).status, 0, "another conversation's transcript");
    assert.notEqual(sh(`rm "${dir}/${other}.jsonl"`).status, 0);
    assert.notEqual(sh(`mv "${dir}/${other}.jsonl" "${root}/stolen"`).status, 0);
    assert.notEqual(sh(`echo planted > "${dir}/new-conv-1234.jsonl"`).status, 0, 'a planted conversation');
    assert.notEqual(sh(`mkdir "${dir}/memory"`).status, 0, 'memory');
    assert.notEqual(sh(`mv "${root}/claude/projects" "${root}/claude/p2"`).status, 0, 'the projects folder itself');
    assert.equal(fs.readFileSync(path.join(dir, `${other}.jsonl`), 'utf8'), 'theirs\n');
    assert.equal(sh(`echo ok > "${root}/elsewhere"`).status, 0, 'the rest of the root as before');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w5562: the profile refuses signals except to the fence\'s own processes, after the file rules', () => {
  const p = seatbeltProfile(F);
  const deny = p.indexOf('(deny signal)');
  const allow = p.indexOf('(allow signal (target self) (target children) (target same-sandbox))');
  assert.ok(deny > 0 && allow > deny, 'the own-process allow comes after the deny (later rules win)');
  assert.ok(!/\(allow signal\)|target others/.test(p), 'no blanket signal allow');
});

// What a fenced shell may signal (w5562). `outside` is a process the test starts itself, outside the fence: it stands
// for the daemon, Unity and the owner's apps, which a probe never signals.
test('live w5562: a fenced shell signals and kills its own children (job control too) and is refused every other process and launchd jobs', { skip: (!mac && 'needs macOS sandbox-exec') || (nested && 'already inside a sandbox (a fenced worker): sandbox-exec cannot nest') }, () => {
  const tmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'fence-sig-'));
  const outside = spawn('/bin/sleep', ['120'], { stdio: 'ignore' });
  const twin = spawn(SANDBOX_EXEC, ['-p', seatbeltProfile({ kind: 'seatbelt', root, home: fs.realpathSync(os.homedir()), darwinTemp: root, darwinCache: root }), '/bin/sleep', '120'], { stdio: 'ignore' });
  try {
    const f: WorkerFence = { kind: 'seatbelt', root, home: fs.realpathSync(os.homedir()), darwinTemp: root, darwinCache: root };
    const sh = (cmd: string) => {
      const [c, ...a] = fencedArgv(f, '/bin/bash', ['-c', cmd]);
      return spawnSync(c, a, { encoding: 'utf8', timeout: 30_000 });
    };
    const own = sh(['set -e', 'kill -0 $$', 'sleep 60 & c=$!', 'kill -0 $c; kill -TERM $c; r=0; wait $c || r=$?; [ "$r" = 143 ]', 'set -m; sleep 60 & kill %1; wait %1 || true', `"${process.execPath}" -e "const c=require('child_process').spawn('sleep',['60']);setTimeout(()=>c.kill('SIGKILL'),200);c.on('exit',(x,s)=>process.exit(s==='SIGKILL'?0:1))"`].join('\n'));
    assert.equal(own.status, 0, `own children: ${own.stderr}`);
    const other = sh(`kill -0 ${outside.pid} 2>&1; echo rc=$?; kill -TERM ${outside.pid} 2>&1; echo rc=$?`);
    assert.match(other.stdout, /rc=1[\s\S]*rc=1/, `signals outside the fence: ${other.stdout}`);
    assert.equal(outside.exitCode, null, 'the outside process still runs');
    const tw = sh(`kill -0 ${twin.pid} 2>&1; echo rc=$?`);
    assert.match(tw.stdout, /rc=1/, `another fence with the same profile (another worker) is not this one: ${tw.stdout}`);
    const job = sh(`launchctl submit -l ff.w5562.test.$$ -- /usr/bin/touch "${root}/launchd-ran"; echo rc=$?; sleep 3`);
    assert.ok(!fs.existsSync(path.join(root, 'launchd-ran')), `launchctl submit ran a job outside the fence: ${job.stdout}`);
  } finally {
    outside.kill('SIGKILL');
    twin.kill('SIGKILL');
    spawnSync('/bin/launchctl', ['list'], { encoding: 'utf8' }).stdout.split('\n').filter((l) => l.includes('ff.w5562.test.')).forEach((l) => spawnSync('/bin/launchctl', ['remove', l.split('\t')[2]]));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w5659: preference writes through cfprefsd are refused only when prefDeny is set, and ~/Library/Preferences stays a file deny', () => {
  assert.ok(!seatbeltProfile(F).includes('user-preference-write'), 'off unless daemon.json workerPrefFence is true');
  const p = seatbeltProfile({ ...F, prefDeny: true });
  assert.ok(p.includes('(deny user-preference-write)'));
  // cfprefsd lets a client write when it may write preferences OR the plist's file (measured on m5), so the rule needs the
  // file deny of ~/Library/Preferences: no allow may open that folder.
  assert.ok(!/\(allow file-write\*[^)]*\(subpath "\/Users\/p\/Library\/Preferences"\)/.test(p));
  assert.ok(!p.includes('(subpath "/Users/p/Library")'));
  assert.ok(!/\(allow user-preference-write/.test(p));
  const on = fenceFor({ setting: 'seatbelt', root: '/', home: '/', platform: 'darwin', prefDeny: true, exists: () => true, getconf: () => '/' });
  assert.equal(on?.prefDeny, true);
  const off = fenceFor({ setting: 'seatbelt', root: '/', home: '/', platform: 'darwin', exists: () => true, getconf: () => '/' });
  assert.equal(off?.prefDeny, undefined);
});

test('w5546 lockout review B3: a Dev Drive install\'s secrets in the host folder are closed too, on every OS', () => {
  // secretsDirs runs on every OS with that OS's paths: '/r' resolves to V:\r on Windows (w5808), so the expectations resolve too.
  const r = (p: string) => path.resolve(p);
  assert.deepEqual(secretsDirs('/r'), [r('/r/secrets')]);
  assert.deepEqual(secretsDirs('/r', '/r/secrets/machine-token'), [r('/r/secrets')], 'the same folder once');
  assert.deepEqual(secretsDirs('/r', '/host/ffw/secrets/machine-token'), [r('/r/secrets'), r('/host/ffw/secrets')], 'the host folder (LothDesktop: D:\\work\\ffw\\secrets for root V:\\ffw)');
  assert.deepEqual(secretsDirs('/r', '/home/p/token'), [r('/r/secrets')], 'a token file in a folder not named secrets never closes that folder');
  if (process.platform === 'win32') assert.deepEqual(secretsDirs('V:\\ffw', 'D:\\work\\ffw\\Secrets\\machine-token'), ['V:\\ffw\\secrets', 'D:\\work\\ffw\\Secrets'], "LothDesktop's own layout, any case");
  // The profile is built on macOS only, where secretsDirs answers POSIX paths; on Windows it answers drive paths (above), so
  // the test hands the profile what macOS would get (w5808).
  const macDirs = path.sep === '/' ? secretsDirs(F.root, '/Volumes/host/ffw/secrets/machine-token') : ['/Users/p/ffw/secrets', '/Volumes/host/ffw/secrets'];
  const p = seatbeltProfile({ ...F, secretsDirs: macDirs });
  const deny = p.slice(p.indexOf('(deny file-read-data'), p.indexOf('(allow file-read-data'));
  assert.ok(deny.includes('(subpath "/Volumes/host/ffw/secrets")'), deny);
  assert.equal(deny.split('(subpath "/Users/p/ffw/secrets")').length, 2, '<root>/secrets once');
});

test('w5639: <root>/steam (steamcmd\'s cached login, the upload config) is read-denied on every OS, and only it', async () => {
  const { DAEMON_ONLY_CHILDREN } = await import('./claudeHome.ts');
  const { readLockArgs } = await import('../machine/writeLock.ts');
  const { NO_READ_UP, noReadUpTargets } = await import('../machine/lowIntegrity.ts');
  const { daemonOnlyDirs } = await import('../machine/readFence.ts');
  assert.deepEqual([...DAEMON_ONLY_CHILDREN], ['steam', 'tmp-daemon']);
  // macOS: in the deny block, absent from the allow block; steam-lobby-gate (the lobby gate's folder) is no subpath of it.
  const p = seatbeltProfile(F);
  const deny = p.slice(p.indexOf('(deny file-read-data'), p.indexOf('(allow file-read-data'));
  const allow = p.slice(p.indexOf('(allow file-read-data'));
  const sub = `(subpath ${JSON.stringify(path.posix.join(F.root, 'steam'))})`;
  assert.ok(deny.includes(sub), deny);
  assert.ok(!/steam/.test(allow), allow);
  assert.ok(!deny.includes('steam-lobby-gate'), "the lobby gate's folder, which workers write, stays readable");
  assert.ok(seatbeltProfile({ ...F, readOff: true }).includes(sub), 'read-fence-off keeps the write deny');
  assert.ok(!/\(deny file-read-data/.test(seatbeltProfile({ ...F, readOff: true })), 'read-fence-off: no read rules, steam included (the recovery route)');
  // Linux: a --no-read, never a --read.
  const root = path.resolve('/home/u/ffw');
  const a = readLockArgs({ root });
  const steam = path.join(root, 'steam');
  assert.ok(a.some((x, i) => x === steam && a[i - 1] === '--no-read'), a.join(' '));
  assert.ok(!a.some((x, i) => a[i - 1] === '--read' && (x === steam || x.startsWith(steam + path.sep))), a.join(' '));
  // Windows: No-Read-Up on the folder (inherited by everything in it), only when it is there; the same list openNoReadUp
  // walks to take the labels off at read-fence-off.
  const W = 'F:\\ffw';
  const there = new Set([W + '\\daemon', W + '\\secrets', W + '\\steam', W + '\\steam-lobby-gate']);
  const stat = (x: string) => (there.has(x.replace(/\//g, '\\')) ? ('dir' as const) : undefined);
  const t = noReadUpTargets({ root: W, appDir: W + '\\daemon', allowBack: [], stat });
  const s = t.find((x) => x.path.replace(/\//g, '\\') === W + '\\steam');
  assert.equal(s?.sddl, NO_READ_UP.dir, JSON.stringify(t));
  assert.ok(!t.some((x) => /steam-lobby-gate/.test(x.path)));
  assert.ok(!noReadUpTargets({ root: W, appDir: W + '\\daemon', allowBack: [], stat: (x) => (/steam/.test(x) ? undefined : stat(x)) }).some((x) => /steam/.test(x.path)), 'a machine without steam: no target');
  // The probe: steam is a closed path once it exists.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsteam-'));
  try {
    const r = path.join(dir, 'ffw');
    fs.mkdirSync(path.join(r, 'daemon', 'logs'), { recursive: true });
    assert.ok(!readFenceProbeTargets({ root: r, appDir: path.join(r, 'daemon'), secrets: [], allowBack: ['logs'] }).closed.some((x) => /steam/.test(x)));
    fs.mkdirSync(path.join(r, 'steam'));
    fs.mkdirSync(path.join(r, 'steam-lobby-gate'));
    fs.writeFileSync(path.join(r, 'steam', 'config.json'), '{}');
    fs.writeFileSync(path.join(r, 'steam-lobby-gate', 'x.json'), '{}');
    assert.deepEqual(daemonOnlyDirs(r), [path.join(r, 'steam'), path.join(r, 'tmp-daemon')]);
    const t2 = readFenceProbeTargets({ root: r, appDir: path.join(r, 'daemon'), secrets: [], allowBack: ['logs'], linux: false });
    assert.deepEqual(t2.closed, [path.join(r, 'steam')]);
    // Linux: Landlock cannot refuse the folder's own open (its parents' READ_DIR is inherited), so the probe opens its files.
    assert.deepEqual(readFenceProbeTargets({ root: r, appDir: path.join(r, 'daemon'), secrets: [], allowBack: ['logs'], linux: true }).closed, [path.join(r, 'steam', 'config.json')]);
    // w5747: the owner's secrets are closed targets too (existing ones; on Linux the files inside a folder).
    const ssh = path.join(dir, 'home', '.ssh');
    fs.mkdirSync(ssh, { recursive: true });
    fs.writeFileSync(path.join(ssh, 'id_ed25519'), 'x');
    const owner = [ssh, path.join(dir, 'home', '.mozilla')];
    assert.deepEqual(readFenceProbeTargets({ root: r, appDir: path.join(r, 'daemon'), secrets: [], allowBack: ['logs'], linux: false, owner }).closed, [path.join(r, 'steam'), ssh]);
    assert.deepEqual(readFenceProbeTargets({ root: r, appDir: path.join(r, 'daemon'), secrets: [], allowBack: ['logs'], linux: true, owner }).closed, [path.join(r, 'steam', 'config.json'), path.join(ssh, 'id_ed25519')]);
    if (process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC)) {
      // Under the real profile: steam's folder and its config.json refused, the lobby gate's file open.
      const real = fs.realpathSync(r);
      const fence: WorkerFence = { ...F, root: real, home: os.homedir(), appDir: path.join(real, 'daemon') };
      const want = { closed: [path.join(real, 'steam'), path.join(real, 'steam', 'config.json')], open: [path.join(real, 'steam-lobby-gate', 'x.json'), path.join(real, 'daemon', 'logs')] };
      const [cmd, ...args] = fencedArgv(fence, process.execPath, ['-e', READ_PROBE_SCRIPT, ...want.closed, ...want.open]);
      const f = spawnSync(cmd, args, { encoding: 'utf8' });
      if (!/sandbox_apply/.test(f.stderr)) assert.deepEqual(judgeReadProbe(want, f.stdout), { wronglyRefused: [], leftOpen: [], unknown: [] }, f.stdout + f.stderr);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w5546 lockout review B1: the probe opens each path without reading it and says what would lock workers out', (tc) => {
  const dir = tmpDir('ffprobe-', tc);
  const root = path.join(dir, 'ffw');
  const app = path.join(root, 'daemon');
  for (const d of ['secrets', 'daemon/logs', 'daemon/gh-app', 'daemon/app/machine']) fs.mkdirSync(path.join(root, d), { recursive: true });
  for (const f of ['secrets/machine-token', 'root.json', 'daemon/daemon.json', 'daemon/gh-app/tokens.json', 'daemon/app/machine/ghApp.ts', 'daemon/pause.json']) fs.writeFileSync(path.join(root, f), 'x');
  const t = readFenceProbeTargets({ root, appDir: app, secrets: [path.join(root, 'secrets')], tokenFile: path.join(root, 'secrets/machine-token'), allowBack: ['logs', 'pause.json', 'missing.json'], linux: false });
  // path.relative answers in the OS's separator (backslashes on Windows, w5808): compare with forward slashes.
  const rel = (p: string) => path.relative(root, p).split(path.sep).join('/');
  assert.deepEqual(t.closed.map(rel), ['secrets', 'secrets/machine-token', 'root.json', 'daemon/daemon.json', 'daemon/gh-app/tokens.json']);
  assert.deepEqual(t.open.map(rel), ['daemon/logs', 'daemon/pause.json', 'daemon/app/machine/ghApp.ts'], 'only paths that are there');
  // The probe program itself, unfenced here: everything opens. A file it may not open answers `refused`.
  const r = spawnSync(process.execPath, ['-e', READ_PROBE_SCRIPT, ...t.closed, ...t.open], { encoding: 'utf8' });
  const v = judgeReadProbe(t, r.stdout);
  assert.deepEqual(v.wronglyRefused, []);
  assert.equal(v.leftOpen.length, t.closed.length, 'unfenced, nothing is closed');
  assert.deepEqual(judgeReadProbe(t, `0 refused\n1 refused\n2 refused\n3 refused\n4 refused\n5 ok\n6 refused\n`), { wronglyRefused: [t.open[1]], leftOpen: [], unknown: [`${t.open[2]} (no answer)`] });
  if (process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC)) {
    // Under the real profile: the closed paths refused, the given-back ones open.
    const fence: WorkerFence = { ...F, root: fs.realpathSync(root), home: os.homedir(), appDir: fs.realpathSync(app) };
    const real = readFenceProbeTargets({ root: fence.root, appDir: fence.appDir!, secrets: [path.join(fence.root, 'secrets')], allowBack: ['logs', 'pause.json'], linux: false });
    const [cmd, ...args] = fencedArgv(fence, process.execPath, ['-e', READ_PROBE_SCRIPT, ...real.closed, ...real.open]);
    const f = spawnSync(cmd, args, { encoding: 'utf8' });
    // Already inside a Seatbelt (a fenced agent's shell), a nested profile cannot apply; the daemon then judges every path unknown.
    if (/sandbox_apply/.test(f.stderr)) return;
    assert.deepEqual(judgeReadProbe(real, f.stdout), { wronglyRefused: [], leftOpen: [], unknown: [] }, f.stdout + f.stderr);
  }
});

test("w5559: a Claude login on a Windows system drive is closed only on BEAST; LothDesktop's C: is left out", () => {
  const files = [path.win32.join('C:\\', 'Users', 'x', '.claude', '.credentials.json'), path.win32.join('V:\\', 'ffw', 'claude-medium', '.credentials.json')];
  const onC = (p: string) => /^c:/i.test(p);
  assert.deepEqual([...LOGIN_LABEL_ON_SYSTEM_DRIVE], ['beast']);
  assert.deepEqual(loginFenceFiles(files, { platform: 'win32', machineId: 'beast', onSystemDrive: onC }), { closed: files, left: [] });
  assert.deepEqual(loginFenceFiles(files, { platform: 'win32', machineId: 'lothdesktop', onSystemDrive: onC }), { closed: [files[1]], left: [files[0]] });
  assert.deepEqual(loginFenceFiles(files, { platform: 'win32', onSystemDrive: onC }), { closed: [files[1]], left: [files[0]] }, 'no id: the system drive stays untouched');
  const unix = ['/home/x/.claude/.credentials.json'];
  assert.deepEqual(loginFenceFiles(unix, { platform: 'linux', machineId: 'biscuit', onSystemDrive: () => true }), { closed: unix, left: [] });
});

test('w5559: the Seatbelt profile closes a login file given with the secrets, inside its read deny', () => {
  const login = '/Users/p/.claude/.credentials.json';
  const p = seatbeltProfile({ ...F, secretsDirs: [login] });
  const deny = p.indexOf('(deny file-read-data');
  const at = p.indexOf(`(subpath "${login}")`);
  assert.ok(deny >= 0 && at > deny && at < p.indexOf('(allow file-read-data', deny), p);
});

test('seatbeltProfile: owner secrets deny the Keychain mach services and preference writes, and go with readOff (w5560)', () => {
  const base = fenceFor({ setting: 'seatbelt', root: '/Users/p/ffw', platform: 'darwin', home: '/Users/p', exists: () => true, getconf: (n) => `/t/${n}` })!;
  const f: WorkerFence = { ...base, readDenied: ['/Users/p/Library/Keychains'], ownerSecrets: { mach: ['com.apple.authd', 'com.apple.SecurityServer'] } };
  const on = seatbeltProfile(f);
  assert.match(on, /\(deny mach-lookup \(global-name "com\.apple\.authd"\) \(global-name "com\.apple\.SecurityServer"\)\)/);
  assert.match(on, /\(deny user-preference-write\)/);
  assert.match(on, /\(subpath "\/Users\/p\/Library\/Keychains"\)/);
  const off = seatbeltProfile({ ...f, readOff: true });
  assert.doesNotMatch(off, /mach-lookup|user-preference-write|Library\/Keychains/);
  assert.doesNotMatch(seatbeltProfile(base), /user-preference-write/);
  // With w5659's workerPrefFence as well, the rule is written once; with the read fence off, workerPrefFence alone keeps it.
  assert.equal(seatbeltProfile({ ...f, prefDeny: true }).match(/deny user-preference-write/g)?.length, 1);
  assert.match(seatbeltProfile({ ...f, prefDeny: true, readOff: true }), /\(deny user-preference-write\)/);
});

const SLOT: SlotScope = {
  sandbox: 'slot2',
  closed: ['claude', 'gamedata', 'nightly-history', 'sandboxes', 'test-history', 'tmp'],
  partly: { cache: ['slots'], home: ['workers', 'editors'] },
  own: ['/Users/p/ffw/sandboxes/slot2', '/Users/p/ffw/tmp/ffa-abc', '/Users/p/ffw/cache/slots/slot2', '/Users/p/ffw/home/workers/slot2'],
  claudeHome: '/Users/p/ffw/claude/ff-slots/slot2',
  claudeDir: '/Users/p/ffw/claude',
  projects: '/Users/p/ffw/claude/projects',
  wide: [],
  shut: ['/Users/p/ffw/cache/unity-slots/procs', '/Users/p/ffw/cache/unity-slots/shell-groups', '/Users/p/ffw/cache/unity-slots/zsh', '/Users/p/ffw/ffu-sandboxes/build-gate'],
};

test("w5616 the slot fence's profile: the closed children not opened whole, a peer's slot folders denied, its own allowed after, task ports fenced", () => {
  const plain = seatbeltProfile(F);
  const p = seatbeltProfile({ ...F, slot: SLOT });
  for (const c of ['tmp', 'sandboxes', 'gamedata']) {
    assert.ok(plain.includes(`(subpath "/Users/p/ffw/${c}")`), `without a slot ${c} is open (the control)`);
    assert.ok(!p.includes(`(subpath "/Users/p/ffw/${c}")`), `${c} is not open whole`);
  }
  assert.ok(p.includes('(subpath "/Users/p/ffw/cache")'), 'cache stays open but its slots');
  const deny = p.indexOf(`(deny file-link file-write* (subpath "/Users/p/ffw/cache/slots") (subpath "/Users/p/ffw/home/workers") (subpath "/Users/p/ffw/home/editors") ${SLOT.shut.map((d) => `(subpath "${d}")`).join(' ')})`);
  assert.ok(deny > 0, "the peers' slot folders in cache and home are denied");
  for (const d of [...SLOT.own, SLOT.claudeHome, SLOT.projects]) assert.ok(p.indexOf(`  (subpath "${d}")`, deny) > deny, `${d} is allowed after the deny`);
  for (const r of TASK_RULES) assert.ok(p.includes(r), r);
  assert.ok(!plain.includes('(deny mach-task-name)'), 'no task rules without a slot');
  // Under the transcript lock its own conversation's rules decide projects, so the slot block leaves it out.
  const own = seatbeltProfile({ ...F, slot: SLOT }, { projects: SLOT.projects, sid: '2e0b7acb-0000-4000-8000-000000000000' });
  const block = own.slice(own.indexOf(';; slot fence'), own.indexOf(')', own.indexOf('(allow file-link file-write*', own.indexOf(';; slot fence'))));
  assert.ok(!block.includes(SLOT.projects), 'projects is not granted whole under the transcript lock');
  // An agent not in its slot's Claude home keeps the whole claude folder but every slot's home (review w9113 B3), its own after.
  const open = seatbeltProfile({ ...F, slot: { ...SLOT, claudeOpen: true } });
  assert.ok(open.includes('(subpath "/Users/p/ffw/claude")'));
  const homes = open.indexOf('(deny file-link file-write* (subpath "/Users/p/ffw/claude/ff-slots"))');
  assert.ok(homes > open.indexOf('(subpath "/Users/p/ffw/claude")'), 'ff-slots is denied after claude is opened');
  assert.ok(open.indexOf(`(allow file-link file-write* (subpath "${SLOT.claudeHome}"))`) > homes, 'its own home is allowed after that');
  assert.ok(!p.includes('claude/ff-slots"))'), 'no such deny in its own home');
});

test('w5616 slotFenceFor (review w9113 B2): the anchored paths are granted, a folder with no anchor is left out', () => {
  const at = Object.fromEntries([...SLOT.own.slice(1), SLOT.claudeHome, SLOT.projects, ...SLOT.shut].map((d) => [d, `/private${d}`]));
  const f = slotFenceFor(F, { ...SLOT, at });
  assert.deepEqual(f.slot!.own, SLOT.own.slice(1).map((d) => `/private${d}`));
  assert.equal(f.slot!.claudeHome, `/private${SLOT.claudeHome}`);
  assert.deepEqual(f.slot!.shut, SLOT.shut.map((d) => `/private${d}`));
});

test("w5616 slotForHome: the slot's own Claude home keeps claude closed; any other home opens it, logged", () => {
  const s = { ...SLOT, claudeHome: path.resolve(SLOT.claudeHome) };
  const lines: string[] = [];
  assert.equal(slotForHome(s, s.claudeHome, (l) => lines.push(l)), s);
  assert.equal(slotForHome(s, undefined, (l) => lines.push(l)).claudeOpen, true);
  assert.equal(slotForHome(s, path.resolve('/Users/p/ffw/claude'), (l) => lines.push(l)).claudeOpen, true);
  assert.equal(lines.length, 2);
});
