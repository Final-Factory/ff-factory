import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { agentRustDir, agentRustStamp, agentRustToolchainBin, ensureAgentRust, pinnedRustReady, type AgentRustDeps } from './agentRust.ts';
import { LEFTOVER_MS } from './agentUvGh.ts';
import { DAEMON_RUST_FOLDER, PINNED_RUST, PINNED_RUSTUP, rustToolchainFolder } from './rustPin.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w7004: the rustup and Rust toolchain a Windows root keeps at <root>\tools\rust. These hold their placement with a fake
 * download and a fake rustup: a wrong digest is refused, the unpacked rustup is run from the stage with a RUSTUP_HOME and
 * CARGO_HOME of its own, the installed rustc and cargo are run once before the swap, a stamped copy is left alone and run by
 * nobody, a failure leaves what was there (and only says WARNING), and non-Windows skips. As agentUvGh.test.ts.
 */

const tmp = () => tmpDir('agent-rust-');
const bytes = Buffer.from('a rustup-init.exe');
const sum = crypto.createHash('sha256').update(bytes).digest('hex');
const TARGET = 'win32-x64';
const TC = rustToolchainFolder(TARGET);
const sayRustc = (v: string) => `rustc ${v} (4a4ef493e 2026-03-02)`;
const sayCargo = (v: string) => `cargo ${v} (85eff7c80 2026-01-15)`;

/** `icacls <dir> /T /C` as agentUvGh.test.ts icaclsTree prints it: every entry inherits Medium, `own` adds a line to the entries it names ('' is the folder). */
function icaclsTree(dir: string, own: Record<string, string> = {}): string {
  const walk = (rel: string): string[] => [rel, ...(fs.statSync(path.join(dir, rel)).isDirectory() ? fs.readdirSync(path.join(dir, rel)).sort().flatMap((n) => walk(rel ? `${rel}/${n}` : n)) : [])];
  const out: string[] = [];
  for (const rel of walk('')) {
    const p = rel ? `${dir}\\${rel.replaceAll('/', '\\')}` : dir;
    const aces = ['BEAST\\rydin:(I)(F)', 'BUILTIN\\Administrators:(I)(F)', 'NT AUTHORITY\\Authenticated Users:(I)(M)', 'BUILTIN\\Users:(I)(RX)'];
    aces.push(rel ? 'Mandatory Label\\Medium Mandatory Level:(I)(NW)' : 'Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)');
    if (own[rel]) aces.push(own[rel]);
    out.push(`${p} ${aces[0]}`, ...aces.slice(1).map((a) => `${' '.repeat(p.length + 1)}${a}`), '');
  }
  return `${out.join('\r\n')}\r\nSuccessfully processed ${out.filter((l) => l === '').length} files; Failed processing 0 files\r\n`;
}

interface Opts {
  /** The labels the next read of the installed copy finds besides what it inherits. */
  own?: Record<string, string>;
  /** What `icacls <root>\tools` hands down: entries printed after the folder's own first line. */
  handed?: string[];
  /** `--version` runs that time out before one answers, or the answer of every run. */
  slow?: number;
  versionFails?: { code: number; stdout: string; stderr: string };
  /** The exit code of `rustup toolchain install` or `rustup default`, when it fails. */
  failInstall?: number;
  failDefault?: number;
  /** The version the unpacked rustc and cargo say. */
  says?: string;
  /** The toolchain holds no cargo.exe. */
  noCargo?: boolean;
  download?: AgentRustDeps['download'];
  platform?: NodeJS.Platform;
  arch?: string;
}

function fake(o: Opts = {}) {
  const said: string[] = [];
  const ran: string[] = [];
  const urls: string[] = [];
  const cmds: string[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const waits: number[] = [];
  const d: AgentRustDeps = {
    platform: o.platform ?? 'win32',
    arch: o.arch ?? 'x64',
    sha256: sum,
    retryMs: 1,
    say: (l) => void said.push(l),
    download:
      o.download ??
      (async (url) => {
        urls.push(url);
        return bytes;
      }),
    exec: async (cmd, args, opt) => {
      cmds.push(cmd);
      ran.push(`${path.basename(cmd)} ${args.join(' ')}`);
      if (path.basename(cmd) === 'rustup.exe') {
        const env = opt?.env ?? {};
        envs.push(env);
        // What rustup does in its RUSTUP_HOME and CARGO_HOME: the toolchain, and the downloads and tmp it leaves behind.
        if (args[0] === 'toolchain') {
          if (o.failInstall) return { code: o.failInstall, stdout: '', stderr: 'error: could not download component' };
          const home = env.RUSTUP_HOME!;
          const bin = path.join(home, 'toolchains', TC, 'bin');
          fs.mkdirSync(bin, { recursive: true });
          fs.writeFileSync(path.join(bin, 'rustc.exe'), sayRustc(o.says ?? PINNED_RUST.toolchain));
          if (!o.noCargo) fs.writeFileSync(path.join(bin, 'cargo.exe'), sayCargo(o.says ?? PINNED_RUST.toolchain));
          for (const p of [path.join(home, 'downloads'), path.join(home, 'tmp'), env.CARGO_HOME!]) {
            fs.mkdirSync(p, { recursive: true });
            fs.writeFileSync(path.join(p, 'leftover'), 'x');
          }
        } else if (o.failDefault) return { code: o.failDefault, stdout: '', stderr: 'error: no such toolchain' };
        else fs.writeFileSync(path.join(env.RUSTUP_HOME!, 'settings.toml'), `default_toolchain = "${args[1]}"\n`);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'icacls' && args.includes('/T')) {
        const own = o.own;
        o.own = undefined;
        return { code: 0, stdout: icaclsTree(args[0]!, own), stderr: '' };
      }
      if (cmd === 'icacls' && o.handed) {
        const p = args[0]!;
        return { code: 0, stdout: [`${p} X:(I)(F)`, ...o.handed.map((a) => `${' '.repeat(p.length + 1)}${a}`), '', 'Successfully processed 1 files; Failed processing 0 files'].join('\r\n'), stderr: '' };
      }
      if (cmd.endsWith('.exe') && args[0] === '--version') waits.push(opt?.timeoutMs ?? 0);
      if (cmd.endsWith('.exe') && args[0] === '--version' && o.slow) {
        o.slow--;
        return { code: -1, stdout: '', stderr: `\n(stopped after ${opt!.timeoutMs! / 1000} s)` };
      }
      if (cmd.endsWith('.exe') && args[0] === '--version' && o.versionFails) return o.versionFails;
      if (cmd.endsWith('.exe') && args[0] === '--version') return { code: 0, stdout: `${fs.readFileSync(cmd, 'utf8')}\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { d, said, ran, urls, cmds, envs, waits };
}

const rust = (o?: Opts) => fake(o);

test('places the pinned rustup and toolchain at <root>\\tools\\rust, installing in a stage of its own, and keeps a stamped copy', async () => {
  const root = tmp();
  const { d, ran, urls, said, envs } = rust();
  d.now = () => 42;
  const stage = path.join(root, 'tools', `rust-${PINNED_RUST.toolchain}.part-42`);
  const saved = { RUSTUP_TOOLCHAIN: process.env.RUSTUP_TOOLCHAIN, RUSTUP_HOME: process.env.RUSTUP_HOME, CARGO_HOME: process.env.CARGO_HOME, RUSTUP_DIST_SERVER: process.env.RUSTUP_DIST_SERVER, RUSTUP_UPDATE_ROOT: process.env.RUSTUP_UPDATE_ROOT };
  Object.assign(process.env, { RUSTUP_TOOLCHAIN: 'nightly', RUSTUP_DIST_SERVER: 'http://127.0.0.1:9', RUSTUP_UPDATE_ROOT: 'http://127.0.0.1:9', RUSTUP_HOME: 'X:\\elsewhere', CARGO_HOME: 'X:\\elsewhere' });
  let r;
  try {
    r = await ensureAgentRust(root, d);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  assert.deepEqual(r, { dir: agentRustDir(root), status: 'installed' });
  assert.deepEqual(urls, [`${PINNED_RUSTUP.base}/${PINNED_RUSTUP.assets[TARGET].triple}/rustup-init.exe`]);
  assert.deepEqual(ran.filter((r) => r.startsWith('rustup.exe')), [
    'rustup.exe toolchain install 1.94.0 --profile minimal -c clippy -c rustfmt --no-self-update',
    'rustup.exe default 1.94.0',
  ]);
  for (const env of envs) {
    assert.equal(env.RUSTUP_HOME, path.join(stage, 'rustup'), 'the stage, not the computer\'s');
    assert.equal(env.CARGO_HOME, path.join(stage, 'cargo'));
    assert.ok(!('RUSTUP_TOOLCHAIN' in env), 'no override of the toolchain from the computer');
    assert.ok(!('RUSTUP_DIST_SERVER' in env) && !('RUSTUP_UPDATE_ROOT' in env), 'nor of where it is downloaded from');
  }
  assert.deepEqual(ran.filter((r) => r.endsWith('--version')), ['rustc.exe --version', 'cargo.exe --version'], 'the stage\'s own rustc and cargo are run before the swap');
  assert.deepEqual(fs.readFileSync(path.join(agentRustDir(root), 'bin', 'rustup.exe')), bytes, 'the checked download is bin\\rustup.exe');
  const bin = agentRustToolchainBin(root, 'x64')!;
  assert.equal(bin, path.join(agentRustDir(root), 'rustup', 'toolchains', '1.94.0-x86_64-pc-windows-msvc', 'bin'));
  for (const f of ['rustc.exe', 'cargo.exe']) assert.ok(fs.existsSync(path.join(bin, f)), f);
  for (const gone of ['cargo', path.join('rustup', 'downloads'), path.join('rustup', 'tmp')]) assert.ok(!fs.existsSync(path.join(agentRustDir(root), gone)), `${gone} is tidied`);
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['rust', 'rust.json'], 'no stage left behind');
  assert.ok(!ran.some((r) => r.startsWith('icacls')), 'a new copy inherits Medium from tools: nothing is labelled, and none is read where there was no copy');
  assert.ok(said.some((l) => l.includes('Agent Rust') && l.includes('placed') && l.includes('no PATH')), said.join('\n'));
  const st = JSON.parse(fs.readFileSync(agentRustStamp(root), 'utf8'));
  assert.deepEqual([st.version, st.archive, st.tree], ['1.94.0', sum, true]);
  assert.ok(Object.keys(st.files).includes('bin/rustup.exe') && Object.keys(st.files).some((f: string) => f.endsWith('bin/cargo.exe')), 'the stamp names the tree');
  assert.ok(!Object.keys(st.files).some((f: string) => /^cargo\/|downloads|\/tmp\//.test(f)), 'and none of what was tidied');

  const again = rust();
  assert.deepEqual(await ensureAgentRust(root, again.d), { dir: agentRustDir(root), status: 'current' });
  assert.deepEqual(again.ran, [`icacls ${agentRustDir(root)} /T /C`], 'a stamped copy is current with nothing downloaded or run; only its labels are read');
  assert.deepEqual(again.urls, []);
  assert.ok(again.said.some((l) => l.includes('(current)')) && !again.said.some((l) => l.includes('WARNING')), again.said.join('\n'));
});

test('a program changed since the stamp, a stamp of another build, or a file added is replaced from a fresh download, and the installed copy is never run', async () => {
  const root = tmp();
  await ensureAgentRust(root, rust().d);
  const live = agentRustDir(root);
  fs.writeFileSync(path.join(agentRustToolchainBin(root, 'x64')!, 'cargo.exe'), 'planted by a Low worker');
  const a = rust();
  assert.equal((await ensureAgentRust(root, a.d))?.status, 'installed');
  assert.ok(!a.cmds.some((c) => c.startsWith(live + path.sep)), a.cmds.join('\n'));
  assert.ok(a.said.some((l) => l.includes('not the ones stamped') && l.includes('cargo.exe')), a.said.join('\n'));
  assert.equal(fs.readFileSync(path.join(agentRustToolchainBin(root, 'x64')!, 'cargo.exe'), 'utf8'), sayCargo('1.94.0'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['rust', 'rust.json'], 'the old copy is gone');
  // A stamp of another build (a re-pin of the toolchain or of the rustup) is a copy to replace too.
  for (const other of [{ version: '1.93.0' }, { archive: '0'.repeat(64) }]) {
    const st = JSON.parse(fs.readFileSync(agentRustStamp(root), 'utf8'));
    fs.writeFileSync(agentRustStamp(root), JSON.stringify({ ...st, ...other }));
    const b = rust();
    assert.equal((await ensureAgentRust(root, b.d))?.status, 'installed', JSON.stringify(other));
    assert.ok(b.said.some((l) => l.includes('a stamp of another build')), b.said.join('\n'));
    assert.ok(!b.cmds.some((c) => c.startsWith(live + path.sep)));
  }
  // A file beside the programs (a Low worker's dll), and a stamp from before the whole tree was stamped.
  fs.writeFileSync(path.join(live, 'rustup', 'version.dll'), 'a Low worker was here');
  const c = rust();
  assert.equal((await ensureAgentRust(root, c.d))?.status, 'installed');
  assert.ok(c.said.some((l) => l.includes('version.dll')), c.said.join('\n'));
  const st = JSON.parse(fs.readFileSync(agentRustStamp(root), 'utf8'));
  delete st.tree;
  fs.writeFileSync(agentRustStamp(root), JSON.stringify(st));
  const e = rust();
  assert.equal((await ensureAgentRust(root, e.d))?.status, 'installed');
  assert.ok(e.said.some((l) => l.includes('a stamp from before w7004 step 3a')), e.said.join('\n'));
  assert.equal((await ensureAgentRust(root, rust().d))?.status, 'current');
});

test('a stamped copy whose labels let a Low worker write it, or a file with another hard link, is replaced', async () => {
  const root = tmp();
  await ensureAgentRust(root, rust().d);
  const a = rust({ own: { '': 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)' } });
  assert.equal((await ensureAgentRust(root, a.d))?.status, 'installed');
  assert.ok(a.said.some((l) => l.includes('has labels that let a Low worker write it') && l.includes('replaced from a fresh download')), a.said.join('\n'));
  assert.equal((await ensureAgentRust(root, rust().d))?.status, 'current', 'the copy that replaced it inherits Medium alone');
  fs.linkSync(path.join(agentRustDir(root), 'bin', 'rustup.exe'), path.join(root, 'elsewhere.exe'));
  const b = rust();
  assert.equal((await ensureAgentRust(root, b.d))?.status, 'installed');
  assert.ok(b.said.some((l) => l.includes('another hard link (bin/rustup.exe)')), b.said.join('\n'));
  assert.ok(!rust().ran.some((r) => /\/setintegritylevel|\/grant|\/inheritance|\/reset/i.test(r)), 'nothing is ever labelled');
});

test('a download with another digest is refused with a WARNING and nothing is placed or run', async () => {
  const root = tmp();
  const { d, said, ran } = rust();
  assert.equal(await ensureAgentRust(root, { ...d, sha256: '0'.repeat(64) }), undefined);
  assert.ok(said.some((l) => l.startsWith('WARNING: Agent Rust:') && l.includes('not the pinned')), said.join('\n'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')), [], 'no folder, stamp or stage');
  assert.deepEqual(ran, [], 'nothing was run');
});

test('the pinned digest is the default: a download that is not the release is refused', async () => {
  const root = tmp();
  const { d, said } = rust();
  const { sha256: _off, ...pinned } = d;
  assert.equal(await ensureAgentRust(root, pinned), undefined);
  assert.ok(said.some((l) => l.includes(`not the pinned ${PINNED_RUSTUP.assets[TARGET].sha256}`)), said.join('\n'));
});

test('a download that fails, a rustup that fails, or a toolchain that is not the pinned one fails with a WARNING and leaves the old copy', async () => {
  const root = tmp();
  assert.ok(await ensureAgentRust(root, rust().d));
  fs.writeFileSync(path.join(agentRustDir(root), 'bin', 'note.txt'), 'older');
  const stampBefore = fs.readFileSync(agentRustStamp(root), 'utf8');
  fs.writeFileSync(agentRustStamp(root), stampBefore.replace('"version":"1.94.0"', '"version":"1.93.0"'));
  for (const [what, o] of [
    ['could not download', { download: async () => Promise.reject(new Error('could not download: ENOTFOUND')) }],
    ['rustup toolchain install failed (exit 1)', { failInstall: 1 }],
    ['rustup default 1.94.0 failed (exit 2)', { failDefault: 2 }],
    ['says rustc 1.93.0', { says: '1.93.0' }],
    ['holds no', { noCargo: true }],
  ] as const) {
    const { d, said } = rust(o);
    assert.equal(await ensureAgentRust(root, d), undefined, what);
    assert.ok(said.some((l) => l.startsWith('WARNING: Agent Rust:') && l.includes(what)), `${what}: ${said.join('\n')}`);
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['rust', 'rust.json'], `${what}: no stage left`);
    assert.equal(fs.readFileSync(path.join(agentRustDir(root), 'bin', 'note.txt'), 'utf8'), 'older', `${what}: the copy that was there stays`);
  }
});

test('a copy in use that cannot be put aside stays, and nothing is said as a failure', async () => {
  const root = tmp();
  await ensureAgentRust(root, rust().d);
  fs.writeFileSync(path.join(agentRustDir(root), 'bin', 'rustup.exe'), 'changed');
  const { d, said } = rust();
  const orig = fs.renameSync;
  const live = agentRustDir(root);
  (fs as { renameSync: typeof fs.renameSync }).renameSync = (a, b) => {
    if (String(a) === live) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return orig(a, b);
  };
  try {
    assert.equal(await ensureAgentRust(root, d), undefined);
  } finally {
    (fs as { renameSync: typeof fs.renameSync }).renameSync = orig;
  }
  assert.ok(said.some((l) => l.includes('is in use (EBUSY)')), said.join('\n'));
  assert.ok(!said.some((l) => l.startsWith('WARNING')), said.join('\n'));
  assert.equal(fs.readFileSync(path.join(live, 'bin', 'rustup.exe'), 'utf8'), 'changed');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['rust', 'rust.json']);
});

test('a stamp that cannot be written leaves no .old-* copy behind and only warns', async () => {
  const root = tmp();
  await ensureAgentRust(root, rust().d);
  fs.writeFileSync(path.join(agentRustDir(root), 'bin', 'rustup.exe'), 'changed');
  const { d, said } = rust();
  const orig = fs.writeFileSync;
  (fs as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(p) === agentRustStamp(root) || /\.stamp\.part-\d+$/.test(String(p))) throw Object.assign(new Error('denied'), { code: 'EPERM' });
    return (orig as (...a: unknown[]) => void)(p, ...rest);
  }) as typeof fs.writeFileSync;
  try {
    assert.equal(await ensureAgentRust(root, d), undefined);
  } finally {
    (fs as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = orig;
  }
  assert.ok(said.some((l) => l.startsWith('WARNING') && l.includes('denied')), said.join('\n'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['rust', 'rust.json']);
  assert.equal(fs.readFileSync(path.join(agentRustDir(root), 'bin', 'rustup.exe'), 'utf8'), 'changed', 'the old copy stays (w11165)');
});

test('each run stages in its own folder, and removes only its own stages and .old-* copies an hour old by the time in their name', async () => {
  const root = tmp();
  const tools = path.join(root, 'tools');
  fs.mkdirSync(tools, { recursive: true });
  const now = Date.now();
  const longAgo = now - LEFTOVER_MS - 60_000;
  const gone = [`rust-1.94.0.part-${longAgo}`, `rust-1.93.0.part-${longAgo}`, `rust.old-${longAgo}`, `rust.old-${now + LEFTOVER_MS + 60_000}`];
  // A fresh .old-<ts> keeps the mtime of the copy it was (a rename does): its name says it is fresh. Another tool's are its own.
  const kept = [`rust.old-${now - 1000}`, `rust-1.94.0.part-${now - 1000}`, `rustc.old-${longAgo}`, `rustup-1.94.0.part-${longAgo}`, 'rust.old-abc', `uv.old-${longAgo}`, 'rust-keep'];
  for (const n of [...gone, ...kept]) {
    fs.mkdirSync(path.join(tools, n));
    fs.utimesSync(path.join(tools, n), new Date(longAgo), new Date(longAgo));
  }
  const { d, ran } = rust();
  d.now = () => now;
  assert.equal((await ensureAgentRust(root, d))?.status, 'installed');
  assert.ok(ran.some((r) => r.startsWith('rustup.exe')), ran.join('\n'));
  assert.deepEqual(fs.readdirSync(tools).sort(), [...kept, 'rust', 'rust.json'].sort());
});

test('a failure whose clean-up cannot remove the stage still only warns, never throws', async () => {
  const root = tmp();
  const { d, said } = rust({ failInstall: 1 });
  const orig = fs.rmSync;
  (fs as { rmSync: typeof fs.rmSync }).rmSync = ((p: fs.PathLike, o?: fs.RmOptions) => {
    if (/\.part-\d+$/.test(String(p))) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return orig(p, o);
  }) as typeof fs.rmSync;
  try {
    assert.equal(await ensureAgentRust(root, d), undefined);
  } finally {
    (fs as { rmSync: typeof fs.rmSync }).rmSync = orig;
  }
  assert.ok(said.some((l) => l.startsWith('WARNING') && l.includes('rustup toolchain install failed')), said.join('\n'));
});

test('skips off Windows, and on a CPU with no pinned build, touching nothing', async () => {
  const root = tmp();
  const mac = rust({ platform: 'darwin' });
  assert.equal(await ensureAgentRust(root, mac.d), undefined);
  const arm = rust({ arch: 'arm64' });
  assert.equal(await ensureAgentRust(root, arm.d), undefined);
  assert.ok(arm.said.some((l) => l.includes('no pinned rustup') && l.includes('win32-arm64')), arm.said.join('\n'));
  assert.deepEqual([mac.ran, mac.urls, arm.ran, arm.urls], [[], [], [], []]);
  assert.ok(!fs.existsSync(path.join(root, 'tools')));
});

test('the pins: a digest and a triple for each build, and the toolchain folder rustup lays out', () => {
  assert.deepEqual(Object.keys(PINNED_RUSTUP.assets).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64']);
  for (const a of Object.values(PINNED_RUSTUP.assets)) {
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.match(a.triple, /^(x86_64|aarch64)-/);
  }
  assert.ok(PINNED_RUSTUP.base.endsWith(`/${PINNED_RUSTUP.version}`));
  assert.equal(rustToolchainFolder('win32-x64'), '1.94.0-x86_64-pc-windows-msvc');
  assert.equal(rustToolchainFolder('linux-arm64'), '1.94.0-aarch64-unknown-linux-gnu');
  assert.equal(DAEMON_RUST_FOLDER, 'rust-1.94.0');
  assert.equal(agentRustToolchainBin(tmp(), 'ia32'), undefined);
});

test('pinnedRustReady is ok only for a whole-tree stamp of the pinned rustup that every file of the copy still matches', () => {
  const root = tmp();
  const dir = agentRustDir(root);
  assert.deepEqual(pinnedRustReady(root, 'x64'), { ok: false, why: 'none there' });
  const bin = path.join('rustup', 'toolchains', TC, 'bin');
  const files = { 'bin/rustup.exe': 'rustup', [`${bin.replaceAll(path.sep, '/')}/rustc.exe`]: 'rustc', [`${bin.replaceAll(path.sep, '/')}/cargo.exe`]: 'cargo' };
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  assert.equal(pinnedRustReady(root, 'x64').ok, false, 'the folder alone is not enough: no stamp');
  const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
  const stamp = (o: object) => fs.writeFileSync(agentRustStamp(root), JSON.stringify({ version: PINNED_RUST.toolchain, archive: PINNED_RUSTUP.assets[TARGET].sha256, tree: true, files: Object.fromEntries(Object.entries(files).map(([f, c]) => [f, hash(c)])), ...o }));
  stamp({});
  assert.deepEqual(pinnedRustReady(root, 'x64'), { ok: true, why: 'stamped' });
  stamp({ archive: sum });
  assert.match(pinnedRustReady(root, 'x64').why, /a stamp of another build/, 'a stamp of another archive');
  stamp({ version: '1.93.0' });
  assert.equal(pinnedRustReady(root, 'x64').ok, false, 'a stamp of another toolchain');
  stamp({ tree: undefined });
  assert.match(pinnedRustReady(root, 'x64').why, /before w7004 step 3a/, 'a stamp of the programs only');
  stamp({});
  fs.writeFileSync(path.join(dir, bin, 'cargo.exe'), 'changed');
  assert.match(pinnedRustReady(root, 'x64').why, /not the ones stamped.*cargo\.exe/, 'a changed program');
  fs.writeFileSync(path.join(dir, bin, 'cargo.exe'), 'cargo');
  fs.writeFileSync(path.join(dir, bin, 'cargo.dll'), 'planted');
  assert.match(pinnedRustReady(root, 'x64').why, /cargo\.dll/, 'a file added beside the programs');
  fs.rmSync(path.join(dir, bin, 'cargo.dll'));
  assert.equal(pinnedRustReady(root, 'x64').ok, true);
  fs.writeFileSync(agentRustStamp(root), '{ not json');
  assert.equal(pinnedRustReady(root, 'x64').ok, false, 'a stamp that cannot be read');
  assert.match(pinnedRustReady(root, 'ia32').why, /no pinned rustup 1\.29\.3 build for win32-ia32/, 'a CPU with no pinned build');
});

test('a copy ensureAgentRust placed against the pinned digest is the one pinnedRustReady accepts', async () => {
  // A fake download cannot meet the pinned digest, so the copy is placed with the test digest and stamped again as the pinned archive.
  const root = tmp();
  assert.equal((await ensureAgentRust(root, rust().d))?.status, 'installed');
  assert.equal(pinnedRustReady(root, 'x64').ok, false, 'a stamp of the test digest is not the pinned archive');
  const st = JSON.parse(fs.readFileSync(agentRustStamp(root), 'utf8')) as { archive: string };
  st.archive = PINNED_RUSTUP.assets[TARGET].sha256;
  fs.writeFileSync(agentRustStamp(root), JSON.stringify(st));
  assert.deepEqual(pinnedRustReady(root, 'x64'), { ok: true, why: 'stamped' });
});

function holding(held: (p: string) => boolean): () => void {
  const orig = fs.rmSync;
  (fs as { rmSync: typeof fs.rmSync }).rmSync = ((p: fs.PathLike, o?: fs.RmOptions) => {
    if (held(String(p))) throw Object.assign(new Error(`EPERM, Permission denied: '${String(p)}'`), { code: 'EPERM' });
    return orig(p, o);
  }) as typeof fs.rmSync;
  return () => void ((fs as { rmSync: typeof fs.rmSync }).rmSync = orig);
}

test('w9567: a put-aside rust.old-* copy held by a running cargo/rustc does not fail the install: the new copy is placed and stamped, the old one stays and a later run removes it once nothing holds it', async () => {
  const root = tmp();
  const tools = path.join(root, 'tools');
  const now = Date.now();
  const first = rust();
  first.d.now = () => now - 10_000;
  await ensureAgentRust(root, first.d);
  // BEAST, 2026-12-17: an explicit ACE on tools\rust triggered a replacement while cargo/rustc still ran from the old copy.
  const { d, said } = rust({ own: { '': 'BEAST\\rydin:(OI)(CI)(F)' } });
  d.now = () => now;
  let stillHeld = true;
  const restore = holding((p) => stillHeld && /rust\.old-\d+$/.test(p));
  try {
    assert.deepEqual(await ensureAgentRust(root, d), { dir: agentRustDir(root), status: 'installed' });
    assert.ok(!said.some((l) => l.startsWith('WARNING')), said.join('\n'));
    assert.ok(said.some((l) => l.includes(`rust.old-${now}`) && l.includes('still held (EPERM)')), said.join('\n'));
    assert.deepEqual(fs.readdirSync(tools).sort(), ['rust', 'rust.json', `rust.old-${now}`]);
    const next = rust();
    next.d.now = () => now + 60_000;
    assert.equal((await ensureAgentRust(root, next.d))?.status, 'current', 'the new copy is the stamped one');
    assert.deepEqual(next.urls, []);
    assert.ok(fs.existsSync(path.join(tools, `rust.old-${now}`)), 'a fresh put-aside copy is never removed by a tidy');
    // An hour on, still held: it stays, and the run says so without a WARNING.
    const later = rust();
    later.d.now = () => now + LEFTOVER_MS + 60_000;
    assert.equal((await ensureAgentRust(root, later.d))?.status, 'current');
    assert.ok(later.said.some((l) => l.includes(`rust.old-${now}`) && l.includes('still held')), later.said.join('\n'));
    assert.ok(!later.said.some((l) => l.startsWith('WARNING')), later.said.join('\n'));
    assert.ok(fs.existsSync(path.join(tools, `rust.old-${now}`)));
  } finally {
    restore();
  }
  // The holder has exited: the next run removes it.
  stillHeld = false;
  const healed = rust();
  healed.d.now = () => now + LEFTOVER_MS + 120_000;
  assert.equal((await ensureAgentRust(root, healed.d))?.status, 'current');
  assert.deepEqual(fs.readdirSync(tools).sort(), ['rust', 'rust.json']);
  assert.ok(!healed.said.some((l) => l.includes('still held')), healed.said.join('\n'));
});

test('w9567: leftover rust.old-* copies of earlier runs are removed once an hour old, and one still held stays without a WARNING', async () => {
  const root = tmp();
  const tools = path.join(root, 'tools');
  const now = Date.now();
  const first = rust();
  first.d.now = () => now - 3 * LEFTOVER_MS;
  await ensureAgentRust(root, first.d);
  const stale = [`rust.old-${now - 2 * LEFTOVER_MS}`, `rust.old-${now - LEFTOVER_MS - 1}`, `rust-${PINNED_RUST.toolchain}.part-${now - 2 * LEFTOVER_MS}`];
  const held = `rust.old-${now - 3 * LEFTOVER_MS}`;
  const fresh = `rust.old-${now - 1000}`;
  for (const n of [...stale, held, fresh]) {
    fs.mkdirSync(path.join(tools, n, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tools, n, 'bin', 'rustup.exe'), 'old');
  }
  const { d, said, urls } = rust();
  d.now = () => now;
  const restore = holding((p) => p.endsWith(held));
  try {
    assert.equal((await ensureAgentRust(root, d))?.status, 'current');
  } finally {
    restore();
  }
  assert.deepEqual(urls, [], 'the stamped copy is kept');
  assert.deepEqual(fs.readdirSync(tools).sort(), ['rust', 'rust.json', fresh, held].sort());
  assert.ok(said.some((l) => l.includes(held) && l.includes('still held')), said.join('\n'));
  assert.ok(!said.some((l) => l.startsWith('WARNING')), said.join('\n'));
});

/** fs.<name> replaced while `f` runs: `fail` answers the error code a call gets, or nothing for the real one. */
async function failing<T>(name: 'renameSync' | 'openSync', fail: (a: string, b: string) => string | undefined, f: () => Promise<T>): Promise<T> {
  const fns = fs as unknown as Record<string, (...a: unknown[]) => unknown>;
  const orig = fns[name]!;
  fns[name] = (...a) => {
    const code = fail(String(a[0]), String(a[1]));
    if (code) throw Object.assign(new Error(`${code}: ${name}`), { code });
    return orig(...a);
  };
  try {
    return await f();
  } finally {
    fns[name] = orig;
  }
}
/** A root whose placed copy is marked, so a test can tell it from a new one; its stamp no longer matches unless `healthy`. */
async function placed(healthy = false): Promise<{ root: string; kept: () => boolean }> {
  const root = tmp();
  await ensureAgentRust(root, rust().d);
  const mark = path.join(agentRustDir(root), 'bin', 'note.txt');
  // As bigint: NTFS ids pass 2^53, and two folders' can round to the same number.
  const ino = fs.statSync(agentRustDir(root), { bigint: true }).ino;
  if (!healthy) fs.writeFileSync(mark, 'older');
  return { root, kept: () => fs.existsSync(agentRustDir(root)) && fs.statSync(agentRustDir(root), { bigint: true }).ino === ino };
}

test('w11165: entries tools hands down without the "(I)" mark leave a healthy copy where it is; one of its own still replaces it', async () => {
  const { root, kept } = await placed(true);
  const a = rust({ own: { '': 'BEAST\\rydin:(OI)(CI)(F)' }, handed: ['BEAST\\rydin:(OI)(CI)(F)'] });
  assert.equal((await ensureAgentRust(root, a.d))?.status, 'current', a.said.join('\n'));
  assert.deepEqual(a.urls, []);
  assert.ok(kept());
  const b = rust({ own: { '': 'Everyone:(OI)(CI)(F)' }, handed: ['BEAST\\rydin:(OI)(CI)(F)'] });
  assert.equal((await ensureAgentRust(root, b.d))?.status, 'installed');
});

test('w11165: a rustc that does not answer in time is asked again with longer, and one that never does is called slow, not wrong', async () => {
  const a = rust({ slow: 1 });
  assert.equal((await ensureAgentRust(tmp(), a.d))?.status, 'installed', a.said.join('\n'));
  assert.equal(a.waits.length, 3, 'rustc twice, cargo once');
  assert.ok(a.waits[1]! > a.waits[0]!);
  const { root, kept } = await placed();
  const b = rust({ slow: 9 });
  assert.equal(await ensureAgentRust(root, b.d), undefined);
  assert.ok(b.said.some((l) => l.startsWith('WARNING') && l.includes('the installed rustc did not answer in 30 s, then 180 s')), b.said.join('\n'));
  assert.ok(kept());
  const c = rust();
  assert.equal((await ensureAgentRust(root, c.d))?.status, 'installed', 'the next update heals it');
});

test('w11165: a rustc that fails is asked once, and the WARNING says how it failed', async () => {
  const { root, kept } = await placed();
  const { d, said, waits } = rust({ versionFails: { code: 5, stdout: '', stderr: 'Access is denied.' } });
  assert.equal(await ensureAgentRust(root, d), undefined);
  assert.ok(said.some((l) => l.startsWith('WARNING') && l.includes('rustc did not say its version (exit 5: Access is denied.)')), said.join('\n'));
  assert.equal(waits.length, 1);
  assert.ok(kept());
});

test('w11165: a stage held for a moment is waited for with the installed copy still in place; held for good, that copy stays', async () => {
  const { root, kept } = await placed();
  const live = agentRustDir(root);
  let n = 0;
  const inPlace: boolean[] = [];
  const isStage = (a: string) => /rust-1\.94\.0\.part-\d+$/.test(a);
  const forGood = rust();
  assert.equal(await failing('renameSync', (a) => (isStage(a) ? (inPlace.push(fs.existsSync(live)), 'EPERM') : undefined), () => ensureAgentRust(root, forGood.d)), undefined);
  assert.deepEqual(inPlace, Array(6).fill(true), 'the installed copy is in place at every try');
  assert.ok(kept());
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['rust', 'rust.json']);
  const a = rust();
  assert.equal((await failing('renameSync', (f) => (isStage(f) && ++n < 4 ? 'EPERM' : undefined), () => ensureAgentRust(root, a.d)))?.status, 'installed', a.said.join('\n'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['rust', 'rust.json']);
});

test('w11165: when the new copy cannot take its place, the one put aside comes back, even if it is held for a moment', async () => {
  const { root, kept } = await placed();
  const live = agentRustDir(root);
  let back = 0;
  const { d, said } = rust();
  const r = await failing('renameSync', (a, b) => (b !== live ? undefined : /\.old-\d+$/.test(a) ? (++back < 3 ? 'EBUSY' : undefined) : 'EPERM'), () => ensureAgentRust(root, d));
  assert.equal(r, undefined);
  assert.ok(said.some((l) => l.startsWith('WARNING')), said.join('\n'));
  assert.ok(kept(), 'the copy that was there is back');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['rust', 'rust.json']);
});

test('w11165: a toolchain a build is running is never swapped, whether it ran before the download or started during it', async () => {
  const { root, kept } = await placed();
  const live = path.join(agentRustDir(root), 'rustup', 'toolchains', TC, 'bin', 'rustc.exe');
  for (const from of [1, 2]) {
    let asked = 0;
    const { d, said, urls } = rust();
    const r = await failing('openSync', (p, flags) => (p === live && flags === 'r+' && ++asked >= from ? 'EBUSY' : undefined), () => ensureAgentRust(root, d));
    assert.equal(r, undefined);
    assert.equal(urls.length, from - 1, 'nothing is downloaded for a swap that cannot happen');
    assert.ok(said.some((l) => l.includes('rustc.exe is running; it stays until the next rollout')), said.join('\n'));
    assert.ok(!said.some((l) => l.startsWith('WARNING')), said.join('\n'));
    assert.ok(kept());
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['rust', 'rust.json']);
  }
  assert.equal((await ensureAgentRust(root, rust().d))?.status, 'installed', 'the build has ended');
});

test('w11165: a build that starts while a held copy is waited for, or as it is put aside, keeps its toolchain', async () => {
  const { root, kept } = await placed();
  const live = agentRustDir(root);
  const exe = path.join('rustup', 'toolchains', TC, 'bin', 'rustc.exe');
  const only = () => assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['rust', 'rust.json']);
  let tries = 0;
  const a = rust();
  await failing('openSync', (p, f) => (p === path.join(live, exe) && f === 'r+' && tries ? 'EBUSY' : undefined), () =>
    failing('renameSync', (p) => (p === live && ++tries === 1 ? 'EPERM' : undefined), () => ensureAgentRust(root, a.d)));
  assert.equal(tries, 1, 'no second try once it runs');
  assert.ok(kept() && a.said.some((l) => l.includes('rustc.exe is running')), a.said.join('\n'));
  only();
  const b = rust();
  await failing('openSync', (p, f) => (/rust\.old-\d+/.test(p) && f === 'r+' ? 'EBUSY' : undefined), () => ensureAgentRust(root, b.d));
  assert.ok(kept() && b.said.some((l) => l.includes('started from the rust')), b.said.join('\n'));
  only();
  tries = 0;
  const c = rust();
  assert.equal((await failing('renameSync', (p) => (p === live && ++tries < 3 ? 'EPERM' : undefined), () => ensureAgentRust(root, c.d)))?.status, 'installed', 'a copy held for a moment is waited for');
});

test('w11165: a new copy whose files cannot be hashed never takes the place of the old one', async () => {
  const { root, kept } = await placed();
  const { d, said } = rust();
  // Only the hashing read of the new copy fails (openRegular's numeric flags), wherever it stands by then: the stage, or its place once swapped.
  let refused = 0;
  const r = await failing('openSync', (p, f) => (/^\d+$/.test(f) && p.endsWith('settings.toml') && said.some((l) => l.includes('replaced')) ? (refused++, 'EIO') : undefined), () => ensureAgentRust(root, d));
  assert.equal(r, undefined);
  assert.equal(refused, 1, 'the new copy was read');
  assert.ok(said.some((l) => l.startsWith('WARNING')), said.join('\n'));
  assert.ok(kept());
});

test('w11165: a build that runs the toolchain of an older pin keeps it too', async () => {
  const { root, kept } = await placed();
  const chains = path.join(agentRustDir(root), 'rustup', 'toolchains');
  fs.renameSync(path.join(chains, TC), path.join(chains, '1.80.0-x86_64-pc-windows-msvc'));
  const { d, said, urls } = rust();
  await failing('openSync', (p, f) => (p.includes('1.80.0') && p.endsWith('rustc.exe') && f === 'r+' ? 'EBUSY' : undefined), () => ensureAgentRust(root, d));
  assert.ok(kept() && said.some((l) => l.includes('rustc.exe is running')), said.join('\n'));
  assert.deepEqual(urls, []);
});

test('w11165: when the new copy cannot get its stamp, the old copy and its stamp come back', async () => {
  const { root, kept } = await placed();
  const stamp = path.join(root, 'tools', 'rust.json');
  const before = fs.readFileSync(stamp, 'utf8');
  const { d, said } = rust();
  const r = await failing('openSync', (p, f) => (p === stamp && f.startsWith('w') ? 'EBUSY' : undefined), () =>
    failing('renameSync', (_, to) => (to === stamp ? 'EBUSY' : undefined), () => ensureAgentRust(root, d)));
  assert.equal(r, undefined);
  assert.ok(said.some((l) => l.startsWith('WARNING')), said.join('\n'));
  assert.ok(kept());
  assert.equal(fs.readFileSync(stamp, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['rust', 'rust.json']);
});

test('w11165: when neither the stamp nor the old copy can be put in place, the new copy stays rather than none', async () => {
  const { root } = await placed();
  const live = agentRustDir(root);
  const { d } = rust();
  const r = await failing('renameSync', (from, to) => (to === path.join(root, 'tools', 'rust.json') || (to === live && /\.old-\d+$/.test(from)) ? 'EBUSY' : undefined), () => ensureAgentRust(root, d));
  assert.equal(r, undefined);
  assert.ok(fs.existsSync(path.join(live, 'rustup', 'toolchains', TC, 'bin', 'rustc.exe')));
  assert.equal((await ensureAgentRust(root, rust().d))?.status, 'current', 'its bytes are the ones the stamp names');
});

test('w11165: the only copy, left aside and held, is waited for and never tidied away', async () => {
  const { root } = await placed(true);
  const now = Date.now();
  const tools = path.join(root, 'tools');
  const name = `rust.old-${now - LEFTOVER_MS - 1000}`;
  fs.renameSync(agentRustDir(root), path.join(tools, name));
  const run = async (fails: number) => {
    let n = 0;
    const { d, said } = rust({ download: async () => Promise.reject(new Error('offline')) });
    d.now = () => now;
    const r = await failing('renameSync', (p) => (p.endsWith(name) && ++n <= fails ? 'EPERM' : undefined), () => ensureAgentRust(root, d));
    return { r, said: said.join('\n') };
  };
  const held = await run(Infinity);
  assert.equal(held.r, undefined);
  assert.deepEqual(fs.readdirSync(tools).sort(), ['rust.json', name], held.said);
  const freed = await run(2);
  assert.equal(freed.r?.status, 'current', freed.said);
});

test('w11165: a copy left aside by an update that stopped halfway goes back before the tidy, network or not', async () => {
  const { root } = await placed(true);
  const now = Date.now();
  const tools = path.join(root, 'tools');
  fs.renameSync(agentRustDir(root), path.join(tools, `rust.old-${now - LEFTOVER_MS - 1000}`));
  const { d, said, urls } = rust({ download: async () => Promise.reject(new Error('offline')) });
  d.now = () => now;
  assert.equal((await ensureAgentRust(root, d))?.status, 'current', said.join('\n'));
  assert.deepEqual(urls, []);
  assert.deepEqual(fs.readdirSync(tools).sort(), ['rust', 'rust.json']);
});
