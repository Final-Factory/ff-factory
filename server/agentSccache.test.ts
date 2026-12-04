import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { agentSccacheDir, agentSccacheStamp, daemonSccacheLayout, daemonSccacheReady, ensureAgentSccache, pinnedSccacheReady, rmInside, sccacheCacheDir, sccacheLayout, type AgentSccacheDeps } from './agentSccache.ts';
import { LEFTOVER_MS } from './agentUvGh.ts';
import { PINNED_SCCACHE, SCCACHE_FOLDER, SCCACHE_VERSION } from './sccachePin.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w7864: the sccache every root keeps at <root>/tools/sccache-0.20.1, and the local cache folder beside it. As
 * agentUvGh.test.ts, on every OS: a fake download and a fake tar, a wrong digest refused, the unpacked program run once before
 * the swap, a stamped copy left alone, a failure leaving what was there and only saying WARNING.
 */

const tmp = () => tmpDir('agent-sccache-');
const bytes = Buffer.from('an sccache release');
const sum = crypto.createHash('sha256').update(bytes).digest('hex');

/** `icacls <dir> /T /C` as agentUvGh.test.ts prints it: every entry inherits Medium; `own` adds a line to the entries it names ('' is the folder). */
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
  platform?: NodeJS.Platform;
  arch?: string;
  says?: string;
  unpackFails?: boolean;
  /** The archive unpacks without its program. */
  noProgram?: boolean;
  own?: Record<string, string>;
  download?: AgentSccacheDeps['download'];
}

/** The daemon's own folder of a test root (`<root>/daemon`, as an install lays it out) unless the deps name one. */
const daemonOf = (root: string) => path.join(root, 'daemon');
const ensure = (root: string, d: AgentSccacheDeps) => ensureAgentSccache(root, { ...d, daemonDir: d.daemonDir || daemonOf(root) });

/** The stamp as a placement with the real digest leaves it (the fake downloads' own digest stands in for it while they run). */
const asPinned = (root: string) => {
  const st = JSON.parse(fs.readFileSync(agentSccacheStamp(root), 'utf8')) as { archive: string };
  fs.writeFileSync(agentSccacheStamp(root), JSON.stringify({ ...st, archive: PINNED_SCCACHE.assets['darwin-arm64'].sha256 }));
};

const TARGET = (o: Opts) => `${o.platform ?? 'darwin'}-${o.arch ?? 'arm64'}` as keyof typeof PINNED_SCCACHE.assets;

/** A `tar -xf` that unpacks what the real archives hold: sccache-v0.20.1-<triple>/{sccache|sccache.exe,LICENSE,README.md}; the program's text is what it says to --version. */
function fake(o: Opts = {}) {
  const said: string[] = [];
  const ran: string[] = [];
  const urls: string[] = [];
  const platform = o.platform ?? 'darwin';
  const exe = platform === 'win32' ? 'sccache.exe' : 'sccache';
  const d: AgentSccacheDeps = {
    daemonDir: '',
    platform,
    arch: o.arch ?? 'arm64',
    sha256: sum,
    tar: 'tar.fake',
    say: (l) => void said.push(l),
    download:
      o.download ??
      (async (url) => {
        urls.push(url);
        return bytes;
      }),
    exec: async (cmd, args) => {
      ran.push(`${path.basename(cmd)} ${args.join(' ')}`);
      if (cmd === 'tar.fake') {
        if (o.unpackFails) return { code: 1, stdout: '', stderr: 'bad archive' };
        const inner = path.join(args[args.indexOf('-C') + 1]!, PINNED_SCCACHE.assets[TARGET(o)]!.inner);
        fs.mkdirSync(inner);
        if (!o.noProgram) fs.writeFileSync(path.join(inner, exe), `sccache ${o.says ?? SCCACHE_VERSION}`);
        fs.writeFileSync(path.join(inner, 'LICENSE'), 'Apache-2.0');
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'icacls' && args.includes('/T')) {
        const own = o.own;
        o.own = undefined;
        return { code: 0, stdout: icaclsTree(args[0]!, own), stderr: '' };
      }
      if (args[0] === '--version') return { code: 0, stdout: `${fs.readFileSync(cmd, 'utf8')}\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { d, said, ran, urls };
}

test('places the pinned sccache at <root>/tools/sccache-0.20.1 from its archive, makes the local cache folder, runs the unpacked one before the swap and keeps a stamped copy', async () => {
  const root = tmp();
  const { d, ran, urls, said } = fake();
  d.now = () => 42;
  const r = await ensure(root, d);
  assert.deepEqual(r, { dir: agentSccacheDir(root), status: 'installed' });
  assert.deepEqual(urls, [`${PINNED_SCCACHE.base}/${PINNED_SCCACHE.assets['darwin-arm64'].file}`]);
  assert.ok(fs.existsSync(path.join(agentSccacheDir(root), 'sccache')));
  assert.ok(fs.statSync(sccacheCacheDir(root)).isDirectory(), '<root>/cache/sccache exists');
  assert.equal(sccacheCacheDir(root), path.join(root, 'cache', 'sccache'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), [SCCACHE_FOLDER, `${SCCACHE_FOLDER}.json`], 'no stage or archive left behind');
  assert.ok(ran.some((x) => x.startsWith('sccache --version')));
  assert.ok(ran.some((x) => x.startsWith('tar.fake -xf') && x.includes(`sccache-${SCCACHE_VERSION}.part-42`)));
  assert.ok(said.some((l) => l.includes('placed')), said.join('\n'));
  const again = fake();
  assert.deepEqual(await ensure(root, again.d), { dir: agentSccacheDir(root), status: 'current' });
  assert.deepEqual(again.ran, [], 'a stamped copy is current with nothing downloaded or run (labels are read on Windows only)');
  assert.deepEqual(again.urls, []);
  assert.ok(fs.existsSync(agentSccacheStamp(root)));
  assert.equal(pinnedSccacheReady(root, 'darwin', 'arm64').ok, false, 'a stamp of the fake digest is not the pinned one');
  asPinned(root);
  assert.deepEqual(pinnedSccacheReady(root, 'darwin', 'arm64'), { ok: true, why: 'stamped' });
});

test('each OS and CPU downloads its own build, and Linux gets the musl one', async () => {
  for (const [platform, arch, want] of [['linux', 'x64', 'x86_64-unknown-linux-musl.tar.gz'], ['linux', 'arm64', 'aarch64-unknown-linux-musl.tar.gz'], ['darwin', 'x64', 'x86_64-apple-darwin.tar.gz'], ['win32', 'x64', 'x86_64-pc-windows-msvc.zip']] as const) {
    const root = tmp();
    const f = fake({ platform, arch });
    assert.equal((await ensure(root, f.d))?.status, 'installed', `${platform}-${arch}`);
    assert.ok(f.urls[0]!.endsWith(`/v0.20.1/sccache-v0.20.1-${want}`), f.urls[0]);
    assert.ok(fs.existsSync(path.join(agentSccacheDir(root), platform === 'win32' ? 'sccache.exe' : 'sccache')));
  }
});

test('a program is made executable where a mode means something', async () => {
  if (process.platform === 'win32') return;
  const root = tmp();
  await ensure(root, fake({ platform: 'linux', arch: 'x64' }).d);
  assert.ok((fs.statSync(path.join(agentSccacheDir(root), 'sccache')).mode & 0o111) !== 0);
});

test('a program changed since the stamp is replaced from a fresh download, and the installed one is never run', async () => {
  const root = tmp();
  await ensure(root, fake().d);
  fs.writeFileSync(path.join(agentSccacheDir(root), 'sccache'), 'sccache 0.20.1 but not the one stamped');
  const f = fake();
  assert.equal((await ensure(root, f.d))?.status, 'installed');
  assert.deepEqual(f.urls, [], 'copied again from the daemon\'s checked copy, with no download');
  assert.deepEqual(f.ran, [], 'and nothing run');
  assert.equal(fs.readFileSync(path.join(agentSccacheDir(root), 'sccache'), 'utf8'), 'sccache 0.20.1');
  asPinned(root);
  assert.deepEqual(pinnedSccacheReady(root, 'darwin', 'arm64'), { ok: true, why: 'stamped' });
  fs.writeFileSync(path.join(agentSccacheDir(root), 'sccache'), 'swapped');
  assert.match(pinnedSccacheReady(root, 'darwin', 'arm64').why, /changed|differs|not|stamp/i);
  assert.equal(pinnedSccacheReady(root, 'darwin', 'arm64').ok, false, 'a program changed since the stamp is not ready');
});

test('a download with another digest is refused with a WARNING and nothing is placed; the cache folder is still made', async () => {
  const root = tmp();
  const f = fake();
  f.d.sha256 = undefined;
  assert.equal(await ensure(root, f.d), undefined);
  assert.ok(f.said.some((l) => l.startsWith('WARNING: sccache') && l.includes('not the pinned')), f.said.join('\n'));
  assert.ok(!fs.existsSync(agentSccacheDir(root)));
  assert.ok(!fs.existsSync(path.join(root, 'tools')) || fs.readdirSync(path.join(root, 'tools')).length === 0, 'no stage under tools/');
  assert.ok(!fs.existsSync(daemonSccacheLayout(daemonOf(root)).dir), 'no daemon copy either');
  assert.deepEqual(fs.existsSync(path.join(daemonOf(root), 'tools')) ? fs.readdirSync(path.join(daemonOf(root), 'tools')) : [], [], 'and no stage in the daemon\'s folder');
  assert.ok(fs.existsSync(sccacheCacheDir(root)));
  assert.equal(pinnedSccacheReady(root, 'darwin', 'arm64').ok, false);
});

test('a download that fails, an archive that does not unpack, one without the program, or a program that says another version fails with a WARNING and leaves the old copy', async () => {
  const root = tmp();
  await ensure(root, fake().d);
  const was = fs.readFileSync(path.join(agentSccacheDir(root), 'sccache'), 'utf8');
  fs.writeFileSync(path.join(agentSccacheDir(root), 'sccache'), 'changed'); // not current: every run below tries a replacement
  for (const [name, o] of [
    ['download', { download: async () => { throw new Error('offline'); } }],
    ['unpack', { unpackFails: true }],
    ['program', { noProgram: true }],
    ['version', { says: '0.19.0' }],
  ] as [string, Opts][]) {
    fs.rmSync(daemonOf(root), { recursive: true, force: true }); // the daemon's copy gone too: every run below downloads
    const f = fake(o);
    assert.equal(await ensure(root, f.d), undefined, name);
    assert.ok(f.said.some((l) => l.startsWith('WARNING: sccache:')), `${name}: ${f.said.join('\n')}`);
    assert.equal(fs.readFileSync(path.join(agentSccacheDir(root), 'sccache'), 'utf8'), 'changed', `${name}: the copy there stays`);
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), [SCCACHE_FOLDER, `${SCCACHE_FOLDER}.json`], `${name}: no stage left`);
  }
  assert.equal(was, 'sccache 0.20.1');
});

test('a CPU with no pinned build places nothing and says so, without a WARNING', async () => {
  const root = tmp();
  const f = fake({ platform: 'linux', arch: 'ia32' });
  assert.equal(await ensure(root, f.d), undefined);
  assert.ok(f.said.some((l) => l.includes('no pinned sccache') && !l.startsWith('WARNING')));
  assert.ok(!fs.existsSync(path.join(root, 'tools')));
  assert.equal(pinnedSccacheReady(root, 'linux', 'ia32').ok, false);
});

test('each run stages in its own folder and removes only its own old stages and .old-* copies an hour old by the time in their name', async () => {
  const root = tmp();
  const tools = path.join(root, 'tools');
  fs.mkdirSync(tools, { recursive: true });
  const now = Date.now();
  const longAgo = now - LEFTOVER_MS - 60_000;
  const make = (n: string) => {
    fs.mkdirSync(path.join(tools, n));
    fs.utimesSync(path.join(tools, n), new Date(longAgo), new Date(longAgo));
  };
  const gone = [`sccache-0.20.1.part-${longAgo}`, `sccache.old-${longAgo}`];
  const kept = [`sccache.old-${now - 1000}`, `sccache-0.20.1.part-${now - 1000}`, `sccacheX.old-${longAgo}`, 'uv.old-1', `uv-0.13.10.part-${longAgo}`];
  for (const n of [...gone, ...kept]) make(n);
  const f = fake();
  f.d.now = () => now;
  assert.equal((await ensure(root, f.d))?.status, 'installed');
  assert.deepEqual(fs.readdirSync(tools).sort(), [...kept, SCCACHE_FOLDER, `${SCCACHE_FOLDER}.json`].sort());
});

test('Windows: a stamped copy a Low label lets a Low worker write is replaced; one with Medium-inherited labels is current', async () => {
  const root = tmp();
  await ensure(root, fake({ platform: 'win32', arch: 'x64' }).d);
  const ok = fake({ platform: 'win32', arch: 'x64' });
  assert.equal((await ensure(root, ok.d))?.status, 'current');
  assert.deepEqual(ok.ran, [`icacls ${agentSccacheDir(root)} /T /C`], 'only its labels are read');
  const low = fake({ platform: 'win32', arch: 'x64', own: { '': 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)' } });
  assert.equal((await ensure(root, low.d))?.status, 'installed');
  assert.ok(low.said.some((l) => l.includes('let a Low worker write it')), low.said.join('\n'));
  assert.ok(!low.ran.some((x) => x.includes('/setintegritylevel')), 'nothing is ever labelled');
});

test('the layout is spelled as the platform spells paths, whatever runs it', () => {
  assert.deepEqual(sccacheLayout('D:\\ffw', 'win32'), { dir: 'D:\\ffw\\tools\\sccache-0.20.1', stamp: 'D:\\ffw\\tools\\sccache-0.20.1.json', exe: 'D:\\ffw\\tools\\sccache-0.20.1\\sccache.exe', cache: 'D:\\ffw\\cache\\sccache' });
  assert.deepEqual(sccacheLayout('/home/w/ffw', 'linux'), { dir: '/home/w/ffw/tools/sccache-0.20.1', stamp: '/home/w/ffw/tools/sccache-0.20.1.json', exe: '/home/w/ffw/tools/sccache-0.20.1/sccache', cache: '/home/w/ffw/cache/sccache' });
});

test('the pin: v0.20.1, a digest and a release URL for each of the five builds', () => {
  assert.equal(SCCACHE_VERSION, '0.20.1');
  assert.deepEqual(Object.keys(PINNED_SCCACHE.assets).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64']);
  for (const a of Object.values(PINNED_SCCACHE.assets)) {
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.ok(a.file.includes('v0.20.1') && a.inner === a.file.replace(/\.(tar\.gz|zip)$/, ''), a.file);
  }
  assert.ok(PINNED_SCCACHE.base.endsWith('/v0.20.1'));
  assert.ok(PINNED_SCCACHE.assets['win32-x64'].file.endsWith('.zip'));
});

test('pinnedSccacheReady is ok only for a whole-tree stamp of the pinned archive that every file still matches', () => {
  const root = tmp();
  assert.deepEqual(pinnedSccacheReady(root, 'linux', 'x64'), { ok: false, why: 'none there' });
  const dir = agentSccacheDir(root);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'sccache'), 'x');
  assert.equal(pinnedSccacheReady(root, 'linux', 'x64').ok, false, 'the folder alone is not enough: no stamp');
});

test('w8105: the archive is unpacked and run only in a stage inside the daemon\'s folder; the daemon\'s private copy is stamped {version, archive, exe}, and tools/ gets a plain copy that is never run', async () => {
  const root = tmp();
  const { d, ran } = fake();
  d.now = () => 7;
  assert.equal((await ensure(root, d))?.status, 'installed');
  const own = daemonSccacheLayout(daemonOf(root), 'darwin');
  const exe = fs.readFileSync(own.exe);
  assert.equal(exe.toString(), 'sccache 0.20.1');
  const stamp = JSON.parse(fs.readFileSync(own.stamp, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(stamp, { version: SCCACHE_VERSION, archive: sum, exe: crypto.createHash('sha256').update(exe).digest('hex') });
  assert.deepEqual(fs.readdirSync(own.tools).sort(), [SCCACHE_FOLDER, `${SCCACHE_FOLDER}.json`], 'no stage left in the daemon\'s folder');
  const tar = ran.find((x) => x.startsWith('tar.fake'))!;
  assert.ok(tar.includes(path.join(daemonOf(root), 'tools', `${SCCACHE_FOLDER}.part-7`)), tar);
  // every program run is in the daemon's stage, none under <root>/tools
  const runs: string[] = [];
  const f = fake();
  f.d.exec = async (cmd, args) => {
    runs.push(cmd);
    return d.exec(cmd, args);
  };
  fs.rmSync(daemonOf(root), { recursive: true, force: true });
  fs.rmSync(agentSccacheDir(root), { recursive: true, force: true });
  assert.equal((await ensure(root, f.d))?.status, 'installed');
  const sccacheRuns = runs.filter((c) => path.basename(c) === 'sccache');
  assert.equal(sccacheRuns.length, 1);
  assert.ok(sccacheRuns[0]!.startsWith(path.join(daemonOf(root), 'tools', `${SCCACHE_FOLDER}.part-`)), sccacheRuns[0]);
  assert.ok(!runs.some((c) => c.startsWith(path.join(root, 'tools'))), 'nothing under <root>/tools is ever run');
  // tools/ holds the same bytes, in files of its own (no hard link to the daemon's copy)
  const copy = path.join(agentSccacheDir(root), 'sccache');
  assert.deepEqual(fs.readFileSync(copy), exe);
  assert.notEqual(fs.statSync(copy).ino, fs.statSync(own.exe).ino);
  assert.equal(fs.statSync(copy).nlink, 1);
  if (process.platform !== 'win32') assert.ok((fs.statSync(copy).mode & 0o111) !== 0, 'tools/ program executable');
  assert.equal(daemonSccacheReady(daemonOf(root), 'darwin', 'arm64', sum), true);
});

test('w8105: daemonSccacheReady refuses a missing stamp, another archive or version, a program whose bytes changed, and links in its path', async () => {
  const root = tmp();
  await ensure(root, fake().d);
  const dd = daemonOf(root);
  const own = daemonSccacheLayout(dd, 'darwin');
  const ready = () => daemonSccacheReady(dd, 'darwin', 'arm64', sum);
  assert.equal(ready(), true);
  assert.equal(daemonSccacheReady(dd, 'darwin', 'arm64'), false, 'the pinned digest is not the fake one: a new pin turns it off');
  assert.equal(daemonSccacheReady('daemon', 'darwin', 'arm64', sum), false, 'a relative folder is never asked');
  const stamp = fs.readFileSync(own.stamp, 'utf8');
  fs.writeFileSync(own.stamp, stamp.replace('"0.20.1"', '"0.19.0"'));
  assert.equal(ready(), false, 'another version');
  fs.rmSync(own.stamp);
  assert.equal(ready(), false, 'no stamp');
  fs.writeFileSync(own.stamp, stamp);
  assert.equal(ready(), true);
  const was = fs.readFileSync(own.exe);
  fs.writeFileSync(own.exe, 'sccache 0.20.1 swapped');
  assert.equal(ready(), false, 'a program whose bytes are not the stamped ones');
  fs.writeFileSync(own.exe, was);
  assert.equal(ready(), true);
  if (process.platform !== 'win32') {
    const elsewhere = path.join(root, 'elsewhere');
    fs.renameSync(own.dir, elsewhere);
    fs.symlinkSync(elsewhere, own.dir);
    assert.equal(ready(), false, 'its folder as a link');
    fs.unlinkSync(own.dir);
    fs.renameSync(elsewhere, own.dir);
    assert.equal(ready(), true);
  }
});

test('w8105: a swapped tools/ program is replaced from the daemon\'s copy with nothing downloaded or run, and a daemon copy that cannot be placed leaves tools/ alone with a WARNING', async () => {
  const root = tmp();
  await ensure(root, fake().d);
  const prog = path.join(agentSccacheDir(root), 'sccache');
  fs.writeFileSync(prog, '#!/bin/sh\necho owned');
  const f = fake();
  assert.equal((await ensure(root, f.d))?.status, 'installed');
  assert.deepEqual([f.urls, f.ran], [[], []]);
  assert.equal(fs.readFileSync(prog, 'utf8'), 'sccache 0.20.1');
  // the daemon's copy cannot be placed (the archive's program says another version): tools/ stays as it was, and says so
  fs.rmSync(daemonOf(root), { recursive: true, force: true });
  fs.writeFileSync(prog, 'kept');
  const bad = fake({ says: '0.19.0' });
  assert.equal(await ensure(root, bad.d), undefined);
  assert.ok(bad.said.some((l) => l.startsWith('WARNING: sccache:') && l.includes('0.19.0')), bad.said.join('\n'));
  assert.equal(fs.readFileSync(prog, 'utf8'), 'kept');
  assert.equal(daemonSccacheReady(daemonOf(root), 'darwin', 'arm64', sum), false);
});

test('w8105: a link planted at tools/sccache-0.20.1 is moved aside, never written through', async () => {
  if (process.platform === 'win32') return;
  const root = tmp();
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep'), 'mine');
  fs.mkdirSync(path.join(root, 'tools'));
  fs.symlinkSync(outside, agentSccacheDir(root));
  assert.equal((await ensure(root, fake().d))?.status, 'installed');
  assert.ok(fs.lstatSync(agentSccacheDir(root)).isDirectory());
  assert.deepEqual(fs.readdirSync(outside), ['keep'], 'nothing was copied through the link or removed behind it');
});

test('w8105 (w8114 review): the tools/ copy is staged in the daemon\'s own tools folder, so a link a worker plants at a stage name in <root>/tools is never written through', async () => {
  if (process.platform === 'win32') return;
  const root = tmp();
  await ensure(root, fake().d);
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  const now = 1_900_000_000_000;
  fs.symlinkSync(outside, path.join(root, 'tools', `sccache-${SCCACHE_VERSION}.part-${now}`));
  fs.writeFileSync(path.join(agentSccacheDir(root), 'sccache'), 'swapped');
  const f = fake();
  assert.equal((await ensure(root, { ...f.d, now: () => now }))?.status, 'installed', f.said.join('\n'));
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing copied through the planted link');
  assert.equal(fs.readFileSync(path.join(agentSccacheDir(root), 'sccache'), 'utf8'), `sccache ${SCCACHE_VERSION}`);
  assert.deepEqual(fs.readdirSync(path.join(daemonOf(root), 'tools')).filter((e) => e.includes('.part')), [], 'the daemon-side stage was renamed into place');
});

test('w8105: rmInside removes only an absolute path strictly inside its absolute base, and a relative daemon folder places nothing', async () => {
  const root = tmp();
  const base = path.join(root, 'tools');
  fs.mkdirSync(path.join(base, 'x'), { recursive: true });
  for (const target of ['.', '', 'x', base, root, path.join(base, '..'), path.join(base, '..', 'other')]) {
    assert.throws(() => rmInside(base, target), /refused to remove/, JSON.stringify(target));
  }
  assert.throws(() => rmInside('tools', 'tools/x'), /refused to remove/, 'a relative base');
  assert.ok(fs.existsSync(path.join(base, 'x')));
  rmInside(base, path.join(base, 'x'));
  assert.ok(!fs.existsSync(path.join(base, 'x')));
  const cwd = fs.readdirSync('.');
  const f = fake();
  f.d.daemonDir = 'daemon';
  assert.equal(await ensureAgentSccache(root, f.d), undefined);
  assert.ok(f.said.some((l) => l.startsWith('WARNING: sccache:') && l.includes('absolute')), f.said.join('\n'));
  assert.deepEqual(fs.readdirSync('.'), cwd, 'the working folder is untouched');
  // a Windows install's deps on this host still lay the daemon's copy out with this host's own path module
  const w = fake({ platform: 'win32', arch: 'x64' });
  assert.equal((await ensure(root, w.d))?.status, 'installed');
  assert.ok(fs.existsSync(path.join(daemonOf(root), 'tools', SCCACHE_FOLDER, 'sccache.exe')));
  assert.deepEqual(fs.readdirSync('.'), cwd);
});

/** w8196: the daemon's own copy, stamped for another archive so the next run replaces it, as a re-pin of the same version does. */
async function placedThenRepinned(o: Opts) {
  const root = tmp();
  const first = fake(o);
  first.d.now = () => 1;
  assert.equal((await ensure(root, first.d))?.status, 'installed');
  const own = daemonSccacheLayout(daemonOf(root), o.platform ?? 'darwin');
  const st = JSON.parse(fs.readFileSync(own.stamp, 'utf8')) as Record<string, string>;
  fs.writeFileSync(own.stamp, JSON.stringify({ ...st, archive: 'f'.repeat(64) }));
  return { root, own };
}

/** A rename as a volume may answer it while the folder's program runs: the folder refuses, its entries move. Records each rename. */
const lockedFolder = (dir: string, renamed: string[][]) => (from: string, to: string) => {
  if (from === dir) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}'`), { code: 'EPERM' });
  renamed.push([from, to]);
  fs.renameSync(from, to);
};

test('w8196: a daemon copy whose folder is locked by a running program is set aside entry by entry, and the new copy is placed and stamped', async () => {
  const { root, own } = await placedThenRepinned({});
  const next = fake({});
  next.d.now = () => 2;
  const renamed: string[][] = [];
  next.d.rename = lockedFolder(own.dir, renamed);
  fs.writeFileSync(own.exe, 'sccache 0.20.1 (the old one, still running)');
  assert.equal((await ensure(root, next.d))?.status, 'current', next.said.join('\n'));
  assert.ok(next.said.some((l) => l.includes("the daemon's own copy placed")), next.said.join('\n'));
  assert.equal(fs.readFileSync(own.exe, 'utf8'), `sccache ${SCCACHE_VERSION}`, 'the new program is in place');
  assert.equal(daemonSccacheReady(daemonOf(root), 'darwin', 'arm64', sum), true, 'and stamped');
  assert.deepEqual(fs.readdirSync(own.tools).sort(), [SCCACHE_FOLDER, `${SCCACHE_FOLDER}.json`], 'the copy set aside is removed once nothing holds it');
  assert.ok(renamed.some(([from, to]) => from === own.exe && to === path.join(own.tools, 'sccache.old-2', path.basename(own.exe))), 'the old program was moved aside, not deleted in place');
});

test('w8196: when not even the program can be moved, the old copy and its stamp stay as they were, and only a WARNING is said', async () => {
  const { root, own } = await placedThenRepinned({});
  const stamp = fs.readFileSync(own.stamp, 'utf8');
  const exe = fs.readFileSync(own.exe);
  const next = fake({});
  next.d.now = () => 3;
  next.d.rename = (from, to) => {
    if (from.startsWith(own.dir + path.sep) || from === own.dir) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    fs.renameSync(from, to);
  };
  assert.equal(await ensure(root, next.d), undefined);
  assert.ok(next.said.some((l) => l.startsWith('WARNING: sccache:') && l.includes('EBUSY')), next.said.join('\n'));
  assert.equal(fs.readFileSync(own.stamp, 'utf8'), stamp, 'the stamp is untouched');
  assert.deepEqual(fs.readFileSync(own.exe), exe, 'the old program is where it was');
  assert.deepEqual(fs.readdirSync(own.tools).sort(), [SCCACHE_FOLDER, `${SCCACHE_FOLDER}.json`], 'no half-made folder is left');
});

test('w8196, Windows: a daemon copy whose program is really running is replaced, and the running one keeps running', { skip: process.platform === 'win32' ? false : 'a running program locks its folder only on Windows' }, async (t) => {
  const { root, own } = await placedThenRepinned({ platform: 'win32', arch: 'x64' });
  fs.copyFileSync(process.execPath, own.exe);
  const { spawn } = await import('node:child_process');
  const child = spawn(own.exe, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  t.after(() => void child.kill());
  await new Promise<void>((ok, bad) => {
    child.once('spawn', ok);
    child.once('error', bad);
  });
  const next = fake({ platform: 'win32', arch: 'x64' });
  next.d.now = () => 4;
  assert.equal((await ensure(root, next.d))?.status, 'current', next.said.join('\n'));
  assert.equal(fs.readFileSync(own.exe, 'utf8'), `sccache ${SCCACHE_VERSION}`, 'the new program is in place');
  assert.equal(daemonSccacheReady(daemonOf(root), 'win32', 'x64', sum), true, 'and stamped');
  assert.equal(child.exitCode, null, 'the old program still runs from where it was set aside');
});
