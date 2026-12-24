import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LEFTOVER_MS, agentAgyDir, agentAgyStamp, ensureAgentAgy, pinnedAgyReady, agentGitleaksDir, agentGitleaksStamp, agentShellcheckDir, agentShellcheckStamp, ensureAgentGitleaks, ensureAgentShellcheck, pinnedGitleaksReady, pinnedShellcheckReady, agentGhDir, agentGhStamp, agentUvDir, agentUvStamp, ensureAgentGh, ensureAgentUv, pinnedGhReady, pinnedUvReady, type AgentUvGhDeps } from './agentUvGh.ts';
import { PINNED_AGY, PINNED_GH, PINNED_GITLEAKS, PINNED_SHELLCHECK, PINNED_UV, type PinnedTool } from './uvGhPin.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w7004 step 2: the uv and gh a Windows root keeps at <root>\tools\uv and \gh. These hold their placement with a fake
 * download and a fake tar.exe: a wrong digest is refused, the unpacked program is run once before the swap, a stamped copy
 * is left alone and run by nobody, a failure leaves what was there, and non-Windows skips. Step 3a: a copy is Medium (no
 * label step), and a stamped copy whose labels let a Low worker write it or keep a Low agent from running it is replaced.
 */

const tmp = () => tmpDir('agent-uvgh-');
const bytes = Buffer.from('a release zip');
const sum = crypto.createHash('sha256').update(bytes).digest('hex');
type Tool = 'uv' | 'gh' | 'agy' | 'shellcheck' | 'gitleaks';
const say = (tool: Tool, version: string) => (tool === 'agy' ? version : tool === 'shellcheck' ? `ShellCheck - shell script analysis tool\nversion: ${version}\nlicense: GNU General Public License, version 3\nwebsite: https://www.shellcheck.net` : tool === 'gitleaks' ? `gitleaks version ${version}` : tool === 'uv' ? `uv ${version} (abc123 2026-11-25)` : `gh version ${version} (2026-11-25)\nhttps://github.com/cli/cli/releases/tag/v${version}`);

/**
 * `icacls <dir> /T /C` as Windows prints it (as agentNode.test.ts icaclsTree, the layout of BEAST's live tools\node): each
 * entry's path, its first access entry on the same line and the rest indented under it, a blank line between entries. Every
 * entry inherits, save the folder's own Medium label; `own` adds a line to the entries it names ('' is the folder).
 */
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
  /** The labels the next read of the installed copy finds besides what it inherits, by path in the folder ('' is the folder); a fresh copy inherits alone. */
  own?: Record<string, string>;
  /** What icacls prints instead of the tree (output it cannot make sense of). */
  icaclsOut?: string;
  icaclsFails?: boolean;
  says?: string;
  unpackFails?: boolean;
  download?: AgentUvGhDeps['download'];
  platform?: NodeJS.Platform;
  arch?: string;
}

/** A `tar -xf` that unpacks what the real archives hold (Windows: uv.exe, uvx.exe, uvw.exe; gh.exe in bin), each program's content being what it says to --version. */
function fake(tool: Tool, pin: PinnedTool, o: Opts = {}) {
  const said: string[] = [];
  const ran: string[] = [];
  const urls: string[] = [];
  const cmds: string[] = [];
  const d: AgentUvGhDeps = {
    platform: o.platform ?? 'win32',
    arch: o.arch ?? 'x64',
    sha256: sum,
    tar: 'tar.fake',
    retryMs: 0,
    say: (l) => void said.push(l),
    download:
      o.download ??
      (async (url) => {
        urls.push(url);
        return bytes;
      }),
    exec: async (cmd, args) => {
      cmds.push(cmd);
      ran.push(`${path.basename(cmd)} ${args.join(' ')}`);
      if (cmd === 'tar.fake') {
        if (o.unpackFails) return { code: 1, stdout: '', stderr: 'bad archive' };
        const into = args[args.indexOf('-C') + 1]!;
        const says = say(tool, o.says ?? pin.version);
        if (tool === 'agy') fs.writeFileSync(path.join(into, 'antigravity.exe'), says);
        else if (tool === 'shellcheck' || tool === 'gitleaks') {
          fs.writeFileSync(path.join(into, `${tool}.exe`), says);
          fs.writeFileSync(path.join(into, 'README.txt'), 'readme');
        }
        else if (tool === 'uv') for (const f of ['uv.exe', 'uvx.exe', 'uvw.exe']) fs.writeFileSync(path.join(into, f), f === 'uv.exe' ? says : f);
        else {
          fs.mkdirSync(path.join(into, 'bin'));
          fs.writeFileSync(path.join(into, 'bin', 'gh.exe'), says);
          fs.writeFileSync(path.join(into, 'LICENSE'), 'MIT');
        }
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'icacls' && args.includes('/T')) {
        if (o.icaclsFails) return { code: 5, stdout: '', stderr: 'Access is denied.' };
        const own = o.own;
        o.own = undefined;
        return { code: 0, stdout: o.icaclsOut ?? icaclsTree(args[0]!, own), stderr: '' };
      }
      if (cmd.endsWith('.exe') && args[0] === '--version') return { code: 0, stdout: `${fs.readFileSync(cmd, 'utf8')}\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { d, said, ran, urls, cmds };
}

const uv = (o?: Opts) => fake('uv', PINNED_UV, o);
const gh = (o?: Opts) => fake('gh', PINNED_GH, o);

test('places the pinned uv at <root>\\tools\\uv from its release zip, runs the unpacked one before the swap, and keeps a stamped one', async () => {
  const root = tmp();
  const { d, ran, urls, said } = uv();
  d.now = () => 42;
  const r = await ensureAgentUv(root, d);
  assert.deepEqual(r, { dir: agentUvDir(root), status: 'installed' });
  assert.deepEqual(urls, [`${PINNED_UV.base}/${PINNED_UV.assets['win32-x64'].file}`]);
  for (const f of ['uv.exe', 'uvx.exe']) assert.ok(fs.existsSync(path.join(agentUvDir(root), f)), f);
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['uv', 'uv.json'], 'no stage or archive left behind');
  assert.ok(ran.includes(`uv.exe --version`));
  assert.ok(!ran.some((r) => r.startsWith('icacls')), 'a new copy inherits Medium from tools: nothing is labelled, and none is read where there was no copy');
  assert.ok(said.some((l) => l.includes('Agent uv') && l.includes('placed')), said.join('\n'));
  const again = uv();
  assert.deepEqual(await ensureAgentUv(root, again.d), { dir: agentUvDir(root), status: 'current' });
  assert.deepEqual(again.ran, [`icacls ${agentUvDir(root)} /T /C`], 'a stamped uv is current with nothing downloaded or run; only its labels are read');
  assert.deepEqual(again.urls, []);
  assert.ok(fs.existsSync(agentUvStamp(root)));
});

test('places the pinned gh at <root>\\tools\\gh (bin\\gh.exe, as its zip lays it out) and says its own version line', async () => {
  const root = tmp();
  const r = await ensureAgentGh(root, gh().d);
  assert.deepEqual(r, { dir: agentGhDir(root), status: 'installed' });
  assert.ok(fs.existsSync(path.join(agentGhDir(root), 'bin', 'gh.exe')));
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['gh', 'gh.json']);
  const again = gh();
  assert.equal((await ensureAgentGh(root, again.d))?.status, 'current');
  assert.deepEqual(again.ran, [`icacls ${agentGhDir(root)} /T /C`]);
});

test('uv and gh sit side by side in tools and neither disturbs the other', async () => {
  const root = tmp();
  assert.ok(await ensureAgentUv(root, uv().d));
  assert.ok(await ensureAgentGh(root, gh().d));
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['gh', 'gh.json', 'uv', 'uv.json']);
  assert.equal((await ensureAgentUv(root, uv().d))?.status, 'current');
});

test('a program changed since the stamp is replaced from a fresh download, and the installed one is never run', async () => {
  const root = tmp();
  await ensureAgentUv(root, uv().d);
  const live = agentUvDir(root);
  fs.writeFileSync(path.join(live, 'uvx.exe'), 'planted by a Low worker');
  const { d, cmds, said } = uv();
  assert.equal((await ensureAgentUv(root, d))?.status, 'installed');
  assert.ok(!cmds.some((c) => c.startsWith(live + path.sep)), cmds.join('\n'));
  assert.ok(said.some((l) => l.includes('not the ones stamped') && l.includes('(uvx.exe)')), said.join('\n'));
  assert.equal(fs.readFileSync(path.join(live, 'uvx.exe'), 'utf8'), 'uvx.exe');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['uv', 'uv.json'], 'the old copy is gone');
  // A stamp of another build (a re-pin) is a copy to replace too.
  fs.writeFileSync(agentUvStamp(root), JSON.stringify({ version: '0.1.0', archive: sum, files: {} }));
  assert.equal((await ensureAgentUv(root, uv().d))?.status, 'installed');
});

test('w7064 review: a file beside the programs, or a stamp from before step 3a, is replaced though the labels are already Medium', async () => {
  // The order of a real update: the new daemon's Medium pass relabels a Low copy Medium before worker.ts tools runs, so
  // its labels show nothing; the whole-tree stamp does.
  const root = tmp();
  await ensureAgentUv(root, uv().d);
  const live = agentUvDir(root);
  fs.writeFileSync(path.join(live, 'version.dll'), 'a Low worker was here');
  const a = uv();
  assert.equal((await ensureAgentUv(root, a.d))?.status, 'installed');
  assert.ok(a.said.some((l) => l.includes('not the ones stamped') && l.includes('version.dll')), a.said.join('\n'));
  assert.ok(!fs.existsSync(path.join(live, 'version.dll')), 'the stray file is gone with its copy');
  // A file of the stamp that is missing counts the same.
  fs.rmSync(path.join(live, 'uvw.exe'), { force: true });
  fs.mkdirSync(path.join(live, 'sub'));
  fs.writeFileSync(path.join(live, 'sub', 'x.pyd'), 'x');
  const b = uv();
  assert.equal((await ensureAgentUv(root, b.d))?.status, 'installed');
  assert.ok(b.said.some((l) => l.includes('sub/x.pyd')), b.said.join('\n'));
  // Every stamp #1675 wrote names only the programs and no tree: replaced, whatever the labels say.
  const st = JSON.parse(fs.readFileSync(agentUvStamp(root), 'utf8'));
  assert.equal(st.tree, true);
  assert.deepEqual(Object.keys(st.files).sort(), fs.readdirSync(live).sort(), 'the stamp names every file');
  delete st.tree;
  st.files = { 'uv.exe': st.files['uv.exe'], 'uvx.exe': st.files['uvx.exe'] };
  fs.writeFileSync(agentUvStamp(root), JSON.stringify(st));
  const c = uv();
  assert.equal((await ensureAgentUv(root, c.d))?.status, 'installed');
  assert.ok(c.said.some((l) => l.includes('a stamp from before w7004 step 3a')), c.said.join('\n'));
  assert.equal((await ensureAgentUv(root, uv().d))?.status, 'current');
});

test('w7064 review: a file of the copy with another hard link is replaced', async () => {
  const root = tmp();
  await ensureAgentUv(root, uv().d);
  fs.linkSync(path.join(agentUvDir(root), 'uvx.exe'), path.join(root, 'elsewhere.exe'));
  const { d, said } = uv();
  assert.equal((await ensureAgentUv(root, d))?.status, 'installed');
  assert.ok(said.some((l) => l.includes('another hard link (uvx.exe)')), said.join('\n'));
});

/** The labels every copy placed before step 3a carries: an explicit Low label on its folder. */
const LOW_ROOT = { '': 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)' };

test('w7004 step 3a: a stamped copy a Low label lets a Low worker write is replaced from a fresh download, and the new one is current', async () => {
  const root = tmp();
  await ensureAgentUv(root, uv().d);
  const live = agentUvDir(root);
  const { d, said, urls, ran } = uv({ own: LOW_ROOT });
  assert.equal((await ensureAgentUv(root, d))?.status, 'installed');
  assert.ok(said.some((l) => l.includes('has labels that let a Low worker write it') && l.includes('Low Mandatory Level') && l.includes('replaced from a fresh download')), said.join('\n'));
  assert.equal(urls.length, 1);
  assert.ok(ran.some((r) => r.startsWith('tar.fake')));
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['uv', 'uv.json']);
  // The copy that replaced it inherits Medium alone: the next run finds it current.
  const next = uv();
  assert.equal((await ensureAgentUv(root, next.d))?.status, 'current');
  assert.deepEqual(next.urls, []);
});

test('w7004 step 3a: a stamped copy with only Medium-inherited labels is current, whichever tool', async () => {
  for (const [tool, ensure, dir, make] of [
    ['uv', ensureAgentUv, agentUvDir, uv],
    ['gh', ensureAgentGh, agentGhDir, gh],
  ] as const) {
    const root = tmp();
    await ensure(root, make().d);
    const { d, said, ran, urls } = make();
    assert.deepEqual(await ensure(root, d), { dir: dir(root), status: 'current' }, tool);
    assert.deepEqual(ran, [`icacls ${dir(root)} /T /C`], `${tool}: only its labels are read`);
    assert.deepEqual(urls, []);
    assert.ok(said.some((l) => l.includes('(current)')) && !said.some((l) => l.includes('WARNING')), said.join('\n'));
  }
});

test('w7004 step 3a: a label on a file of the copy, or one that keeps a Low agent from reading or running it, replaces it too', async () => {
  for (const [what, own, why] of [
    ['a Low label on a program', { 'uvx.exe': 'Mandatory Label\\Low Mandatory Level:(NW)' }, /let a Low worker write it: .*uvx\.exe is labelled/],
    ['an access entry of its own on a program', { 'uv.exe': 'BUILTIN\\Users:(M)' }, /uv\.exe holds an access entry of its own/],
    ['No-Read-Up on the folder', { '': 'Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW,NR)' }, /Low agents cannot read or run.*keeps Low agents from reading or running it/],
    ['No-Execute-Up on a program', { 'uv.exe': 'Mandatory Label\\Medium Mandatory Level:(I)(NW,NX)' }, /Low agents cannot read or run/],
  ] as const) {
    const root = tmp();
    await ensureAgentUv(root, uv().d);
    const { d, said } = uv({ own });
    assert.equal((await ensureAgentUv(root, d))?.status, 'installed', what);
    assert.ok(said.some((l) => why.test(l) && l.includes('replaced from a fresh download')), `${what}: ${said.join('\n')}`);
  }
});

test('w7004 step 3a: icacls that fails, or prints what cannot be read, counts against the copy; it is replaced, and a failed replacement keeps the old one', async () => {
  for (const [what, o, why] of [
    ['fails', { icaclsFails: true }, /labels that could not be read \(icacls 5: Access is denied/],
    ['prints nothing', { icaclsOut: '' }, /icacls did not finish/],
    ['names failures', { icaclsOut: 'Successfully processed 2 files; Failed processing 1 files\r\n' }, /icacls could not read some/],
  ] as const) {
    const root = tmp();
    await ensureAgentUv(root, uv().d);
    const { d, said } = uv(o);
    assert.equal((await ensureAgentUv(root, d))?.status, 'installed', what);
    assert.ok(said.some((l) => why.test(l) && l.includes('replaced from a fresh download')), `${what}: ${said.join('\n')}`);
    // The replacement fails too (a stamped copy again, so its labels are read again): only a WARNING, never a throw, and the copy there stays.
    const before = fs.readFileSync(path.join(agentUvDir(root), 'uvx.exe'));
    const again = uv({ ...o, unpackFails: true });
    assert.equal(await ensureAgentUv(root, again.d), undefined, what);
    assert.ok(again.said.some((l) => l.startsWith('WARNING: Agent uv:') && l.includes('did not unpack')), again.said.join('\n'));
    assert.deepEqual(fs.readFileSync(path.join(agentUvDir(root), 'uvx.exe')), before, `${what}: the copy that was there stays`);
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['uv', 'uv.json'], `${what}: no stage or .old copy left`);
  }
});

test('w7004 step 3a: nothing is ever labelled: no /setintegritylevel call on a new copy, a replacement, a current copy or a failure', async () => {
  const root = tmp();
  const all: string[] = [];
  for (const [tool, make, o] of [
    ['uv', uv, {}],
    ['gh', gh, {}],
    ['uv', uv, {}],
    ['uv', uv, { own: LOW_ROOT }],
    ['gh', gh, { icaclsFails: true }],
    ['uv', uv, { own: LOW_ROOT, unpackFails: true }],
  ] as const) {
    const f = make(o);
    await (tool === 'uv' ? ensureAgentUv : ensureAgentGh)(root, f.d);
    all.push(...f.ran);
  }
  assert.ok(all.some((r) => r.startsWith('icacls') && r.endsWith('/T /C')), 'the labels were read');
  assert.deepEqual(all.filter((r) => /\/setintegritylevel|\/grant|\/inheritance|\/reset/i.test(r)), []);
});

test('a download with another digest is refused with a WARNING and nothing is placed', async () => {
  const root = tmp();
  const { d, said, ran } = uv();
  const r = await ensureAgentUv(root, { ...d, sha256: '0'.repeat(64) });
  assert.equal(r, undefined);
  assert.ok(said.some((l) => l.startsWith('WARNING: Agent uv:') && l.includes('not the pinned')), said.join('\n'));
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')), [], 'no folder, stamp or stage');
  assert.deepEqual(ran, [], 'nothing was unpacked or run');
});

test('the pinned digest is the default: a download that is not the release is refused', async () => {
  const root = tmp();
  const { d, said } = gh();
  const { sha256: _off, ...pinned } = d;
  assert.equal(await ensureAgentGh(root, pinned), undefined);
  assert.ok(said.some((l) => l.includes(`not the pinned ${PINNED_GH.assets['win32-x64'].sha256}`)), said.join('\n'));
});

test('a download that fails, a zip that does not unpack, or a program that says another version fails with a WARNING and leaves the old copy', async () => {
  const root = tmp();
  assert.ok(await ensureAgentUv(root, uv().d));
  fs.writeFileSync(path.join(agentUvDir(root), 'uvx.exe'), 'older');
  const before = fs.readFileSync(path.join(agentUvDir(root), 'uvx.exe'));
  for (const [what, o] of [
    ['could not download', { download: async () => Promise.reject(new Error('could not download: ENOTFOUND')) }],
    ['did not unpack', { unpackFails: true }],
    ['says 0.0.1', { says: '0.0.1' }],
  ] as const) {
    const { d, said } = uv(o);
    assert.equal(await ensureAgentUv(root, d), undefined, what);
    assert.ok(said.some((l) => l.startsWith('WARNING: Agent uv:') && l.includes(what)), `${what}: ${said.join('\n')}`);
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['uv', 'uv.json'], `${what}: no stage left`);
    assert.deepEqual(fs.readFileSync(path.join(agentUvDir(root), 'uvx.exe')), before, `${what}: the copy that was there stays`);
  }
});

test('a copy in use that cannot be put aside stays, and nothing is said as a failure', async () => {
  const root = tmp();
  await ensureAgentUv(root, uv().d);
  fs.writeFileSync(path.join(agentUvDir(root), 'uv.exe'), 'changed');
  const { d, said } = uv();
  const orig = fs.renameSync;
  const live = agentUvDir(root);
  (fs as { renameSync: typeof fs.renameSync }).renameSync = (a, b) => {
    if (String(a) === live) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return orig(a, b);
  };
  try {
    assert.equal(await ensureAgentUv(root, d), undefined);
  } finally {
    (fs as { renameSync: typeof fs.renameSync }).renameSync = orig;
  }
  assert.ok(said.some((l) => l.includes('is in use (EBUSY)')), said.join('\n'));
  assert.ok(!said.some((l) => l.startsWith('WARNING')), said.join('\n'));
  assert.equal(fs.readFileSync(path.join(live, 'uv.exe'), 'utf8'), 'changed');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['uv', 'uv.json']);
});

test('w7041 review N2: a stamp that cannot be written keeps the new copy and leaves no .old-* copy behind', async () => {
  const root = tmp();
  await ensureAgentUv(root, uv().d);
  fs.writeFileSync(path.join(agentUvDir(root), 'uv.exe'), 'changed');
  const { d, said } = uv();
  const orig = fs.writeFileSync;
  (fs as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (String(p) === agentUvStamp(root)) throw Object.assign(new Error('denied'), { code: 'EPERM' });
    return (orig as (...a: unknown[]) => void)(p, ...rest);
  }) as typeof fs.writeFileSync;
  try {
    assert.equal(await ensureAgentUv(root, d), undefined);
  } finally {
    (fs as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = orig;
  }
  assert.ok(said.some((l) => l.startsWith('WARNING') && l.includes('denied')), said.join('\n'));
  assert.equal(fs.readFileSync(path.join(agentUvDir(root), 'uv.exe'), 'utf8').startsWith('uv '), true);
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['uv', 'uv.json']);
});

test('w7041 review N2, N3: each run stages in its own folder, and removes only its own stages and .old-* copies an hour old by the time in their name', async () => {
  const root = tmp();
  const tools = path.join(root, 'tools');
  fs.mkdirSync(tools, { recursive: true });
  const now = Date.now();
  const longAgo = now - LEFTOVER_MS - 60_000;
  const make = (n: string, mtime: number) => {
    fs.mkdirSync(path.join(tools, n));
    fs.utimesSync(path.join(tools, n), new Date(mtime), new Date(mtime));
  };
  const gone = [`uv-0.13.10.part-${longAgo}`, `uv.old-${longAgo}`, `uv.old-${now + LEFTOVER_MS + 60_000}`, 'gh-2.106.0.part'];
  // A fresh .old-<ts> keeps the mtime of the copy it was (a rename does, w7047 review): its name says it is fresh.
  const kept = [`uv.old-${now - 1000}`, `uv-0.13.10.part-${now - 1000}`, 'uv-0.13.10.part', `uvx.old-${longAgo}`, `uvw-0.13.10.part-${longAgo}`, 'uv.old-abc', `ghx.old-${longAgo}`, 'uvx-keep'];
  for (const n of [...gone, ...kept]) make(n, longAgo);
  // The fixed name of before has no time in it: its mtime is its age, and one a little in the future is kept.
  fs.utimesSync(path.join(tools, 'uv-0.13.10.part'), new Date(now + 1000), new Date(now + 1000));
  const u = uv();
  u.d.now = () => now;
  assert.equal((await ensureAgentUv(root, u.d))?.status, 'installed');
  assert.ok(u.ran.some((r) => r.startsWith('tar.fake') && r.includes(`uv-0.13.10.part-${now}`)), u.ran.join('\n'));
  const g = gh();
  g.d.now = () => now;
  assert.equal((await ensureAgentGh(root, g.d))?.status, 'installed');
  assert.deepEqual(fs.readdirSync(tools).sort(), [...kept, 'gh', 'gh.json', 'uv', 'uv.json'].sort());
});

test('w7047 review: a failure whose clean-up cannot remove the stage still only warns, never throws', async () => {
  const root = tmp();
  const { d, said } = uv({ unpackFails: true });
  const orig = fs.rmSync;
  (fs as { rmSync: typeof fs.rmSync }).rmSync = ((p: fs.PathLike, o?: fs.RmOptions) => {
    if (/\.part-\d+$/.test(String(p))) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return orig(p, o);
  }) as typeof fs.rmSync;
  try {
    assert.equal(await ensureAgentUv(root, d), undefined);
  } finally {
    (fs as { rmSync: typeof fs.rmSync }).rmSync = orig;
  }
  assert.ok(said.some((l) => l.startsWith('WARNING') && l.includes('did not unpack')), said.join('\n'));
});

test('skips off Windows, and on a CPU with no pinned build, touching nothing', async () => {
  const root = tmp();
  const mac = uv({ platform: 'darwin' });
  assert.equal(await ensureAgentUv(root, mac.d), undefined);
  assert.equal(await ensureAgentGh(root, gh({ platform: 'linux' }).d), undefined);
  const arm = gh({ arch: 'arm64' });
  assert.equal(await ensureAgentGh(root, arm.d), undefined);
  assert.ok(arm.said.some((l) => l.includes('no pinned gh') && l.includes('win32-arm64')), arm.said.join('\n'));
  assert.deepEqual([mac.ran, mac.urls, arm.ran, arm.urls], [[], [], [], []]);
  assert.ok(!fs.existsSync(path.join(root, 'tools')));
});

test('the pins: a digest and a release URL for each build, Windows zips whose tools sit where agentUvGh.ts looks', () => {
  for (const pin of [PINNED_UV, PINNED_GH, PINNED_AGY, PINNED_SHELLCHECK, PINNED_GITLEAKS]) {
    assert.deepEqual(Object.keys(pin.assets).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64']);
    for (const a of Object.values(pin.assets)) assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.ok(pin.base.includes(pin.version));
    assert.ok(pin.assets['win32-x64'].file.endsWith('.zip'));
    assert.equal(pin.assets['win32-x64'].inner, '', 'the Windows zips hold their files at the top');
  }
});

test('w7004 step 3b: pinnedUvReady is ok only for a whole-tree stamp of the pinned archive that every file of the copy still matches', () => {
  const root = tmp();
  const dir = agentUvDir(root);
  assert.deepEqual(pinnedUvReady(root, 'x64'), { ok: false, why: 'none there' });
  fs.mkdirSync(dir, { recursive: true });
  const files = { 'uv.exe': 'uv', 'uvx.exe': 'uvx' };
  const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
  for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), c);
  assert.equal(pinnedUvReady(root, 'x64').ok, false, 'the folder alone is not enough: no stamp');
  const stamp = (o: object) => fs.writeFileSync(agentUvStamp(root), JSON.stringify({ version: PINNED_UV.version, archive: PINNED_UV.assets['win32-x64'].sha256, tree: true, files: Object.fromEntries(Object.entries(files).map(([f, c]) => [f, hash(c)])), ...o }));
  stamp({});
  assert.deepEqual(pinnedUvReady(root, 'x64'), { ok: true, why: 'stamped' });
  stamp({ archive: sum });
  assert.match(pinnedUvReady(root, 'x64').why, /a stamp of another build/, 'a stamp of another archive');
  stamp({ version: '0.12.0' });
  assert.equal(pinnedUvReady(root, 'x64').ok, false, 'a stamp of another version');
  stamp({ tree: undefined });
  assert.match(pinnedUvReady(root, 'x64').why, /before w7004 step 3a/, 'a stamp of the programs only');
  stamp({});
  fs.writeFileSync(path.join(dir, 'uvx.exe'), 'changed');
  assert.match(pinnedUvReady(root, 'x64').why, /not the ones stamped.*uvx\.exe/, 'a changed program');
  fs.writeFileSync(path.join(dir, 'uvx.exe'), 'uvx');
  fs.writeFileSync(path.join(dir, 'uvx.dll'), 'planted');
  assert.match(pinnedUvReady(root, 'x64').why, /uvx\.dll/, 'a file added beside the programs');
  fs.rmSync(path.join(dir, 'uvx.dll'));
  assert.equal(pinnedUvReady(root, 'x64').ok, true);
  fs.writeFileSync(agentUvStamp(root), '{ not json');
  assert.equal(pinnedUvReady(root, 'x64').ok, false, 'a stamp that cannot be read');
  assert.match(pinnedUvReady(root, 'ia32').why, /no pinned uv .* build for win32-ia32/, 'a CPU with no pinned build');
});

test('w7004 step 3b: a copy ensureAgentUv placed against the pinned digest is the one pinnedUvReady accepts', async () => {
  // A fake zip cannot meet the pinned digest, so the copy is placed with the test digest and stamped again as the pinned archive.
  const root = tmp();
  const { d } = uv();
  assert.equal((await ensureAgentUv(root, d))?.status, 'installed');
  assert.equal(pinnedUvReady(root, 'x64').ok, false, 'a stamp of the test digest is not the pinned archive');
  const st = JSON.parse(fs.readFileSync(agentUvStamp(root), 'utf8')) as { archive: string };
  st.archive = PINNED_UV.assets['win32-x64'].sha256;
  fs.writeFileSync(agentUvStamp(root), JSON.stringify(st));
  assert.deepEqual(pinnedUvReady(root, 'x64'), { ok: true, why: 'stamped' });
});

test('w7004 step 4: pinnedGhReady is ok only for a whole-tree stamp of the pinned gh archive that every file still matches', () => {
  const root = tmp();
  const dir = agentGhDir(root);
  assert.deepEqual(pinnedGhReady(root, 'x64'), { ok: false, why: 'none there' });
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', 'gh.exe'), 'gh');
  assert.equal(pinnedGhReady(root, 'x64').ok, false, 'the program alone is not enough: no stamp');
  const hash = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
  const stamp = (o: object) => fs.writeFileSync(agentGhStamp(root), JSON.stringify({ version: PINNED_GH.version, archive: PINNED_GH.assets['win32-x64'].sha256, tree: true, files: { 'bin/gh.exe': hash('gh') }, ...o }));
  stamp({});
  assert.deepEqual(pinnedGhReady(root, 'x64'), { ok: true, why: 'stamped' });
  stamp({ archive: PINNED_UV.assets['win32-x64'].sha256 });
  assert.match(pinnedGhReady(root, 'x64').why, /a stamp of another build/, "uv's archive is not gh's");
  stamp({ tree: undefined });
  assert.match(pinnedGhReady(root, 'x64').why, /before w7004 step 3a/);
  stamp({});
  fs.writeFileSync(path.join(dir, 'bin', 'gh.exe'), 'planted');
  assert.match(pinnedGhReady(root, 'x64').why, /not the ones stamped.*bin\/gh\.exe/, 'a changed program');
  assert.match(pinnedGhReady(root, 'riscv').why, /no pinned gh .* build for win32-riscv/);
});

const agy = (o?: Opts) => fake('agy', PINNED_AGY, o);

test('w8014: places the pinned Antigravity CLI at <root>\\tools\\agy as bin\\agy.exe (the zip\'s antigravity.exe renamed), runs it before the swap, and pinnedAgyReady accepts it', async () => {
  const root = tmp();
  const { d, ran, urls, said } = agy();
  assert.deepEqual(await ensureAgentAgy(root, d), { dir: agentAgyDir(root), status: 'installed' });
  assert.deepEqual(urls, [`${PINNED_AGY.base}/${PINNED_AGY.assets['win32-x64'].file}`]);
  assert.ok(fs.existsSync(path.join(agentAgyDir(root), 'bin', 'agy.exe')));
  assert.ok(!fs.existsSync(path.join(agentAgyDir(root), 'antigravity.exe')), 'renamed, not copied');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['agy', 'agy.json'], 'no stage or archive left behind');
  assert.ok(ran.includes('agy.exe --version'));
  assert.ok(said.some((l) => l.includes('Agent agy') && l.includes('placed') && l.includes('w8014')), said.join('\n'));
  assert.ok(fs.existsSync(agentAgyStamp(root)));
  assert.deepEqual(pinnedAgyReady(root, 'x64').ok, false, 'a test digest is not the pinned one');
  const again = agy();
  assert.equal((await ensureAgentAgy(root, again.d))?.status, 'current');
  assert.deepEqual(again.urls, []);
  const wrong = agy({ says: '1.5.22' });
  const other = tmp();
  assert.equal(await ensureAgentAgy(other, wrong.d), undefined);
  assert.ok(wrong.said.some((l) => l.startsWith('WARNING: Agent agy') && l.includes('says 1.5.22')), wrong.said.join('\n'));
  assert.ok(!fs.existsSync(agentAgyDir(other)));
  const mac = agy({ platform: 'darwin' });
  assert.equal(await ensureAgentAgy(other, mac.d), undefined, 'Windows only: tools.sh places it on a Mac');
});

/** w8273: an fs.rmSync that refuses (EPERM, as Windows does for an agy.exe still running) every path `held` says is in use. */
function holding(held: (p: string) => boolean): () => void {
  const orig = fs.rmSync;
  (fs as { rmSync: typeof fs.rmSync }).rmSync = ((p: fs.PathLike, o?: fs.RmOptions) => {
    if (held(String(p))) throw Object.assign(new Error(`EPERM, Permission denied: '${String(p)}'`), { code: 'EPERM' });
    return orig(p, o);
  }) as typeof fs.rmSync;
  return () => void ((fs as { rmSync: typeof fs.rmSync }).rmSync = orig);
}

test('w8273: a put-aside copy a running agy.exe holds does not fail the install: the new copy is placed and stamped, the old one stays and a later run removes it once nothing holds it', async () => {
  const root = tmp();
  const tools = path.join(root, 'tools');
  const now = Date.now();
  const first = agy();
  first.d.now = () => now - 10_000;
  await ensureAgentAgy(root, first.d);
  // LothDesktop, 2026-12-04: the fence had labelled tools\agy Low, so the update replaced it, and the copy put aside was held.
  const { d, said } = agy({ own: LOW_ROOT });
  d.now = () => now;
  let stillHeld = true;
  const restore = holding((p) => stillHeld && /agy\.old-\d+$/.test(p));
  try {
    assert.deepEqual(await ensureAgentAgy(root, d), { dir: agentAgyDir(root), status: 'installed' });
    assert.ok(!said.some((l) => l.startsWith('WARNING')), said.join('\n'));
    assert.ok(said.some((l) => l.includes(`agy.old-${now}`) && l.includes('still held (EPERM)')), said.join('\n'));
    assert.deepEqual(fs.readdirSync(tools).sort(), ['agy', 'agy.json', `agy.old-${now}`]);
    const next = agy();
    next.d.now = () => now + 60_000;
    assert.equal((await ensureAgentAgy(root, next.d))?.status, 'current', 'the new copy is the stamped one');
    assert.deepEqual(next.urls, []);
    assert.ok(fs.existsSync(path.join(tools, `agy.old-${now}`)), 'a fresh put-aside copy is never removed by a tidy');
    // An hour on, still held: it stays, and the run says so without a WARNING.
    const later = agy();
    later.d.now = () => now + LEFTOVER_MS + 60_000;
    assert.equal((await ensureAgentAgy(root, later.d))?.status, 'current');
    assert.ok(later.said.some((l) => l.includes(`agy.old-${now}`) && l.includes('still held')), later.said.join('\n'));
    assert.ok(!later.said.some((l) => l.startsWith('WARNING')), later.said.join('\n'));
    assert.ok(fs.existsSync(path.join(tools, `agy.old-${now}`)));
  } finally {
    restore();
  }
  // The holder has exited: the next run removes it.
  stillHeld = false;
  const healed = agy();
  healed.d.now = () => now + LEFTOVER_MS + 120_000;
  assert.equal((await ensureAgentAgy(root, healed.d))?.status, 'current');
  assert.deepEqual(fs.readdirSync(tools).sort(), ['agy', 'agy.json']);
  assert.ok(!healed.said.some((l) => l.includes('still held')), healed.said.join('\n'));
});

test('w8273: leftover agy.old-* copies of earlier runs are removed once an hour old, and one still held stays without a WARNING', async () => {
  const root = tmp();
  const tools = path.join(root, 'tools');
  const now = Date.now();
  const first = agy();
  first.d.now = () => now - 3 * LEFTOVER_MS;
  await ensureAgentAgy(root, first.d);
  const stale = [`agy.old-${now - 2 * LEFTOVER_MS}`, `agy.old-${now - LEFTOVER_MS - 1}`, `agy-1.5.23.part-${now - 2 * LEFTOVER_MS}`];
  const held = `agy.old-${now - 3 * LEFTOVER_MS}`;
  const fresh = `agy.old-${now - 1000}`;
  for (const n of [...stale, held, fresh]) {
    fs.mkdirSync(path.join(tools, n, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(tools, n, 'bin', 'agy.exe'), 'old');
  }
  const { d, said, urls } = agy();
  d.now = () => now;
  const restore = holding((p) => p.endsWith(held));
  try {
    assert.equal((await ensureAgentAgy(root, d))?.status, 'current');
  } finally {
    restore();
  }
  assert.deepEqual(urls, [], 'the stamped copy is kept');
  assert.deepEqual(fs.readdirSync(tools).sort(), ['agy', 'agy.json', fresh, held].sort());
  assert.ok(said.some((l) => l.includes(held) && l.includes('still held')), said.join('\n'));
  assert.ok(!said.some((l) => l.startsWith('WARNING')), said.join('\n'));
});

const shellcheck = (o?: Opts) => fake('shellcheck', PINNED_SHELLCHECK, o);
const gitleaks = (o?: Opts) => fake('gitleaks', PINNED_GITLEAKS, o);

for (const t of [
  { name: 'shellcheck', pin: PINNED_SHELLCHECK, make: shellcheck, dir: agentShellcheckDir, stamp: agentShellcheckStamp, ensure: ensureAgentShellcheck, ready: pinnedShellcheckReady, label: 'Agent shellcheck', wrong: '0.10.0' },
  { name: 'gitleaks', pin: PINNED_GITLEAKS, make: gitleaks, dir: agentGitleaksDir, stamp: agentGitleaksStamp, ensure: ensureAgentGitleaks, ready: pinnedGitleaksReady, label: 'Agent gitleaks', wrong: '8.29.0' },
]) {
  test(`w8987: places the pinned ${t.name} at <root>\\tools\\${t.name} as bin\\${t.name}.exe (moved from the zip's top), runs it before the swap, and ${t.ready.name} says why a test digest is not the pinned one`, async () => {
    const root = tmp();
    const { d, ran, urls, said } = t.make();
    assert.deepEqual(await t.ensure(root, d), { dir: t.dir(root), status: 'installed' });
    assert.deepEqual(urls, [`${t.pin.base}/${t.pin.assets['win32-x64'].file}`]);
    assert.ok(fs.existsSync(path.join(t.dir(root), 'bin', `${t.name}.exe`)));
    assert.deepEqual(fs.readdirSync(path.join(t.dir(root), 'bin')), [`${t.name}.exe`], 'PATH gets the program and nothing else');
    assert.ok(!fs.existsSync(path.join(t.dir(root), `${t.name}.exe`)), 'moved, not copied');
    assert.ok(fs.existsSync(path.join(t.dir(root), 'README.txt')), 'the rest of the zip stays beside bin');
    assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), [t.name, `${t.name}.json`], 'no stage or archive left behind');
    assert.ok(ran.includes(`${t.name}.exe --version`));
    assert.ok(said.some((l) => l.includes(t.label) && l.includes('placed') && l.includes('w8987')), said.join('\n'));
    assert.ok(fs.existsSync(t.stamp(root)));
    assert.equal(t.ready(root, 'x64').ok, false, 'a test digest is not the pinned one');
    const again = t.make();
    assert.equal((await t.ensure(root, again.d))?.status, 'current');
    assert.deepEqual(again.urls, []);
    const wrong = t.make({ says: t.wrong });
    const other = tmp();
    assert.equal(await t.ensure(other, wrong.d), undefined);
    assert.ok(wrong.said.some((l) => l.startsWith(`WARNING: ${t.label}`) && l.includes(`says ${t.wrong}`)), wrong.said.join('\n'));
    assert.ok(!fs.existsSync(t.dir(other)));
    assert.equal(await t.ensure(other, t.make({ platform: 'darwin' }).d), undefined, 'Windows only: tools.sh places it on a Mac');
    const arm = t.make({ arch: 'arm64' });
    assert.equal(await t.ensure(other, arm.d), undefined);
    assert.ok(arm.said.some((l) => l.includes(`no pinned ${t.name}`) && l.includes('win32-arm64')), arm.said.join('\n'));
  });
}

/**
 * w9875: Windows refuses to rename a folder while a file in it is held open (EPERM), and a virus scanner holds a program
 * just run for a moment: BEAST's gitleaks and LothDesktop's gh failed at moving `<name>-<v>.part-<ts>\<name>` into place on
 * every rollout. `holdStage(n)` refuses that move (and the stage's removal) the first `n` times, as Windows does.
 */
async function withHeldStage<T>(n: number, body: (tries: () => number) => Promise<T>, holdRm = false): Promise<T> {
  const origRename = fs.renameSync;
  const origRm = fs.rmSync;
  let tries = 0;
  const staged = (p: string) => /\.part-\d+[\\/][a-z]+$/.test(p);
  (fs as { renameSync: typeof fs.renameSync }).renameSync = (a, b) => {
    if (staged(String(a)) && tries++ < n) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${String(a)}' -> '${String(b)}'`), { code: 'EPERM' });
    return origRename(a, b);
  };
  (fs as { rmSync: typeof fs.rmSync }).rmSync = (p, o) => {
    if (holdRm && /\.part-\d+$/.test(String(p))) throw Object.assign(new Error(`EPERM, Permission denied: '${String(p)}'`), { code: 'EPERM' });
    return origRm(p, o);
  };
  try {
    return await body(() => tries);
  } finally {
    (fs as { renameSync: typeof fs.renameSync }).renameSync = origRename;
    (fs as { rmSync: typeof fs.rmSync }).rmSync = origRm;
  }
}

test('w9875: a stage held for a moment is moved into place on a later try, replacing the old gitleaks, with no WARNING', async () => {
  const root = tmp();
  await ensureAgentGitleaks(root, gitleaks().d);
  fs.writeFileSync(path.join(agentGitleaksDir(root), 'bin', 'gitleaks.exe'), 'changed');
  const { d, said } = gitleaks();
  const r = await withHeldStage(3, async (tries) => {
    const r = await ensureAgentGitleaks(root, d);
    assert.equal(tries(), 4, 'three refusals, then the move');
    return r;
  });
  assert.equal(r?.status, 'installed', said.join('\n'));
  assert.ok(!said.some((l) => l.startsWith('WARNING')), said.join('\n'));
  assert.equal(fs.readFileSync(path.join(agentGitleaksDir(root), 'bin', 'gitleaks.exe'), 'utf8'), `gitleaks version ${PINNED_GITLEAKS.version}`);
  assert.equal((await ensureAgentGitleaks(root, gitleaks().d))?.status, 'current');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['gitleaks', 'gitleaks.json']);
});

test('w9875: a stage held through every try is copied into place and stamped; a stage that cannot be removed stays for a later run', async () => {
  const root = tmp();
  await ensureAgentGitleaks(root, gitleaks().d);
  fs.writeFileSync(path.join(agentGitleaksDir(root), 'bin', 'gitleaks.exe'), 'changed');
  const { d, said } = gitleaks();
  const r = await withHeldStage(Infinity, () => ensureAgentGitleaks(root, d), true);
  assert.equal(r?.status, 'installed', said.join('\n'));
  assert.ok(!said.some((l) => l.startsWith('WARNING')), said.join('\n'));
  assert.ok(said.some((l) => l.includes('was still held (EPERM)') && l.includes('copied to')), said.join('\n'));
  assert.equal(fs.readFileSync(path.join(agentGitleaksDir(root), 'bin', 'gitleaks.exe'), 'utf8'), `gitleaks version ${PINNED_GITLEAKS.version}`);
  const left = fs.readdirSync(path.join(root, 'tools')).sort();
  assert.ok(left.some((e) => /^gitleaks-.*\.part-\d+$/.test(e)), left.join(', '));
  assert.ok(!left.some((e) => e.startsWith('gitleaks.old-')), left.join(', '));
  // the copy is the stamped one, and the next run keeps it
  assert.equal((await ensureAgentGitleaks(root, gitleaks().d))?.status, 'current');
});

test('w9875: a held stage whose copy fails too keeps the old gitleaks with a WARNING, and leaves no half copy', async () => {
  const root = tmp();
  await ensureAgentGitleaks(root, gitleaks().d);
  fs.writeFileSync(path.join(agentGitleaksDir(root), 'bin', 'gitleaks.exe'), 'changed');
  const { d, said } = gitleaks();
  const origCp = fs.cpSync;
  (fs as { cpSync: typeof fs.cpSync }).cpSync = (a, b, o) => {
    origCp(path.join(String(a), 'README.txt'), path.join(String(b), 'README.txt'), o);
    throw Object.assign(new Error('EPERM: operation not permitted, copyfile'), { code: 'EPERM' });
  };
  try {
    assert.equal(await withHeldStage(Infinity, () => ensureAgentGitleaks(root, d)), undefined);
  } finally {
    (fs as { cpSync: typeof fs.cpSync }).cpSync = origCp;
  }
  assert.ok(said.some((l) => l.startsWith('WARNING') && l.includes('copying it into place instead failed too')), said.join('\n'));
  assert.equal(fs.readFileSync(path.join(agentGitleaksDir(root), 'bin', 'gitleaks.exe'), 'utf8'), 'changed', 'the old copy is back');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['gitleaks', 'gitleaks.json']);
});

test('w9875: a held put-aside move is tried again before the old copy is called in use', async () => {
  const root = tmp();
  await ensureAgentUv(root, uv().d);
  fs.writeFileSync(path.join(agentUvDir(root), 'uv.exe'), 'changed');
  const { d, said } = uv();
  const orig = fs.renameSync;
  const live = agentUvDir(root);
  let refused = 0;
  (fs as { renameSync: typeof fs.renameSync }).renameSync = (a, b) => {
    if (String(a) === live && refused++ < 2) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return orig(a, b);
  };
  try {
    assert.equal((await ensureAgentUv(root, d))?.status, 'installed', said.join('\n'));
  } finally {
    (fs as { renameSync: typeof fs.renameSync }).renameSync = orig;
  }
  assert.equal(refused, 3);
});

test('w11165: a gh that does not answer in time is asked again, and entries tools hands down unmarked do not replace it', async () => {
  const root = tmp();
  const first = gh();
  const run = first.d.exec;
  let asked = 0;
  first.d.exec = async (cmd, args, o) => (args[0] === '--version' && ++asked === 1 ? { code: -1, stdout: '', stderr: '\n(stopped after 30 s)' } : run(cmd, args, o));
  assert.equal((await ensureAgentGh(root, first.d))?.status, 'installed', first.said.join('\n'));
  assert.equal(asked, 2);
  const next = gh({ own: { '': 'BEAST\\rydin:(OI)(CI)(F)' } });
  const exec = next.d.exec;
  const tools = path.join(root, 'tools');
  next.d.exec = async (cmd, args, o) =>
    cmd === 'icacls' && args[0] === tools ? { code: 0, stdout: `${tools} BEAST\\rydin:(OI)(CI)(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`, stderr: '' } : exec(cmd, args, o);
  assert.equal((await ensureAgentGh(root, next.d))?.status, 'current', next.said.join('\n'));
  assert.deepEqual(next.urls, []);
});
