import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { LEFTOVER_MS, agentGhDir, agentGhStamp, agentUvDir, agentUvStamp, ensureAgentGh, ensureAgentUv, type AgentUvGhDeps } from './agentUvGh.ts';
import { PINNED_GH, PINNED_UV, type PinnedTool } from './uvGhPin.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w7004 step 2: the uv and gh a Windows root keeps at <root>\tools\uv and \gh. These hold their placement with a fake
 * download and a fake tar.exe: a wrong digest is refused, the unpacked program is run once before the swap, a stamped copy
 * is left alone and run by nobody, a failure leaves what was there, and non-Windows skips.
 */

const tmp = () => tmpDir('agent-uvgh-');
const bytes = Buffer.from('a release zip');
const sum = crypto.createHash('sha256').update(bytes).digest('hex');
const say = (tool: 'uv' | 'gh', version: string) => (tool === 'uv' ? `uv ${version} (abc123 2026-11-25)` : `gh version ${version} (2026-11-25)\nhttps://github.com/cli/cli/releases/tag/v${version}`);

interface Opts {
  says?: string;
  unpackFails?: boolean;
  download?: AgentUvGhDeps['download'];
  platform?: NodeJS.Platform;
  arch?: string;
}

/** A `tar -xf` that unpacks what the real archives hold (Windows: uv.exe, uvx.exe, uvw.exe; gh.exe in bin), each program's content being what it says to --version. */
function fake(tool: 'uv' | 'gh', pin: PinnedTool, o: Opts = {}) {
  const said: string[] = [];
  const ran: string[] = [];
  const urls: string[] = [];
  const cmds: string[] = [];
  const d: AgentUvGhDeps = {
    platform: o.platform ?? 'win32',
    arch: o.arch ?? 'x64',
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
      cmds.push(cmd);
      ran.push(`${path.basename(cmd)} ${args.join(' ')}`);
      if (cmd === 'tar.fake') {
        if (o.unpackFails) return { code: 1, stdout: '', stderr: 'bad archive' };
        const into = args[args.indexOf('-C') + 1]!;
        const says = say(tool, o.says ?? pin.version);
        if (tool === 'uv') for (const f of ['uv.exe', 'uvx.exe', 'uvw.exe']) fs.writeFileSync(path.join(into, f), f === 'uv.exe' ? says : f);
        else {
          fs.mkdirSync(path.join(into, 'bin'));
          fs.writeFileSync(path.join(into, 'bin', 'gh.exe'), says);
          fs.writeFileSync(path.join(into, 'LICENSE'), 'MIT');
        }
        return { code: 0, stdout: '', stderr: '' };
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
  const stage = path.join(root, 'tools', `uv-${PINNED_UV.version}.part-42`, 'uv');
  assert.ok(ran.includes(`uv.exe --version`));
  assert.ok(ran.indexOf('uv.exe --version') < ran.indexOf(`icacls ${stage} /setintegritylevel (OI)(CI)low`), 'run, then labelled Low, before the swap');
  assert.ok(said.some((l) => l.includes('Agent uv') && l.includes('placed')), said.join('\n'));
  const again = uv();
  assert.deepEqual(await ensureAgentUv(root, again.d), { dir: agentUvDir(root), status: 'current' });
  assert.deepEqual(again.ran, [], 'a stamped uv is current with nothing downloaded or run');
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
  assert.deepEqual(again.ran, []);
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
  assert.ok(said.some((l) => l.includes('not the one stamped')), said.join('\n'));
  assert.equal(fs.readFileSync(path.join(live, 'uvx.exe'), 'utf8'), 'uvx.exe');
  assert.deepEqual(fs.readdirSync(path.join(root, 'tools')).sort(), ['uv', 'uv.json'], 'the old copy is gone');
  // A stamp of another build (a re-pin) is a copy to replace too.
  fs.writeFileSync(agentUvStamp(root), JSON.stringify({ version: '0.1.0', archive: sum, files: {} }));
  assert.equal((await ensureAgentUv(root, uv().d))?.status, 'installed');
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
  for (const pin of [PINNED_UV, PINNED_GH]) {
    assert.deepEqual(Object.keys(pin.assets).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64']);
    for (const a of Object.values(pin.assets)) assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.ok(pin.base.includes(pin.version));
    assert.ok(pin.assets['win32-x64'].file.endsWith('.zip'));
    assert.equal(pin.assets['win32-x64'].inner, '', 'the Windows zips hold their files at the top');
  }
});
