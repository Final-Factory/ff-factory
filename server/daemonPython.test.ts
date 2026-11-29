import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { treeDigest } from './agentNode.ts';
import { DAEMON_PYTHON_FOLDER, daemonPythonKeep, ensureDaemonPython, pythonTreeHashes, type PythonPin } from './daemonPython.ts';
import { DAEMON_PYTHON } from './daemonPythonPin.ts';
import { FENCE_READ_ALLOW } from './daemonReads.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w6899: the installer and every machine update put the daemon's own pinned Python in `<daemon folder>\python-<version>`
 * (LothLaptop's daemon had only the Microsoft Store alias, so every `unity-slot run` there was refused). A test pin and a
 * fake tar stand in for the 3.13.17 package.
 */

const sha = (b: Buffer | string) => crypto.createHash('sha256').update(b).digest('hex');
const TREE: Record<string, string> = { 'python.exe': 'py', 'python313.dll': 'dll', 'Lib/os.py': 'os' };

function writeTree(dir: string, files = TREE) {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
}

function testPin(t: { after: (fn: () => void) => void }): PythonPin & { bytes: Buffer } {
  const ref = tmpDir('pyref-', t);
  writeTree(ref);
  const bytes = Buffer.from('a nupkg');
  return { version: '3.13.99', package: 'python.3.13.99.nupkg', url: 'https://example.invalid/python.3.13.99.nupkg', sha256: sha(bytes), exeSha256: sha('py'), treeSha256: treeDigest(pythonTreeHashes(ref)), bytes };
}

function fake(pin: PythonPin & { bytes: Buffer }, o: { says?: string; tarFails?: boolean; tree?: Record<string, string>; download?: Buffer } = {}) {
  const said: string[] = [];
  const runs: string[][] = [];
  let downloads = 0;
  const d = {
    platform: 'win32' as NodeJS.Platform,
    tar: 'tar',
    account: 'BEAST\\daemon',
    now: () => 1_000_000_000_000,
    say: (l: string) => void said.push(l),
    download: async () => {
      downloads++;
      return o.download ?? pin.bytes;
    },
    exec: async (cmd: string, args: string[]) => {
      runs.push([cmd, ...args]);
      if (cmd === 'tar') {
        if (o.tarFails) return { code: 1, stdout: '', stderr: 'bad zip' };
        writeTree(path.join(args[3]!, 'tools'), o.tree);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args.includes('-V')) return { code: 0, stdout: `Python ${o.says ?? pin.version}\n`, stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
  };
  return { d, said, runs, downloads: () => downloads };
}

test('w6899: the pinned python is put at <daemon>/python-<version>, labelled Medium, run once; the next update keeps it with no network', async (t) => {
  const pin = testPin(t);
  const daemon = tmpDir('pyd-', t);
  const f = fake(pin);
  const exe = await ensureDaemonPython(daemon, f.d, pin);
  assert.equal(exe, path.join(daemon, 'python-3.13.99', 'python.exe'));
  assert.equal(fs.readFileSync(exe!, 'utf8'), 'py');
  assert.match(f.said.at(-1)!, /^Daemon python: 3\.13\.99 put at .*python-3\.13\.99 \(none there yet\)\.$/);
  assert.ok(f.runs.some((r) => r[0] === 'icacls' && r.includes('/setintegritylevel') && r.includes('(OI)(CI)medium')), 'labelled plain Medium for the guard\'s Low reads');
  assert.ok(f.runs.some((r) => r[0] === 'icacls' && r.includes('BEAST\\daemon:(OI)(CI)F')));
  assert.ok(fs.existsSync(path.join(daemonPythonKeep(daemon), pin.package)), 'the package is kept for the next update');
  assert.deepEqual(fs.readdirSync(daemon).filter((n) => n.endsWith('.part')), [], 'no stage is left');
  // The next update: the folder hashes to the pin and says its version, so it stays, with no download and no line.
  const again = fake(pin);
  assert.equal(await ensureDaemonPython(daemon, again.d, pin), exe);
  assert.deepEqual(again.said, []);
  assert.equal(again.downloads(), 0);
  assert.ok(!again.runs.some((r) => r[0] === 'tar'));
});

test('w6899: a python changed, added to or saying another version is replaced from the kept package; Python\'s own __pycache__ is not a change', async (t) => {
  const pin = testPin(t);
  const daemon = tmpDir('pyd-', t);
  const exe = (await ensureDaemonPython(daemon, fake(pin).d, pin))!;
  writeTree(path.dirname(exe), { 'Lib/__pycache__/os.cpython-313.pyc': 'pyc' });
  const kept = fake(pin);
  assert.equal(await ensureDaemonPython(daemon, kept.d, pin), exe);
  assert.deepEqual(kept.said, [], 'pyc files a run wrote are left out of the hash');
  fs.writeFileSync(path.join(path.dirname(exe), 'evil.dll'), 'x');
  const f = fake(pin);
  assert.equal(await ensureDaemonPython(daemon, f.d, pin), exe);
  assert.match(f.said.at(-1)!, /\(its 4 files are not the pinned package's/);
  assert.equal(f.downloads(), 0, 'the kept package is used');
  assert.ok(!fs.existsSync(path.join(path.dirname(exe), 'evil.dll')));
  fs.writeFileSync(exe, 'other');
  const g = fake(pin);
  await ensureDaemonPython(daemon, g.d, pin);
  assert.match(g.said.at(-1)!, /its python\.exe has SHA-256/);
  assert.equal(fs.readFileSync(exe, 'utf8'), 'py');
  const h = fake(pin, { says: '3.13.1' });
  assert.equal(await ensureDaemonPython(daemon, h.d, pin), undefined, 'a fresh copy that says another version is not put there');
  assert.match(h.said.at(-1)!, /^WARNING: Daemon python: .*it does not say 3\.13\.99.*says 3\.13\.1, not 3\.13\.99; the daemon finds its python as before/);
  assert.deepEqual(fs.readdirSync(daemon).filter((n) => /\.part$|\.old-/.test(n)), []);
});

test('w6899: a bad download, a failed unpack or an unpacked tree off the pin warns and puts nothing there', async (t) => {
  const pin = testPin(t);
  const daemon = tmpDir('pyd-', t);
  const bad = fake(pin, { download: Buffer.from('tampered') });
  assert.equal(await ensureDaemonPython(daemon, bad.d, pin), undefined);
  assert.match(bad.said.at(-1)!, /^WARNING: .*python\.3\.13\.99\.nupkg has SHA-256 [0-9a-f]+, not the pinned/);
  assert.ok(!fs.existsSync(path.join(daemonPythonKeep(daemon), pin.package)), 'a package off the pin is not kept');
  const tar = fake(pin, { tarFails: true });
  assert.equal(await ensureDaemonPython(daemon, tar.d, pin), undefined);
  assert.match(tar.said.at(-1)!, /tar could not unpack .*bad zip/);
  const off = fake(pin, { tree: { ...TREE, 'extra.pth': 'import evil' } });
  assert.equal(await ensureDaemonPython(daemon, off.d, pin), undefined);
  assert.match(off.said.at(-1)!, /the unpacked python is not the pinned package: its 4 files/);
  assert.ok(!fs.existsSync(path.join(daemon, 'python-3.13.99')));
  assert.deepEqual(fs.readdirSync(daemon).filter((n) => n.endsWith('.part')), []);
});

test('w6899: other versions\' folders and old stages are swept; off Windows nothing is done', async (t) => {
  const pin = testPin(t);
  const daemon = tmpDir('pyd-', t);
  for (const n of ['python-3.12.0', 'python-3.13.99.old-5', `python-3.13.99-${1_000_000_000_000 - 2 * 3600_000}.part`, `python-3.13.99-${1_000_000_000_000 - 60_000}.part`, 'node-v24.0.0']) fs.mkdirSync(path.join(daemon, n));
  await ensureDaemonPython(daemon, fake(pin).d, pin);
  assert.deepEqual(fs.readdirSync(daemon).sort(), ['node-v24.0.0', `python-3.13.99`, `python-3.13.99-${1_000_000_000_000 - 60_000}.part`, 'python-package'].sort(), 'a stage under an hour old is another run\'s');
  const mac = fake(pin);
  mac.d.platform = 'darwin';
  assert.equal(await ensureDaemonPython(tmpDir('pyd-', t), mac.d, pin), undefined);
  assert.deepEqual(mac.runs, []);
});

test('w6899: the real pin names python.org\'s 3.13.17 package, and the read fence gives its folder back to the guard\'s Low reads', () => {
  assert.equal(DAEMON_PYTHON_FOLDER, `python-${DAEMON_PYTHON.version}`);
  assert.match(DAEMON_PYTHON.url, /^https:\/\/api\.nuget\.org\/v3-flatcontainer\/python\/3\.13\.17\/python\.3\.13\.17\.nupkg$/);
  for (const h of [DAEMON_PYTHON.sha256, DAEMON_PYTHON.exeSha256, DAEMON_PYTHON.treeSha256]) assert.match(h, /^[0-9a-f]{64}$/);
  assert.ok((FENCE_READ_ALLOW as readonly string[]).includes(DAEMON_PYTHON_FOLDER));
  const worker = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'worker.ts'), 'utf8');
  assert.match(worker, /await ensureDaemonPython\(l\.daemon, \{ exec, say, platform: process\.platform \}\);/, 'the install and every update place it');
});

test('w6899 (review of #1619): a walk of the existing copy that throws (EACCES on m5) warns and returns nothing, never throws into the install', async (t) => {
  const pin = testPin(t);
  const daemon = tmpDir('pyd-', t);
  const exe = (await ensureDaemonPython(daemon, fake(pin).d, pin))!;
  const real = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', ((p: fs.PathLike, o?: unknown) => {
    if (String(p).startsWith(path.dirname(exe))) throw Object.assign(new Error(`EACCES: permission denied, scandir '${String(p)}'`), { code: 'EACCES' });
    return (real as (p: fs.PathLike, o?: unknown) => unknown)(p, o);
  }) as typeof fs.readdirSync);
  const f = fake(pin);
  assert.equal(await ensureDaemonPython(daemon, f.d, pin), undefined);
  assert.match(f.said.at(-1)!, /^WARNING: Daemon python: could not check or put 3\.13\.99 at .*python-3\.13\.99: EACCES EACCES: permission denied, scandir .*; the daemon finds its python as before/);
  t.mock.restoreAll();
  // A run that throws from its own exec (a spawn error) is the same: a WARNING, nothing thrown.
  const g = fake(pin);
  g.d.exec = async () => {
    throw new Error('spawn icacls ENOENT');
  };
  assert.equal(await ensureDaemonPython(daemon, g.d, pin), undefined);
  assert.match(g.said.at(-1)!, /^WARNING: Daemon python: .*spawn icacls ENOENT/);
});
