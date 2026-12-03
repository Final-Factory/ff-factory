import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeLink } from './fsLink.ts';
import { ensureWindowsProfileDirs, ensureWorkerHome, gitconfigText, healWorkerHomes, isolationEnv, isolationParts, isolationSetting, orderedPath, pinnedRustupHome, SKILLS_MARKER, workerHomeDir, writeSkillsMarker, type WorkerHome } from './workerIsolation.ts';

// w7343: each sandbox worker's own home and configs (r411), on every OS.

test('the setting: off, or the parts in a fixed order; anything else is not a setting', () => {
  assert.equal(isolationSetting('off'), 'off');
  assert.equal(isolationSetting('path,configs'), 'configs+path');
  assert.equal(isolationSetting(' home + configs '), 'home', 'home carries configs');
  assert.equal(isolationSetting('configs+home+path'), 'home+path');
  assert.equal(isolationSetting('configs,configs'), 'configs');
  assert.equal(isolationSetting('configs,homes'), undefined);
  assert.equal(isolationSetting(''), undefined);
  assert.equal(isolationSetting(undefined), undefined);
  assert.deepEqual([...isolationParts('home+path')].sort(), ['home', 'path']);
  assert.equal(isolationParts('off').size, 0);
  assert.equal(isolationParts('bogus').size, 0);
  assert.equal(isolationParts(undefined).size, 0);
});

test('a worker home sits under <root>/home/workers; an id that cannot name a folder has none', () => {
  assert.equal(workerHomeDir('/w', 'slot1'), path.join('/w', 'home', 'workers', 'slot1'));
  assert.equal(workerHomeDir('/w', 'agent5'), path.join('/w', 'home', 'workers', 'agent5'));
  for (const bad of ['', '..', '../x', 'a/b', 'a\\b', 'con', 'NUL', 'com1', '-x', 'x'.repeat(65)]) assert.equal(workerHomeDir('/w', bad), undefined, bad);
});

test('the gitconfig: the identity when there is one, safe.directory under the root, the LFS filters', () => {
  const t = gitconfigText({ identity: { name: 'Final Factory', email: '481770+bryding@users.noreply.github.com' }, root: 'V:\\ffw\\' });
  assert.match(t, /\[user\]\n\tname = "Final Factory"\n\temail = "481770\+bryding@users\.noreply\.github\.com"\n/);
  assert.match(t, /\[safe\]\n\tdirectory = "V:\/ffw\/\*"\n/);
  assert.match(t, /\[filter "lfs"\]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n/);
  assert.doesNotMatch(gitconfigText({ root: '/home/ff/ffw' }), /\[user\]/);
  // a quote or a line break in a value cannot start a new key
  const odd = gitconfigText({ identity: { name: 'a"b\n[core]', email: 'e@x' }, root: '/r' });
  assert.match(odd, /\tname = "a\\"b \[core\]"\n/);
});

test('ensureWorkerHome makes the home, its gh folder, the gitconfig and an empty .npmrc, and repeats safely', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w7343-'));
  try {
    const h = ensureWorkerHome(root, 'slot1', { name: 'Final Factory', email: 'f@x' });
    assert.equal(h.dir, path.join(root, 'home', 'workers', 'slot1'));
    assert.ok(fs.statSync(h.ghDir).isDirectory());
    assert.equal(fs.readFileSync(h.gitconfig, 'utf8'), gitconfigText({ identity: { name: 'Final Factory', email: 'f@x' }, root }));
    assert.equal(fs.readFileSync(h.npmrc, 'utf8'), '');
    // a worker's own .npmrc edits stay; the gitconfig is made again from what the portal says
    fs.writeFileSync(h.npmrc, 'fund=false\n');
    fs.writeFileSync(h.gitconfig, '[user]\n\tname = someone else\n');
    const again = ensureWorkerHome(root, 'slot1');
    assert.deepEqual(again, h);
    assert.equal(fs.readFileSync(h.npmrc, 'utf8'), 'fund=false\n');
    assert.equal(fs.readFileSync(h.gitconfig, 'utf8'), gitconfigText({ root }));
    // a folder where the gitconfig goes is left as it is, and the launch keeps today's environment
    fs.rmSync(h.gitconfig);
    fs.mkdirSync(h.gitconfig);
    assert.throws(() => ensureWorkerHome(root, 'slot1'), /is a folder/);
    assert.throws(() => ensureWorkerHome(root, '../x'), /cannot name a folder/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ensureWorkerHome never follows a link where the home or its gitconfig should be', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w7343-'));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'w7343-out-'));
  try {
    fs.mkdirSync(path.join(root, 'home', 'workers'), { recursive: true });
    try {
      fs.symlinkSync(elsewhere, path.join(root, 'home', 'workers', 'slot2'), 'junction');
    } catch {
      t.skip('no links on this machine');
      return;
    }
    assert.throws(() => ensureWorkerHome(root, 'slot2'), /is a link/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    // a junction a worker plants inside its own home (w7350's review): nothing is made through it, not even an empty folder
    const own = ensureWorkerHome(root, 'slot4');
    fs.rmSync(path.join(own.dir, '.config'), { recursive: true, force: true });
    fs.symlinkSync(elsewhere, path.join(own.dir, '.config'), 'junction');
    assert.throws(() => ensureWorkerHome(root, 'slot4'), /is a link/);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    // a file where a folder goes stops it too
    removeLink(path.join(own.dir, '.config'));
    fs.writeFileSync(path.join(own.dir, '.config'), '');
    assert.throws(() => ensureWorkerHome(root, 'slot4'), /is not a folder/);
    const h = ensureWorkerHome(root, 'slot3');
    const target = path.join(elsewhere, 'victim');
    fs.writeFileSync(target, 'keep');
    fs.rmSync(h.gitconfig);
    try {
      fs.symlinkSync(target, h.gitconfig, 'file');
    } catch {
      return; // file links need a privilege on Windows: the folder case above is the one a worker can make there
    }
    ensureWorkerHome(root, 'slot3');
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
    assert.equal(fs.lstatSync(h.gitconfig).isSymbolicLink(), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('PATH: the person\'s home entries move to the end, once each; nothing is dropped', () => {
  const win = 'C:\\Users\\loth\\AppData\\Local\\Microsoft\\WindowsApps;V:\\ffw\\tools\\node;C:\\Windows\\system32;c:\\users\\loth\\.local\\bin\\;V:\\ffw\\tools\\node\\;C:\\Users\\loth\\AppData\\Roaming\\npm';
  assert.equal(
    orderedPath(win, 'C:\\Users\\loth', 'V:\\ffw', 'win32'),
    'V:\\ffw\\tools\\node;C:\\Windows\\system32;C:\\Users\\loth\\AppData\\Local\\Microsoft\\WindowsApps;c:\\users\\loth\\.local\\bin\\;C:\\Users\\loth\\AppData\\Roaming\\npm',
  );
  // a worker root inside the person's home (macOS, Linux) stays in front
  assert.equal(
    orderedPath('/Users/ben/.cargo/bin:/Users/ben/ffw/tools/node/bin:/opt/homebrew/bin:/usr/bin::/usr/bin/', '/Users/ben', '/Users/ben/ffw', 'darwin'),
    '/Users/ben/ffw/tools/node/bin:/opt/homebrew/bin:/usr/bin:/Users/ben/.cargo/bin',
  );
  // a prefix that is not a folder boundary is not inside it
  assert.equal(orderedPath('/home/ff2/bin:/usr/bin', '/home/ff', '/home/ff/ffw', 'linux'), '/home/ff2/bin:/usr/bin');
});

const HOME_WIN: WorkerHome = { dir: 'V:\\ffw\\home\\workers\\slot1', gitconfig: 'V:\\ffw\\home\\workers\\slot1\\.gitconfig', npmrc: 'V:\\ffw\\home\\workers\\slot1\\.npmrc', ghDir: 'V:\\ffw\\home\\workers\\slot1\\.config\\gh' };
const HOME_MAC: WorkerHome = { dir: '/Users/ben/ffw/home/workers/slot1', gitconfig: '/Users/ben/ffw/home/workers/slot1/.gitconfig', npmrc: '/Users/ben/ffw/home/workers/slot1/.npmrc', ghDir: '/Users/ben/ffw/home/workers/slot1/.config/gh' };

test('configs on Windows: the gitconfig, npm, gh, the system temp, git\'s ceiling and no MSVC telemetry; HOME stays', () => {
  const env = { TMP: 'V:\\ffw\\tmp\\ffa-1', TEMP: 'V:\\ffw\\tmp\\ffa-1', TMPDIR: 'V:/ffw/tmp/ffa-1', CLAUDE_CONFIG_DIR: 'V:\\ffw\\claude', Path: 'C:\\Users\\loth\\x;C:\\Windows', FF_GH_APP_HELPER: 'helper' };
  const out = isolationEnv({ parts: isolationParts('configs'), env, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32' });
  assert.deepEqual(out, {
    FF_SYSTEM_TMPDIR: 'V:/ffw/tmp/ffa-1',
    GIT_CEILING_DIRECTORIES: 'V:\\ffw',
    VSCMD_SKIP_SENDTELEMETRY: '1',
    GIT_CONFIG_GLOBAL: HOME_WIN.gitconfig,
    NPM_CONFIG_USERCONFIG: HOME_WIN.npmrc,
    GH_CONFIG_DIR: HOME_WIN.ghDir,
  });
  // no identity: git keeps the person's global config (its commits would have no author otherwise); a gh login folder stays
  const kept = isolationEnv({ parts: isolationParts('configs'), env: { ...env, GH_CONFIG_DIR: 'V:\\ffw\\gh-login', GIT_CEILING_DIRECTORIES: 'D:\\x' }, root: 'V:\\ffw', home: HOME_WIN, identity: false, personHome: 'C:\\Users\\loth', platform: 'win32' });
  assert.equal(kept.GIT_CONFIG_GLOBAL, undefined);
  assert.equal(kept.GH_CONFIG_DIR, undefined);
  assert.equal(kept.GIT_CEILING_DIRECTORIES, 'D:\\x;V:\\ffw');
  // no token and no GitHub App: gh keeps the machine's login folder (w7350's review)
  const { FF_GH_APP_HELPER: _app, ...noGh } = env;
  assert.equal(isolationEnv({ parts: isolationParts('configs'), env: noGh, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32' }).GH_CONFIG_DIR, undefined);
  assert.equal(isolationEnv({ parts: isolationParts('configs'), env: { ...noGh, GH_TOKEN: 'vault' }, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32' }).GH_CONFIG_DIR, HOME_WIN.ghDir);
  // no home could be made: only what needs no folder
  assert.deepEqual(Object.keys(isolationEnv({ parts: isolationParts('configs'), env, root: 'V:\\ffw', identity: true, personHome: 'C:\\Users\\loth', platform: 'win32' })).sort(), ['FF_SYSTEM_TMPDIR', 'GIT_CEILING_DIRECTORIES', 'VSCMD_SKIP_SENDTELEMETRY']);
});

test('home on Windows: HOME, USERPROFILE, HOMEDRIVE and HOMEPATH, and configs with it; with no pinned Rust rustup stays where it is, with a warning', () => {
  const env = { TEMP: 'V:\\ffw\\tmp\\ffa-1', CLAUDE_CONFIG_DIR: 'V:\\ffw\\claude', FF_PINNED_RUST_WHY: 'not placed yet' };
  const warned: string[] = [];
  const out = isolationEnv({ parts: isolationParts('home'), env, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32', exists: (p) => p === 'C:\\Users\\loth\\.rustup' || p === 'C:\\Users\\loth\\.pyenv', warn: (l) => warned.push(l) });
  assert.deepEqual(warned, ["worker isolation: RUSTUP_HOME stays at the person's C:\\Users\\loth\\.rustup: no pinned Rust in V:\\ffw (not placed yet) (w7393)"]);
  assert.equal(out.FF_RUSTUP_HOME_BEFORE, undefined);
  assert.equal(out.HOME, HOME_WIN.dir);
  assert.equal(out.USERPROFILE, HOME_WIN.dir);
  assert.equal(out.HOMEDRIVE, 'V:');
  assert.equal(out.HOMEPATH, '\\ffw\\home\\workers\\slot1');
  assert.equal(out.RUSTUP_HOME, 'C:\\Users\\loth\\.rustup');
  assert.equal(out.PYENV_ROOT, undefined, 'pyenv is pinned on macOS and Linux only');
  assert.equal(out.GIT_CONFIG_GLOBAL, HOME_WIN.gitconfig);
  assert.equal(out.FF_SYSTEM_TMPDIR, 'V:\\ffw\\tmp\\ffa-1');
});

test('home on macOS and Linux: HOME only, the tool homes that exist pinned, one already set kept', () => {
  const env = { TMPDIR: '/Users/ben/ffw/tmp/ffa-1/', CLAUDE_CONFIG_DIR: '/Users/ben/ffw/claude', NVM_DIR: '/opt/nvm' };
  const have = new Set(['/Users/ben/.rustup', '/Users/ben/.pyenv', '/Users/ben/.nvm', '/Users/ben/.local/share/uv/python']);
  const out = isolationEnv({ parts: isolationParts('home'), env, root: '/Users/ben/ffw', home: HOME_MAC, identity: true, personHome: '/Users/ben', platform: 'darwin', exists: (p) => have.has(p) });
  assert.equal(out.HOME, HOME_MAC.dir);
  assert.equal(out.USERPROFILE, undefined);
  assert.equal(out.VSCMD_SKIP_SENDTELEMETRY, undefined);
  assert.equal(out.RUSTUP_HOME, '/Users/ben/.rustup');
  assert.equal(out.PYENV_ROOT, '/Users/ben/.pyenv');
  assert.equal(out.NVM_DIR, undefined, 'already set: left to the environment');
  assert.equal(out.UV_PYTHON_INSTALL_DIR, '/Users/ben/.local/share/uv/python');
  assert.equal(out.GIT_CEILING_DIRECTORIES, '/Users/ben/ffw');
  const linux = isolationEnv({ parts: isolationParts('home'), env: { CLAUDE_CONFIG_DIR: '/home/ff/ffw/claude' }, root: '/home/ff/ffw', home: { ...HOME_MAC, dir: '/home/ff/ffw/home/workers/slot1' }, identity: false, personHome: '/home/ff', platform: 'linux', exists: () => false });
  assert.equal(linux.HOME, undefined, 'no commit identity: HOME stays, or git would read a gitconfig with no [user] (w7350)');
  assert.equal(linux.GIT_CONFIG_GLOBAL, undefined);
  const linuxId = isolationEnv({ parts: isolationParts('home'), env: { CLAUDE_CONFIG_DIR: '/home/ff/ffw/claude' }, root: '/home/ff/ffw', home: { ...HOME_MAC, dir: '/home/ff/ffw/home/workers/slot1' }, identity: true, personHome: '/home/ff', platform: 'linux', exists: () => false });
  assert.equal(linuxId.HOME, '/home/ff/ffw/home/workers/slot1');
  assert.equal(linuxId.RUSTUP_HOME, undefined);
});

// w7393: the installer's pinned Rust (w7004, w7183) as the daemon puts its toolchain bin first on PATH.
const PIN_WIN = 'V:\\ffw\\tools\\rust\\rustup\\toolchains\\1.94.0-x86_64-pc-windows-msvc\\bin';
const PIN_MAC = '/Users/ben/ffw/daemon/rust-1.94.0/rustup/toolchains/1.94.0-aarch64-apple-darwin/bin';
const PIN_LINUX = '/home/ff/ffw/daemon/rust-1.94.0/rustup/toolchains/1.94.0-x86_64-unknown-linux-gnu/bin';

test('pinnedRustupHome: the home three folders above the toolchain bin, inside the root, with its rustup when there', () => {
  const win = new Set(['V:\\ffw\\tools\\rust\\rustup\\toolchains', 'V:\\ffw\\tools\\rust\\bin\\rustup.exe']);
  assert.deepEqual(pinnedRustupHome(PIN_WIN, 'V:\\ffw', 'win32', (p) => win.has(p)), { home: 'V:\\ffw\\tools\\rust\\rustup', rustupBin: 'V:\\ffw\\tools\\rust\\bin' });
  assert.deepEqual(pinnedRustupHome(PIN_WIN, 'v:\\FFW\\', 'win32', (p) => p === 'V:\\ffw\\tools\\rust\\rustup\\toolchains'), { home: 'V:\\ffw\\tools\\rust\\rustup' }, 'no rustup beside it: the home alone');
  const mac = new Set(['/Users/ben/ffw/daemon/rust-1.94.0/rustup/toolchains', '/Users/ben/ffw/daemon/rust-1.94.0/bin/rustup']);
  assert.deepEqual(pinnedRustupHome(PIN_MAC, '/Users/ben/ffw', 'darwin', (p) => mac.has(p)), { home: '/Users/ben/ffw/daemon/rust-1.94.0/rustup', rustupBin: '/Users/ben/ffw/daemon/rust-1.94.0/bin' });
  assert.deepEqual(pinnedRustupHome(PIN_LINUX, '/home/ff/ffw', 'linux', (p) => p.endsWith('/toolchains')), { home: '/home/ff/ffw/daemon/rust-1.94.0/rustup' });
  assert.equal(pinnedRustupHome(undefined, 'V:\\ffw', 'win32', () => true), undefined);
  assert.equal(pinnedRustupHome(PIN_WIN, 'V:\\ffw', 'win32', () => false), undefined, 'no toolchains folder');
  assert.equal(pinnedRustupHome('V:\\ffw\\tools\\other\\x\\bin', 'V:\\ffw', 'win32', () => true), undefined, 'not a toolchain bin');
  assert.equal(pinnedRustupHome('C:\\Users\\loth\\.rustup\\toolchains\\1.94.0-x86_64-pc-windows-msvc\\bin', 'V:\\ffw', 'win32', () => true), undefined, 'outside the root');
});

test('home with the pinned Rust on Windows: RUSTUP_HOME is its home in the root, the old one kept aside, CARGO_HOME untouched, rustup after the toolchain on PATH', () => {
  const have = new Set(['V:\\ffw\\tools\\rust\\rustup\\toolchains', 'V:\\ffw\\tools\\rust\\bin\\rustup.exe', 'C:\\Users\\loth\\.rustup']);
  const env = { CLAUDE_CONFIG_DIR: 'V:\\ffw\\claude', FF_PINNED_RUST_BIN: PIN_WIN, CARGO_HOME: 'V:\\ffw\\cache\\cargo', Path: `${PIN_WIN};C:\\Users\\loth\\.cargo\\bin;C:\\Windows` };
  const warned: string[] = [];
  const out = isolationEnv({ parts: isolationParts('home+path'), env, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32', exists: (p) => have.has(p), warn: (l) => warned.push(l) });
  assert.equal(out.RUSTUP_HOME, 'V:\\ffw\\tools\\rust\\rustup');
  assert.equal(out.FF_RUSTUP_HOME_BEFORE, 'C:\\Users\\loth\\.rustup');
  assert.equal(out.CARGO_HOME, undefined, "CARGO_HOME is the daemon's <root>/cache/cargo already");
  assert.equal(out.Path, `${PIN_WIN};V:\\ffw\\tools\\rust\\bin;C:\\Windows;C:\\Users\\loth\\.cargo\\bin`);
  assert.deepEqual(warned, ['worker isolation: RUSTUP_HOME -> V:\\ffw\\tools\\rust\\rustup (was C:\\Users\\loth\\.rustup) (w7393)'], 'w7464: the move is said at every launch');
  // home only, no PATH part: the pinned rustup still goes right after the toolchain, the rest as it was
  const homeOnly = isolationEnv({ parts: isolationParts('home'), env, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32', exists: (p) => have.has(p) });
  assert.equal(homeOnly.Path, `${PIN_WIN};V:\\ffw\\tools\\rust\\bin;C:\\Users\\loth\\.cargo\\bin;C:\\Windows`);
  // a RUSTUP_HOME the computer sets for everyone (outside the root) is moved too, and kept aside
  const set = isolationEnv({ parts: isolationParts('home'), env: { ...env, RUSTUP_HOME: 'D:\\rust\\rustup' }, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32', exists: (p) => have.has(p) });
  assert.equal(set.RUSTUP_HOME, 'V:\\ffw\\tools\\rust\\rustup');
  assert.equal(set.FF_RUSTUP_HOME_BEFORE, 'D:\\rust\\rustup');
  // one already inside the root is left alone
  const inside = isolationEnv({ parts: isolationParts('home'), env: { ...env, RUSTUP_HOME: 'V:\\ffw\\cache\\rustup' }, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32', exists: (p) => have.has(p) });
  assert.equal(inside.RUSTUP_HOME, undefined);
  assert.equal(inside.FF_RUSTUP_HOME_BEFORE, undefined);
  // no person's ~/.rustup: nothing to keep aside
  const fresh = isolationEnv({ parts: isolationParts('home'), env, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32', exists: (p) => p !== 'C:\\Users\\loth\\.rustup' && have.has(p) });
  assert.equal(fresh.RUSTUP_HOME, 'V:\\ffw\\tools\\rust\\rustup');
  assert.equal(fresh.FF_RUSTUP_HOME_BEFORE, undefined);
  const freshSaid: string[] = [];
  isolationEnv({ parts: isolationParts('home'), env, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32', exists: (p) => p !== 'C:\\Users\\loth\\.rustup' && have.has(p), warn: (l) => freshSaid.push(l) });
  assert.deepEqual(freshSaid, ['worker isolation: RUSTUP_HOME -> V:\\ffw\\tools\\rust\\rustup (was unset, no ~/.rustup) (w7393)']);
  // isolation's home part off (the recovery, worker_isolation configs+path): rustup is not touched
  const offSaid: string[] = [];
  assert.equal(isolationEnv({ parts: isolationParts('configs+path'), env, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32', exists: (p) => have.has(p), warn: (l) => offSaid.push(l) }).RUSTUP_HOME, undefined);
  assert.deepEqual(offSaid, [], 'home part off: no move, no line');
});

test('home with the pinned Rust on macOS and Linux: RUSTUP_HOME in the root, the other tool homes as before', () => {
  const have = new Set(['/Users/ben/ffw/daemon/rust-1.94.0/rustup/toolchains', '/Users/ben/ffw/daemon/rust-1.94.0/bin/rustup', '/Users/ben/.rustup', '/Users/ben/.local/share/uv/python']);
  const env = { CLAUDE_CONFIG_DIR: '/Users/ben/ffw/claude', FF_PINNED_RUST_BIN: PIN_MAC, PATH: `${PIN_MAC}:/Users/ben/.cargo/bin:/usr/bin` };
  const mac = isolationEnv({ parts: isolationParts('home+path'), env, root: '/Users/ben/ffw', home: HOME_MAC, identity: true, personHome: '/Users/ben', platform: 'darwin', exists: (p) => have.has(p) });
  assert.equal(mac.RUSTUP_HOME, '/Users/ben/ffw/daemon/rust-1.94.0/rustup');
  assert.equal(mac.FF_RUSTUP_HOME_BEFORE, '/Users/ben/.rustup');
  assert.equal(mac.UV_PYTHON_INSTALL_DIR, '/Users/ben/.local/share/uv/python', "no copy of uv's Pythons in the root: kept");
  assert.equal(mac.PATH, `${PIN_MAC}:/Users/ben/ffw/daemon/rust-1.94.0/bin:/usr/bin:/Users/ben/.cargo/bin`);
  const linux = isolationEnv({ parts: isolationParts('home'), env: { CLAUDE_CONFIG_DIR: '/home/ff/ffw/claude', FF_PINNED_RUST_BIN: PIN_LINUX }, root: '/home/ff/ffw', home: { ...HOME_MAC, dir: '/home/ff/ffw/home/workers/slot1' }, identity: true, personHome: '/home/ff', platform: 'linux', exists: (p) => p.endsWith('/toolchains') });
  assert.equal(linux.RUSTUP_HOME, '/home/ff/ffw/daemon/rust-1.94.0/rustup');
  assert.equal(linux.FF_RUSTUP_HOME_BEFORE, undefined);
  assert.equal(linux.PATH, undefined, 'no rustup beside it and no PATH part: PATH as it was');
});

test('home keeps HOME where Claude Code would read its plugins and login from it (no CLAUDE_CONFIG_DIR)', () => {
  const out = isolationEnv({ parts: isolationParts('home'), env: { TEMP: 'V:\\t' }, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32' });
  assert.equal(out.HOME, undefined);
  assert.equal(out.USERPROFILE, undefined);
  assert.equal(out.GIT_CONFIG_GLOBAL, HOME_WIN.gitconfig, 'the configs still move');
});

test('path: every spelling of PATH is reordered; off sets nothing', () => {
  const env = { Path: 'C:\\Users\\loth\\bin;C:\\Windows', PATH: 'C:\\Users\\loth\\bin;V:\\ffw\\tools\\git', CLAUDE_CONFIG_DIR: 'V:\\ffw\\claude' };
  const out = isolationEnv({ parts: isolationParts('path'), env, root: 'V:\\ffw', identity: true, personHome: 'C:\\Users\\loth', platform: 'win32' });
  assert.deepEqual(out, { Path: 'C:\\Windows;C:\\Users\\loth\\bin', PATH: 'V:\\ffw\\tools\\git;C:\\Users\\loth\\bin' });
  assert.deepEqual(isolationEnv({ parts: isolationParts('off'), env, root: 'V:\\ffw', home: HOME_WIN, identity: true, personHome: 'C:\\Users\\loth', platform: 'win32' }), {});
});

test("w7448: a worker's own home gets publish-skills' checkout marker naming FF Factory's lasting checkout, only when it exists", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w7448-'));
  try {
    const h = ensureWorkerHome(root, 'slot4');
    const marker = path.join(h.dir, ...SKILLS_MARKER);
    // no lasting checkout yet: no marker (the skill's stop then says why)
    assert.equal(fs.existsSync(marker), false);
    const co = path.join(root, 'tools-medium', 'final-factory-agents');
    fs.mkdirSync(path.join(co, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(co, '.claude-plugin', 'marketplace.json'), '{}');
    ensureWorkerHome(root, 'slot4');
    assert.equal(fs.readFileSync(marker, 'utf8'), `${co}\n`);
    // a worker's edit is put back at the next launch
    fs.writeFileSync(marker, '/somewhere/else\n');
    assert.equal(writeSkillsMarker(root, h.dir), marker);
    assert.equal(fs.readFileSync(marker, 'utf8'), `${co}\n`);
    // a file where the .claude folder goes stops only the marker: the home is still made, with a warning
    fs.rmSync(path.join(h.dir, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(h.dir, '.claude'), 'x');
    const warned: string[] = [];
    const again = ensureWorkerHome(root, 'slot4', undefined, { personHome: path.join(root, 'nobody'), platform: 'win32', warn: (l) => warned.push(l) });
    assert.equal(again.dir, h.dir);
    assert.match(warned.join('\n'), /no publish-skills checkout marker/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7805: a Windows worker home gets AppData\\Local, Roaming and LocalLow, made new and healed at the daemon start', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w7805-'));
  const appData = (dir: string) => ['Local', 'Roaming', 'LocalLow'].map((n) => fs.statSync(path.join(dir, 'AppData', n)).isDirectory());
  try {
    // a new home on Windows gets all three; elsewhere none
    const h = ensureWorkerHome(root, 'slot1', undefined, { personHome: path.join(root, 'nobody'), platform: 'win32' });
    assert.deepEqual(appData(h.dir), [true, true, true]);
    const mac = ensureWorkerHome(root, 'slot2', undefined, { personHome: path.join(root, 'nobody'), platform: 'darwin' });
    assert.equal(fs.existsSync(path.join(mac.dir, 'AppData')), false);
    assert.deepEqual(ensureWindowsProfileDirs(root, mac.dir, 'linux'), []);
    // repeats safely: nothing made the second time
    assert.deepEqual(ensureWindowsProfileDirs(root, h.dir, 'win32'), []);
    // an old home without them (slot2, and a light agent folder's) is healed at the daemon's start; links and odd names are left
    const agent = path.join(root, 'home', 'workers', 'agent3');
    fs.mkdirSync(path.join(agent, 'AppData', 'Roaming'), { recursive: true });
    fs.writeFileSync(path.join(root, 'home', 'workers', 'notes.txt'), '');
    const elsewhere = path.join(root, 'nobody-else');
    fs.mkdirSync(elsewhere);
    try {
      fs.symlinkSync(elsewhere, path.join(root, 'home', 'workers', 'slot9'), 'junction');
    } catch {
      t.skip('no links on this machine');
      return;
    }
    assert.deepEqual(healWorkerHomes(root, 'darwin'), []);
    const lines = healWorkerHomes(root, 'win32');
    assert.deepEqual(lines, [
      `worker home agent3: made ${path.join('AppData', 'Local')}, ${path.join('AppData', 'LocalLow')} (w7805)`,
      `worker home slot2: made ${path.join('AppData', 'Local')}, ${path.join('AppData', 'Roaming')}, ${path.join('AppData', 'LocalLow')} (w7805)`,
      'WARNING worker home slot9: is a link, left as it is (w7805)',
    ]);
    assert.deepEqual(appData(agent), [true, true, true]);
    assert.deepEqual(appData(mac.dir), [true, true, true]);
    assert.deepEqual(fs.readdirSync(elsewhere), []);
    assert.deepEqual(healWorkerHomes(root, 'win32'), ['WARNING worker home slot9: is a link, left as it is (w7805)']);
    // a link where AppData goes is never followed: named, nothing made through it
    const out = path.join(root, 'outside');
    fs.mkdirSync(out);
    fs.rmSync(path.join(agent, 'AppData'), { recursive: true });
    fs.symlinkSync(out, path.join(agent, 'AppData'), 'junction');
    assert.match(healWorkerHomes(root, 'win32')[0] ?? '', /^WARNING worker home agent3: .*is a link/);
    assert.deepEqual(fs.readdirSync(out), []);
    // a missing home folder is no error
    assert.deepEqual(healWorkerHomes(path.join(root, 'none'), 'win32'), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
