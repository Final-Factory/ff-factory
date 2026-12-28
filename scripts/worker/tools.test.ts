// w6919: tools.sh, the one tools step join.sh and install.sh both run on a Mac or Linux PC (docs/worker-install.md
// "The tools"). These run its node placement against a fake tarball in a temp folder: no download, nothing outside it.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { AGENT_NODE, DAEMON_NODE_FOLDER } from '../../server/agentNodePin.ts';
import { DAEMON_PYTHON, DAEMON_PYTHON_FOLDER } from '../../server/daemonPythonPin.ts';
import { DAEMON_GIT_LFS_FOLDER, GIT_LFS } from '../../server/gitLfsPin.ts';
import { DAEMON_RUST_FOLDER, PINNED_RUST, PINNED_RUSTUP } from '../../server/rustPin.ts';
import { DAEMON_AGY_FOLDER, DAEMON_GH_FOLDER, DAEMON_GITLEAKS_FOLDER, DAEMON_SHELLCHECK_FOLDER, DAEMON_UV_FOLDER, PINNED_AGY, PINNED_GH, PINNED_GITLEAKS, PINNED_SHELLCHECK, PINNED_UV, type PinnedTool } from '../../server/uvGhPin.ts';
import { FENCE_READ_ALLOW } from '../../server/daemonReads.ts';
import { fencedPs } from '../../server/testProcs.ts';
import { tmpDir } from '../../server/testTmp.ts';
import { pathWithFirst, pinnedLfsDir, pinnedNode, pinnedNodeDir, placePinnedTools, toolsOnlyRoot, withoutGonePinned } from './unixTools.ts';

const isWin = process.platform === 'win32';
const TOOLS = path.join(import.meta.dirname, 'tools.sh');
const V = AGENT_NODE.version;

test('tools.sh pins the same node as the daemon (AGENT_NODE) and the folder Windows uses', () => {
  const sh = fs.readFileSync(TOOLS, 'utf8');
  assert.equal(/^FF_NODE_VERSION=(\S+)$/m.exec(sh)?.[1], V, 'tools.sh FF_NODE_VERSION follows server/agentNodePin.ts');
  assert.equal(DAEMON_NODE_FOLDER, `node-${V}`);
  for (const a of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64']) assert.match(sh, new RegExp(`node-\\$FF_NODE_VERSION-${a}\\.tar\\.gz [0-9a-f]{64}`), `${a} is pinned by SHA-256`);
});

/** A tarball like nodejs.org's whose bin/node says `says` to -p and runs everything else on this node. */
function fakeTarball(dir: string, says: string): { name: string; sha: string } {
  const name = `node-${V}-fake`;
  const src = path.join(dir, `src-${says}`);
  fs.mkdirSync(path.join(src, name, 'bin'), { recursive: true });
  const node = path.join(src, name, 'bin', 'node');
  fs.writeFileSync(node, `#!/bin/sh\nif [ "$1" = -p ]; then echo ${says}; exit 0; fi\nexec "${process.execPath}" "$@"\n`);
  fs.chmodSync(node, 0o755);
  const base = path.join(dir, `base-${says}`);
  fs.mkdirSync(base, { recursive: true });
  const tgz = path.join(base, `${name}.tar.gz`);
  execFileSync('tar', ['-czf', tgz, '-C', src, name]);
  return { name: `${name}.tar.gz`, sha: crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex') };
}

function place(root: string, env: Record<string, string>, fn = 'ff_place_node'): { rc: number; out: string } {
  const r = spawnSync('bash', ['-c', `set -e; source "$1"; rc=0; ${fn} "$2" || rc=$?; echo "rc=$rc"`, 'x', TOOLS, root], { encoding: 'utf8', env: { ...process.env, ...env } });
  const out = `${r.stdout}${r.stderr}`;
  return { rc: Number(/rc=(\d+)/.exec(out)?.[1] ?? -1), out };
}

test('tools.sh places the pinned node in the root, keeps a right one, replaces a wrong one, and never leaves the root without the old one', { skip: isWin && 'bash: Mac and Linux' }, () => {
  const tmp = tmpDir('fftools-');
  const good = fakeTarball(tmp, V);
  const env = { TMPDIR: tmp, FF_TOOLS_NODE_BASE: path.join(tmp, `base-${V}`), FF_TOOLS_NODE_ASSET: `${good.name} ${good.sha}` };
  const root = path.join(tmp, 'root');
  const dir = pinnedNodeDir(root);

  const none = place(root, { ...env, FF_TOOLS_NO_PLACE: '1' });
  assert.equal(none.rc, 1, none.out);
  assert.ok(!fs.existsSync(root), 'FF_TOOLS_NO_PLACE places nothing');
  assert.equal(place(root, { ...env, FF_TOOLS_DRY: '1' }).rc, 1);
  assert.ok(!fs.existsSync(root), 'a dry run places nothing');

  const first = place(root, env);
  assert.equal(first.rc, 0, first.out);
  assert.match(first.out, new RegExp(`Pinned node: ${V} put at`));
  assert.equal(fs.readFileSync(path.join(dir, '.ff-pinned'), 'utf8').trim(), good.sha);
  assert.ok(fs.existsSync(path.join(root, 'daemon', 'node-package', good.name)), 'the tarball is kept for a repair with no download');
  assert.deepEqual(fs.readdirSync(path.join(root, 'daemon')).sort(), ['node-package', DAEMON_NODE_FOLDER].sort(), 'no stage or old copy left');
  assert.ok(toolsOnlyRoot(root, fs.readdirSync(root)), 'a root holding only the pinned node counts as empty for the first install');
  assert.deepEqual(pinnedNode(root, () => V), { node: path.join(dir, 'bin', 'node') });

  const again = place(root, env);
  assert.equal(again.rc, 0, again.out);
  assert.match(again.out, /\(kept\)/);

  // A copy without the stamp (or another build) is replaced; with the kept tarball, no download is needed.
  fs.writeFileSync(path.join(dir, '.ff-pinned'), 'other\n');
  fs.rmSync(path.join(tmp, `base-${V}`), { recursive: true });
  const fixed = place(root, env);
  assert.equal(fixed.rc, 0, fixed.out);
  assert.match(fixed.out, /put at/);
  assert.equal(fs.readFileSync(path.join(dir, '.ff-pinned'), 'utf8').trim(), good.sha);
  assert.ok(!fs.readdirSync(path.join(root, 'daemon')).some((n) => n.includes('.old-') || n.endsWith('.part')));

  // A tarball whose SHA-256 is not the pinned one, or a node that says another version: not used, the old copy stays.
  fs.writeFileSync(path.join(dir, '.ff-pinned'), 'other\n');
  fs.rmSync(path.join(root, 'daemon', 'node-package'), { recursive: true });
  const bad = fakeTarball(tmp, 'v1.0.0');
  const wrongSha = place(root, { ...env, FF_TOOLS_NODE_BASE: path.join(tmp, 'base-v1.0.0'), FF_TOOLS_NODE_ASSET: `${bad.name} ${good.sha}` });
  assert.equal(wrongSha.rc, 1, wrongSha.out);
  assert.match(wrongSha.out, /not the pinned/);
  const wrongVersion = place(root, { ...env, FF_TOOLS_NODE_BASE: path.join(tmp, 'base-v1.0.0'), FF_TOOLS_NODE_ASSET: `${bad.name} ${bad.sha}` });
  assert.equal(wrongVersion.rc, 1, wrongVersion.out);
  assert.match(wrongVersion.out, /says v1\.0\.0/);
  assert.ok(fs.existsSync(path.join(dir, 'bin', 'node')), 'the copy that was there stays');
  assert.ok(!fs.readdirSync(path.join(root, 'daemon')).some((n) => n.endsWith('.part')), 'no stage left');
});

test('pinnedNode: the daemon runs on the pinned node only when it is there, stamped and says the pinned version', () => {
  const root = tmpDir('ffpin-');
  assert.match(pinnedNode(root, () => V).why!, /no pinned node/);
  const dir = pinnedNodeDir(root);
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', 'node'), '');
  assert.match(pinnedNode(root, () => V).why!, /no \.ff-pinned stamp/);
  fs.writeFileSync(path.join(dir, '.ff-pinned'), 'abc\n');
  assert.match(pinnedNode(root, () => 'v22.0.0').why!, /says v22\.0\.0, not/);
  assert.match(pinnedNode(root, () => undefined).why!, /says nothing/);
  assert.deepEqual(pinnedNode(root, () => V), { node: path.join(dir, 'bin', 'node') });
});

test('toolsOnlyRoot: only the pinned node, its tarball, a stage or an old copy in daemon/ makes a root still empty', () => {
  const root = tmpDir('fftoolsonly-');
  assert.equal(toolsOnlyRoot(root, []), false, 'an empty root is plain empty (rootState says so itself)');
  fs.mkdirSync(path.join(root, 'daemon', DAEMON_NODE_FOLDER), { recursive: true });
  fs.mkdirSync(path.join(root, 'daemon', `${DAEMON_NODE_FOLDER}-1700000000.part`));
  fs.mkdirSync(path.join(root, 'daemon', `${DAEMON_NODE_FOLDER}.old-1700000000`));
  fs.mkdirSync(path.join(root, 'daemon', 'node-package'));
  assert.equal(toolsOnlyRoot(root, ['daemon']), true);
  assert.equal(toolsOnlyRoot(root, ['daemon', 'notes.txt']), false, 'anything else beside it');
  fs.writeFileSync(path.join(root, 'daemon', 'daemon.json'), '{}');
  assert.equal(toolsOnlyRoot(root, ['daemon']), false, 'a daemon was installed here');
});

// w6923: the daemon's Python, python-build-standalone's install_only build, placed the same way.
test('tools.sh pins the Python Windows pins (DAEMON_PYTHON), by SHA-256 for each Mac and Linux build', () => {
  const sh = fs.readFileSync(TOOLS, 'utf8');
  assert.equal(/^FF_PYTHON_VERSION=(\S+)$/m.exec(sh)?.[1], DAEMON_PYTHON.version, 'tools.sh FF_PYTHON_VERSION follows server/daemonPythonPin.ts');
  assert.equal(DAEMON_PYTHON_FOLDER, `python-${DAEMON_PYTHON.version}`);
  for (const t of ['aarch64-apple-darwin', 'x86_64-apple-darwin', 'x86_64-unknown-linux-gnu', 'aarch64-unknown-linux-gnu']) {
    assert.match(sh, new RegExp(`${t}-install_only\\.tar\\.gz [0-9a-f]{64}`), `${t} is pinned by SHA-256`);
  }
});

/** A tarball like python-build-standalone's install_only: python/bin/python3, which prints `says` as its version. */
function fakePython(dir: string, says: string): { name: string; sha: string; base: string } {
  const src = path.join(dir, `pysrc-${says}`);
  fs.mkdirSync(path.join(src, 'python', 'bin'), { recursive: true });
  const py = path.join(src, 'python', 'bin', 'python3');
  fs.writeFileSync(py, `#!/bin/sh\necho ${says}\n`);
  fs.chmodSync(py, 0o755);
  const base = path.join(dir, `pybase-${says}`);
  fs.mkdirSync(base, { recursive: true });
  const name = `cpython-${says}-fake-install_only.tar.gz`;
  execFileSync('tar', ['-czf', path.join(base, name), '-C', src, 'python']);
  return { name, base, sha: crypto.createHash('sha256').update(fs.readFileSync(path.join(base, name))).digest('hex') };
}

test('tools.sh places the pinned Python in the root, keeps a right one, and keeps the old one when the new one is wrong', { skip: isWin && 'bash: Mac and Linux' }, () => {
  const tmp = tmpDir('fftoolspy-');
  const good = fakePython(tmp, DAEMON_PYTHON.version);
  const env = { TMPDIR: tmp, FF_TOOLS_PYTHON_BASE: good.base, FF_TOOLS_PYTHON_ASSET: `${good.name} ${good.sha}` };
  const root = path.join(tmp, 'root');
  const dir = path.join(root, 'daemon', DAEMON_PYTHON_FOLDER);

  const first = place(root, env, 'ff_place_python');
  assert.equal(first.rc, 0, first.out);
  assert.match(first.out, new RegExp(`Pinned Python: ${DAEMON_PYTHON.version} put at`));
  assert.ok(fs.existsSync(path.join(dir, 'bin', 'python3')));
  assert.equal(fs.readFileSync(path.join(dir, '.ff-pinned'), 'utf8').trim(), good.sha);
  assert.deepEqual(fs.readdirSync(path.join(root, 'daemon')).sort(), [DAEMON_PYTHON_FOLDER, 'python-package'].sort());
  assert.ok(toolsOnlyRoot(root, fs.readdirSync(root)), 'a root holding only the pinned Python counts as empty for the first install');
  assert.match(place(root, env, 'ff_place_python').out, /\(kept\)/);

  fs.writeFileSync(path.join(dir, '.ff-pinned'), 'other\n');
  fs.rmSync(path.join(root, 'daemon', 'python-package'), { recursive: true });
  const bad = fakePython(tmp, '3.9.0');
  const wrongSha = place(root, { ...env, FF_TOOLS_PYTHON_BASE: bad.base, FF_TOOLS_PYTHON_ASSET: `${bad.name} ${good.sha}` }, 'ff_place_python');
  assert.equal(wrongSha.rc, 1, wrongSha.out);
  assert.match(wrongSha.out, /WARNING.*not the pinned/);
  const wrongVersion = place(root, { ...env, FF_TOOLS_PYTHON_BASE: bad.base, FF_TOOLS_PYTHON_ASSET: `${bad.name} ${bad.sha}` }, 'ff_place_python');
  assert.equal(wrongVersion.rc, 1, wrongVersion.out);
  assert.match(wrongVersion.out, /says 3\.9\.0/);
  assert.ok(fs.existsSync(path.join(dir, 'bin', 'python3')), 'the copy that was there stays');

  // ff_place_pinned (what worker.ts runs) never fails, even when nothing can be placed.
  const all = place(path.join(tmp, 'root2'), { ...env, FF_TOOLS_NODE_BASE: path.join(tmp, 'nowhere'), FF_TOOLS_NODE_ASSET: 'x.tar.gz 00', FF_TOOLS_PYTHON_BASE: path.join(tmp, 'nowhere'), FF_TOOLS_UV_BASE: path.join(tmp, 'nowhere'), FF_TOOLS_GH_BASE: path.join(tmp, 'nowhere'), FF_TOOLS_RUSTUP_BASE: path.join(tmp, 'nowhere') }, 'ff_place_pinned');
  assert.equal(all.rc, 0, all.out);
  assert.match(all.out, /WARNING/);
});

/** A checkout whose tools.sh defines ff_place_pinned as `body` (the root is $1). */
function fakeCheckout(body: string): string {
  const src = tmpDir('ffplace-');
  fs.mkdirSync(path.join(src, 'scripts', 'worker'), { recursive: true });
  fs.writeFileSync(path.join(src, 'scripts', 'worker', 'tools.sh'), `ff_place_pinned() {\n${body}\n}\n`);
  return src;
}

test('placePinnedTools: worker.ts runs tools.sh ff_place_pinned from the checkout it installs, and a failure is only said', { skip: isWin && 'bash: Mac and Linux' }, async () => {
  const said: string[] = [];
  await placePinnedTools(tmpDir('ffplace-'), '/r', (l) => said.push(l));
  assert.equal(said.length, 0, 'a checkout without tools.sh (an older one) is left alone');
  await placePinnedTools(fakeCheckout('echo "Pinned node: x (kept) at $1"; echo oops >&2; return 3'), '/r', (l) => said.push(l));
  assert.deepEqual(said.slice(0, 2).sort(), ['Pinned node: x (kept) at /r', 'oops'].sort());
  assert.match(said[2]!, /WARNING: the pinned tools step \(tools\.sh\) exited 3/);
});

test('placePinnedTools streams each line as it comes (w6937), so a slow download shows in the update log', { skip: isWin && 'bash: Mac and Linux' }, async () => {
  const at: [string, number][] = [];
  const t0 = Date.now();
  await placePinnedTools(fakeCheckout('echo first; sleep 1.5; echo second'), '/r', (l) => at.push([l, Date.now() - t0]));
  const total = Date.now() - t0;
  assert.deepEqual(at.map(([l]) => l), ['first', 'second']);
  assert.ok(at[0]![1] < total - 1000, `the first line came at ${at[0]![1]} ms, before the step ended at ${total} ms`);
});

test('placePinnedTools: the timeout ends tools.sh and its download (w6937), and is only said', { skip: isWin && 'bash: Mac and Linux' }, async () => {
  const tmp = tmpDir('ffplacekill-');
  const pidFile = path.join(tmp, 'curl.pid');
  const said: string[] = [];
  // A stand-in for curl: a child of bash that would run for a minute.
  await placePinnedTools(fakeCheckout(`sleep 60 & echo $! >"${pidFile}"; echo started; wait`), '/r', (l) => said.push(l), 1500);
  assert.equal(said[0], 'started');
  assert.match(said.at(-1)!, /took longer than .* and was ended, with its downloads/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  let alive = true;
  for (let i = 0; i < 20 && alive; i++) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 100));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, 'the child (curl) is ended with bash');
});

// w6937: a killed placement's leftovers go at the next one, and a re-pin's old copies go once the new one is checked.
test('tools.sh clears a killed placement\'s stage folders, old copies and half download (over an hour old), and puts back an old copy left with nothing in its place', { skip: isWin && 'bash: Mac and Linux' }, () => {
  const tmp = tmpDir('fftoolstidy-');
  const good = fakeTarball(tmp, V);
  const env = { TMPDIR: tmp, FF_TOOLS_NODE_BASE: path.join(tmp, `base-${V}`), FF_TOOLS_NODE_ASSET: `${good.name} ${good.sha}` };
  const root = path.join(tmp, 'root');
  const daemon = path.join(root, 'daemon');
  const dir = pinnedNodeDir(root);
  assert.equal(place(root, env).rc, 0);
  const now = Math.floor(Date.now() / 1000);
  const old = now - 7200;
  const left = [`${DAEMON_NODE_FOLDER}-${old}.part`, `${DAEMON_NODE_FOLDER}.old-${old}`, `node-v1.0.0-${old}.part`, `node-v1.0.0.old-${old}`];
  const live = [`${DAEMON_NODE_FOLDER}-${now}.part`, `${DAEMON_NODE_FOLDER}.old-${now}`];
  for (const n of [...left, ...live]) fs.mkdirSync(path.join(daemon, n));
  const half = path.join(daemon, 'node-package', `${good.name}.part`);
  fs.writeFileSync(half, 'x');
  const hour = new Date(Date.now() - 2 * 3600_000);
  fs.utimesSync(half, hour, hour);
  const r = place(root, env);
  assert.equal(r.rc, 0, r.out);
  assert.match(r.out, /\(kept\)/);
  for (const n of left) assert.ok(!fs.existsSync(path.join(daemon, n)), `${n} is cleared`);
  for (const n of live) assert.ok(fs.existsSync(path.join(daemon, n)), `${n} (a placement that may still run) stays`);
  assert.ok(!fs.existsSync(half), 'the half download is cleared');
  for (const n of live) fs.rmSync(path.join(daemon, n), { recursive: true });

  // Killed between setting the old copy aside and putting the new one in: the old copy comes back, and is then checked.
  fs.renameSync(dir, path.join(daemon, `${DAEMON_NODE_FOLDER}.old-${old}`));
  const back = place(root, env);
  assert.equal(back.rc, 0, back.out);
  assert.match(back.out, /put .* back at/);
  assert.match(back.out, /\(kept\)/);
  assert.equal(fs.readFileSync(path.join(dir, '.ff-pinned'), 'utf8').trim(), good.sha);

  // A dry run touches nothing.
  fs.mkdirSync(path.join(daemon, left[0]!));
  place(root, { ...env, FF_TOOLS_DRY: '1' });
  assert.ok(fs.existsSync(path.join(daemon, left[0]!)));
});

const psWorks = () => !isWin && spawnSync('ps', ['-A', '-ww', '-o', 'command=']).status === 0;
test('tools.sh removes the copies of other versions once the pinned one is there, but not one a running process uses, and not the package folder', { skip: isWin && 'bash: Mac and Linux' }, async (t) => {
  fencedPs(t);
  const tmp = tmpDir('fftoolsprune-');
  const good = fakeTarball(tmp, V);
  const env = { TMPDIR: tmp, FF_TOOLS_NODE_BASE: path.join(tmp, `base-${V}`), FF_TOOLS_NODE_ASSET: `${good.name} ${good.sha}` };
  const root = path.join(tmp, 'root');
  const daemon = path.join(root, 'daemon');
  const oldCopy = (n: string, stamped = true) => {
    fs.mkdirSync(path.join(daemon, n, 'bin'), { recursive: true });
    if (stamped) fs.writeFileSync(path.join(daemon, n, '.ff-pinned'), 'sha\n');
    const exe = path.join(daemon, n, 'bin', 'node');
    fs.writeFileSync(exe, '#!/bin/sh\nsleep 30\n');
    fs.chmodSync(exe, 0o755);
    return exe;
  };
  oldCopy('node-v22.1.0');
  oldCopy('node-v20.0.0', false);
  const running = oldCopy('node-v23.0.0');
  const p = spawn(running, [], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const r = place(root, env);
    assert.equal(r.rc, 0, r.out);
    if (!psWorks()) {
      // ps refused (an agent's sandbox): every copy counts as in use, and none goes.
      assert.match(r.out, /node-v22\.1\.0 \(another version\) is in use/);
      assert.ok(fs.existsSync(path.join(daemon, 'node-v22.1.0')));
      return;
    }
    assert.match(r.out, /removed .*node-v22\.1\.0 \(another version\)/);
    assert.ok(!fs.existsSync(path.join(daemon, 'node-v22.1.0')), 'a placed copy of another version goes');
    assert.ok(fs.existsSync(path.join(daemon, 'node-v20.0.0')), 'a folder the installer did not place (no .ff-pinned) stays');
    assert.ok(fs.existsSync(path.join(daemon, 'node-v23.0.0')), 'the copy a running process uses (the daemon before its reload) stays');
    assert.match(r.out, /node-v23\.0\.0 \(another version\) is in use/);
    assert.ok(fs.existsSync(path.join(daemon, 'node-package', good.name)), 'the package folder stays');
  } finally {
    p.kill('SIGKILL');
  }
  await new Promise((r) => setTimeout(r, 300));
  const later = place(root, env);
  assert.match(later.out, /\(kept\)/);
  assert.ok(!fs.existsSync(path.join(daemon, 'node-v23.0.0')), 'the next run removes it once nothing uses it');
});

test('tools.sh counts a pinned folder on its own PATH as in use (review r404 N1: git runs git-lfs from PATH, which ps does not show)', { skip: isWin && 'bash: Mac and Linux' }, (t) => {
  fencedPs(t);
  const tmp = tmpDir('fftoolsinuse-');
  const dir = path.join(tmp, 'daemon', 'git-lfs-3.0.0');
  fs.mkdirSync(dir, { recursive: true });
  const inUse = (pathValue: string) => spawnSync('bash', ['-c', 'source "$1" && ff_dir_in_use "$2"', 'ff-tools', TOOLS, dir], { env: { ...process.env, PATH: pathValue } }).status;
  assert.equal(inUse(`${dir}:${process.env.PATH}`), 0, 'on PATH: in use');
  assert.equal(inUse(`${process.env.PATH}:${dir}/bin`), 0, 'a folder under it on PATH: in use');
  assert.equal(inUse(`${process.env.PATH}:${dir}0`), psWorks() ? 1 : 0, 'a longer name is not it (and with ps refused, everything is in use)');
});

test('withoutGonePinned: a pinned folder tools.sh removed leaves the PATH; folders still there, and the rest, keep their place', () => {
  const there = new Set(['/r/daemon/node-v24.22.1', '/r/daemon/git-lfs-3.8.1']);
  const value = '/r/daemon/git-lfs-3.8.1:/r/daemon/git-lfs-3.7.0:/r/daemon/node-v22.1.0/bin:/r/daemon/node-v24.22.1/bin:/usr/bin:/r/daemon/bin:/x/daemon/node-v1/bin';
  assert.equal(withoutGonePinned(value, '/r/daemon', (p) => there.has(p)), '/r/daemon/git-lfs-3.8.1:/r/daemon/node-v24.22.1/bin:/usr/bin:/r/daemon/bin:/x/daemon/node-v1/bin');
  assert.equal(withoutGonePinned('/usr/bin:/bin', '/r/daemon/', () => false), '/usr/bin:/bin');
});

// w6924: git-lfs, its static release build, placed the same way and put first on PATH.
test('tools.sh pins git-lfs (GIT_LFS) by SHA-256 for each Mac and Linux build, in a folder the read fence gives back', () => {
  const sh = fs.readFileSync(TOOLS, 'utf8');
  assert.equal(/^FF_LFS_VERSION=(\S+)$/m.exec(sh)?.[1], GIT_LFS.version, 'tools.sh FF_LFS_VERSION follows server/gitLfsPin.ts');
  assert.equal(DAEMON_GIT_LFS_FOLDER, `git-lfs-${GIT_LFS.version}`);
  for (const a of ['darwin-arm64-$v.zip', 'darwin-amd64-$v.zip', 'linux-amd64-$v.tar.gz', 'linux-arm64-$v.tar.gz']) {
    assert.match(sh, new RegExp(`git-lfs-${a.replace(/[$.]/g, '\\$&')} [0-9a-f]{64}`), `${a} is pinned by SHA-256`);
  }
  assert.ok(FENCE_READ_ALLOW.includes(DAEMON_GIT_LFS_FOLDER), 'workers can read and run it (daemonReads.ts)');
});

/** An archive like git-lfs's release: git-lfs-<version>/git-lfs, which says `git-lfs/<says> (...)` to `version`. */
function fakeLfs(dir: string, says: string, zip: boolean): { name: string; sha: string; base: string } {
  const src = path.join(dir, `lfssrc-${says}-${zip}`);
  const inner = `git-lfs-${GIT_LFS.version}`;
  fs.mkdirSync(path.join(src, inner), { recursive: true });
  const exe = path.join(src, inner, 'git-lfs');
  fs.writeFileSync(exe, `#!/bin/sh\n[ "$1" = version ] && echo "git-lfs/${says} (GitHub; fake)"\n`);
  fs.chmodSync(exe, 0o755);
  const base = path.join(dir, `lfsbase-${says}-${zip}`);
  fs.mkdirSync(base, { recursive: true });
  const name = `git-lfs-fake-v${says}.${zip ? 'zip' : 'tar.gz'}`;
  if (zip) execFileSync('zip', ['-qr', path.join(base, name), inner], { cwd: src });
  else execFileSync('tar', ['-czf', path.join(base, name), '-C', src, inner]);
  return { name, base, sha: crypto.createHash('sha256').update(fs.readFileSync(path.join(base, name))).digest('hex') };
}

const hasZip = spawnSync('zip', ['-v']).status === 0 && spawnSync('unzip', ['-v']).status === 0;
for (const zip of [true, false]) {
  test(`tools.sh places the pinned git-lfs from a ${zip ? 'zip (Mac)' : 'tar.gz (Linux)'}, keeps a right one, keeps the old one when the new one is wrong`, { skip: (isWin && 'bash: Mac and Linux') || (zip && !hasZip && 'no zip here') }, () => {
    const tmp = tmpDir('fftoolslfs-');
    const good = fakeLfs(tmp, GIT_LFS.version, zip);
    const env = { TMPDIR: tmp, FF_TOOLS_LFS_BASE: good.base, FF_TOOLS_LFS_ASSET: `${good.name} ${good.sha}` };
    const root = path.join(tmp, 'root');
    const dir = path.join(root, 'daemon', DAEMON_GIT_LFS_FOLDER);
    assert.equal(pinnedLfsDir(root), undefined);
    const first = place(root, env, 'ff_place_lfs');
    assert.equal(first.rc, 0, first.out);
    assert.match(first.out, new RegExp(`Pinned git-lfs: ${GIT_LFS.version} put at`));
    assert.equal(pinnedLfsDir(root), dir, 'there and stamped: worker.ts puts it first on the PATH');
    assert.deepEqual(fs.readdirSync(path.join(root, 'daemon')).sort(), [DAEMON_GIT_LFS_FOLDER, 'git-lfs-package'].sort());
    assert.ok(toolsOnlyRoot(root, fs.readdirSync(root)), 'a root holding only the pinned git-lfs counts as empty for the first install');
    assert.match(place(root, env, 'ff_place_lfs').out, /\(kept\)/);

    fs.writeFileSync(path.join(dir, '.ff-pinned'), 'other\n');
    fs.rmSync(path.join(root, 'daemon', 'git-lfs-package'), { recursive: true });
    const bad = fakeLfs(tmp, '3.0.0', zip);
    const wrongSha = place(root, { ...env, FF_TOOLS_LFS_BASE: bad.base, FF_TOOLS_LFS_ASSET: `${bad.name} ${good.sha}` }, 'ff_place_lfs');
    assert.equal(wrongSha.rc, 1, wrongSha.out);
    assert.match(wrongSha.out, /WARNING.*not the pinned/);
    const wrongVersion = place(root, { ...env, FF_TOOLS_LFS_BASE: bad.base, FF_TOOLS_LFS_ASSET: `${bad.name} ${bad.sha}` }, 'ff_place_lfs');
    assert.equal(wrongVersion.rc, 1, wrongVersion.out);
    assert.match(wrongVersion.out, /says 3\.0\.0/);
    assert.ok(fs.existsSync(path.join(dir, 'git-lfs')), 'the copy that was there stays');
  });
}

// w7004 step 2: uv (with uvx) and gh, placed the same way, put on no PATH (the daemon runs the uv since step 3b, the gh is used by nothing yet).
test('tools.sh pins uv and gh by the same version, archive and SHA-256 as server/uvGhPin.ts, for each Mac and Linux build', () => {
  const sh = fs.readFileSync(TOOLS, 'utf8');
  assert.equal(/^FF_UV_VERSION=(\S+)$/m.exec(sh)?.[1], PINNED_UV.version, 'tools.sh FF_UV_VERSION follows server/uvGhPin.ts');
  assert.equal(/^FF_GH_VERSION=(\S+)$/m.exec(sh)?.[1], PINNED_GH.version, 'tools.sh FF_GH_VERSION follows server/uvGhPin.ts');
  assert.equal(DAEMON_UV_FOLDER, `uv-${PINNED_UV.version}`);
  assert.equal(DAEMON_GH_FOLDER, `gh-${PINNED_GH.version}`);
  assert.ok(FENCE_READ_ALLOW.includes(DAEMON_UV_FOLDER) && FENCE_READ_ALLOW.includes(DAEMON_GH_FOLDER), 'workers can read and run them (daemonReads.ts, w7004 step 3a)');
  const unixTargets = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'] as const;
  for (const t of unixTargets) {
    for (const pin of [PINNED_UV, PINNED_GH]) {
      const a = pin.assets[t];
      assert.match(a.sha256, /^[0-9a-f]{64}$/);
      // tools.sh writes gh's version as ${v}, once, in the file name.
      assert.ok(sh.includes(`"${a.file.replace(PINNED_GH.version, '${v}')} ${a.sha256}"`), `${a.file} ${a.sha256} (${t}) is pinned in tools.sh`);
      assert.equal(a.inner, a.file.replace(/\.(zip|tar\.gz)$/, ''), 'tools.sh unpacks from the archive name without its extension');
      assert.ok(a.file.endsWith(pin === PINNED_UV ? '.tar.gz' : t.startsWith('darwin') ? '.zip' : '.tar.gz'));
    }
  }
  assert.equal(sh.match(/^ {4}(Darwin|Linux)\/[A-Za-z0-9_ |/]+\) echo "(uv-|gh_)/gm)?.length, 8, 'tools.sh pins exactly those eight archives');
  assert.ok(PINNED_UV.assets['win32-x64'].file.endsWith('.zip') && PINNED_GH.assets['win32-x64'].file.endsWith('.zip'), 'Windows gets zips (agentUvGh.ts)');
  for (const pin of [PINNED_UV, PINNED_GH]) assert.ok(!sh.includes(pin.assets['win32-x64'].sha256), "the Windows digests are server/agentUvGh.ts's alone");
});

/** An archive like uv's or gh's release: <inner>/<bin file(s)>, whose `<exe> --version` says `<says>` in the tool's own words. */
function fakeUvGh(dir: string, tool: 'uv' | 'gh', says: string, zip: boolean): { name: string; sha: string; base: string } {
  const tag = `${tool}-${says}-${zip}`;
  const src = path.join(dir, `${tag}-src`);
  const inner = `${tool}-fake-${says}`;
  const exes = tool === 'uv' ? [path.join(inner, 'uv'), path.join(inner, 'uvx')] : [path.join(inner, 'bin', 'gh')];
  for (const e of exes) {
    fs.mkdirSync(path.dirname(path.join(src, e)), { recursive: true });
    const line = tool === 'uv' ? `uv ${says} (abc123 2026-11-25)` : `gh version ${says} (2026-11-25)`;
    fs.writeFileSync(path.join(src, e), `#!/bin/sh\n[ "$1" = --version ] && echo "${line}"\n`);
    fs.chmodSync(path.join(src, e), 0o755);
  }
  const base = path.join(dir, `${tag}-base`);
  fs.mkdirSync(base, { recursive: true });
  const name = `${inner}.${zip ? 'zip' : 'tar.gz'}`;
  if (zip) execFileSync('zip', ['-qr', path.join(base, name), inner], { cwd: src });
  else execFileSync('tar', ['-czf', path.join(base, name), '-C', src, inner]);
  return { name, base, sha: crypto.createHash('sha256').update(fs.readFileSync(path.join(base, name))).digest('hex') };
}

for (const c of [
  { tool: 'uv' as const, zip: false, pin: PINNED_UV, folder: DAEMON_UV_FOLDER, exe: ['uv'], label: 'Pinned uv' },
  { tool: 'gh' as const, zip: true, pin: PINNED_GH, folder: DAEMON_GH_FOLDER, exe: ['bin', 'gh'], label: 'Pinned gh' },
  { tool: 'gh' as const, zip: false, pin: PINNED_GH, folder: DAEMON_GH_FOLDER, exe: ['bin', 'gh'], label: 'Pinned gh' },
]) {
  const up = c.tool.toUpperCase();
  test(`tools.sh places the pinned ${c.tool} from a ${c.zip ? 'zip' : 'tar.gz'}, keeps a right one, and a wrong SHA-256 or version leaves no folder, or the old one, and a WARNING`, { skip: (isWin && 'bash: Mac and Linux') || (c.zip && !hasZip && 'no zip here') }, () => {
    const tmp = tmpDir(`fftools${c.tool}-`);
    const good = fakeUvGh(tmp, c.tool, c.pin.version, c.zip);
    const env = { TMPDIR: tmp, [`FF_TOOLS_${up}_BASE`]: good.base, [`FF_TOOLS_${up}_ASSET`]: `${good.name} ${good.sha}` };
    const fn = `ff_place_${c.tool}`;
    const root = path.join(tmp, 'root');
    const dir = path.join(root, 'daemon', c.folder);
    const first = place(root, env, fn);
    assert.equal(first.rc, 0, first.out);
    assert.match(first.out, new RegExp(`${c.label}: ${c.pin.version.replace(/\./g, '\\.')} put at`));
    assert.ok(fs.existsSync(path.join(dir, ...c.exe)), 'the program is at its place');
    if (c.tool === 'uv') assert.ok(fs.existsSync(path.join(dir, 'uvx')), 'uvx beside uv');
    assert.ok(fs.existsSync(path.join(dir, '.ff-pinned')), 'stamped with the archive SHA-256');
    assert.deepEqual(fs.readdirSync(path.join(root, 'daemon')).sort(), [c.folder, `${c.tool}-package`].sort());
    assert.ok(toolsOnlyRoot(root, fs.readdirSync(root)), `a root holding only the pinned ${c.tool} counts as empty for the first install`);
    assert.match(place(root, env, fn).out, /\(kept\)/);

    // A wrong SHA-256 on a fresh root: a WARNING, rc 1 (ff_place_pinned and ff_tools go on), and no folder.
    const fresh = path.join(tmp, 'fresh');
    const wrongFresh = place(fresh, { ...env, [`FF_TOOLS_${up}_ASSET`]: `${good.name} ${'0'.repeat(64)}` }, fn);
    assert.equal(wrongFresh.rc, 1, wrongFresh.out);
    assert.match(wrongFresh.out, /WARNING.*not the pinned/);
    assert.ok(!fs.existsSync(path.join(fresh, 'daemon', c.folder)), 'nothing placed');
    assert.deepEqual(fs.readdirSync(path.join(fresh, 'daemon')), [`${c.tool}-package`], 'no stage or partial download left');
    assert.deepEqual(fs.readdirSync(path.join(fresh, 'daemon', `${c.tool}-package`)), [], 'nor a kept archive');

    // Over a placed copy that is not the pinned one's stamp: the old one stays when the new one is wrong.
    fs.writeFileSync(path.join(dir, '.ff-pinned'), 'other\n');
    fs.rmSync(path.join(root, 'daemon', `${c.tool}-package`), { recursive: true });
    const bad = fakeUvGh(tmp, c.tool, '0.0.1', c.zip);
    const wrongSha = place(root, { ...env, [`FF_TOOLS_${up}_BASE`]: bad.base, [`FF_TOOLS_${up}_ASSET`]: `${bad.name} ${good.sha}` }, fn);
    assert.equal(wrongSha.rc, 1, wrongSha.out);
    assert.match(wrongSha.out, /WARNING.*not the pinned/);
    const wrongVersion = place(root, { ...env, [`FF_TOOLS_${up}_BASE`]: bad.base, [`FF_TOOLS_${up}_ASSET`]: `${bad.name} ${bad.sha}` }, fn);
    assert.equal(wrongVersion.rc, 1, wrongVersion.out);
    assert.match(wrongVersion.out, /says 0\.0\.1/);
    assert.ok(fs.existsSync(path.join(dir, ...c.exe)), 'the copy that was there stays');
  });
}

test('tools.sh ff_place_pinned places uv and gh with node, Python and git-lfs, and a refused uv or gh is only a WARNING', { skip: (isWin && 'bash: Mac and Linux') || (!hasZip && 'no zip here') }, () => {
  const tmp = tmpDir('fftoolsuvgh-');
  const uv = fakeUvGh(tmp, 'uv', PINNED_UV.version, false);
  const gh = fakeUvGh(tmp, 'gh', PINNED_GH.version, true);
  const nowhere = path.join(tmp, 'nowhere');
  // Node, Python and git-lfs cannot be fetched here, as in the test above; uv and gh can.
  const env = { TMPDIR: tmp, FF_TOOLS_NODE_BASE: nowhere, FF_TOOLS_NODE_ASSET: 'x.tar.gz 00', FF_TOOLS_PYTHON_BASE: nowhere, FF_TOOLS_PYTHON_ASSET: 'x.tar.gz 00', FF_TOOLS_LFS_BASE: nowhere, FF_TOOLS_LFS_ASSET: 'x.tar.gz 00', FF_TOOLS_RUSTUP_BASE: nowhere };
  const ok = place(path.join(tmp, 'root'), { ...env, FF_TOOLS_UV_BASE: uv.base, FF_TOOLS_UV_ASSET: `${uv.name} ${uv.sha}`, FF_TOOLS_GH_BASE: gh.base, FF_TOOLS_GH_ASSET: `${gh.name} ${gh.sha}` }, 'ff_place_pinned');
  assert.equal(ok.rc, 0, ok.out);
  assert.ok(fs.existsSync(path.join(tmp, 'root', 'daemon', DAEMON_UV_FOLDER, 'uvx')));
  assert.ok(fs.existsSync(path.join(tmp, 'root', 'daemon', DAEMON_GH_FOLDER, 'bin', 'gh')));
  const refused = place(path.join(tmp, 'root2'), { ...env, FF_TOOLS_UV_BASE: nowhere, FF_TOOLS_UV_ASSET: 'x.tar.gz 00', FF_TOOLS_GH_BASE: nowhere, FF_TOOLS_GH_ASSET: 'x.zip 00' }, 'ff_place_pinned');
  assert.equal(refused.rc, 0, refused.out);
  assert.match(refused.out, /WARNING: Pinned uv: could not download/);
  assert.match(refused.out, /WARNING: Pinned gh: could not download/);
  assert.ok(!fs.existsSync(path.join(tmp, 'root2', 'daemon', DAEMON_UV_FOLDER)) && !fs.existsSync(path.join(tmp, 'root2', 'daemon', DAEMON_GH_FOLDER)));
});

// w7004: rustup and one Rust toolchain, placed as uv and gh are (tools.sh ff_place_rust), on no PATH.
test('tools.sh pins rustup and the Rust toolchain as server/rustPin.ts does, for each Mac and Linux build', () => {
  const sh = fs.readFileSync(TOOLS, 'utf8');
  assert.equal(/^FF_RUSTUP_VERSION=(\S+)$/m.exec(sh)?.[1], PINNED_RUSTUP.version, 'tools.sh FF_RUSTUP_VERSION follows server/rustPin.ts');
  assert.equal(/^FF_RUST_TOOLCHAIN=(\S+)$/m.exec(sh)?.[1], PINNED_RUST.toolchain, 'tools.sh FF_RUST_TOOLCHAIN follows server/rustPin.ts');
  assert.equal(DAEMON_RUST_FOLDER, `rust-${PINNED_RUST.toolchain}`);
  assert.ok(sh.includes(PINNED_RUSTUP.base.replace(PINNED_RUSTUP.version, '$FF_RUSTUP_VERSION')), 'the download folder is the pin\'s');
  assert.equal(PINNED_RUSTUP.file, 'rustup-init');
  assert.ok(sh.includes(`toolchain install $FF_RUST_TOOLCHAIN --profile ${PINNED_RUST.profile} ${PINNED_RUST.components.map((c) => `-c ${c}`).join(' ')} --no-self-update`), 'the install line follows the pin');
  for (const t of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'] as const) {
    const a = PINNED_RUSTUP.assets[t];
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.ok(sh.includes(`"${a.triple} ${a.sha256}"`), `${a.triple} ${a.sha256} (${t}) is pinned in tools.sh`);
  }
  assert.equal(sh.match(/^ {4}(Darwin|Linux)\/[A-Za-z0-9_ |/]+\) echo "(aarch64|x86_64)-/gm)?.length, 4, 'tools.sh pins exactly those four builds');
  assert.ok(!sh.includes(PINNED_RUSTUP.assets['win32-x64'].sha256), "the Windows digest is server/agentRust.ts's alone");
  assert.ok(FENCE_READ_ALLOW.includes(DAEMON_RUST_FOLDER), 'agents run it from PATH (w7183), so the fences give it back to reads (w7224)');
});

/** A rustup-init like the real one's: `toolchain install <v> ...` leaves toolchains/<v>-<triple>/bin/{rustc,cargo} saying `says`, and every call is logged to $FAKE_RUSTUP_LOG. */
function fakeRustup(dir: string, says: string, triple: string): { base: string; sha: string; asset: string } {
  const base = path.join(dir, `rustup-${says}-base`);
  fs.mkdirSync(path.join(base, triple), { recursive: true });
  const file = path.join(base, triple, 'rustup-init');
  const tool = (name: string) => `printf '#!/bin/sh\\necho "${name} ${says} (4a4ef493e 2026-03-02)"\\n' >"$d/${name}"; chmod 755 "$d/${name}"`;
  fs.writeFileSync(
    file,
    [
      '#!/bin/sh',
      'echo "$* RUSTUP_HOME=$RUSTUP_HOME CARGO_HOME=$CARGO_HOME RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN-unset} DIST=${RUSTUP_DIST_SERVER-unset}" >>"$FAKE_RUSTUP_LOG"',
      'if [ "$1 $2" = "toolchain install" ]; then',
      `  d="$RUSTUP_HOME/toolchains/$3-${triple}/bin"; mkdir -p "$d" "$RUSTUP_HOME/downloads" "$RUSTUP_HOME/tmp" "$CARGO_HOME/bin"`,
      `  ${tool('rustc')}; ${tool('cargo')}`,
      '  exit 0',
      'fi',
      'if [ "$1" = default ]; then echo "default_toolchain = \\"$2\\"" >"$RUSTUP_HOME/settings.toml"; exit 0; fi',
      'exit 2',
      '',
    ].join('\n'),
  );
  fs.chmodSync(file, 0o755);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return { base, sha, asset: `${triple} ${sha}` };
}

test('tools.sh ff_place_rust: places rustup and the toolchain without the installer mode, keeps a right copy, and a wrong download or a failed install leaves the old copy and a WARNING', { skip: isWin && 'bash: Mac and Linux' }, () => {
  const tmp = tmpDir('fftoolsrust-');
  const triple = 'x86_64-unknown-linux-gnu';
  const v = PINNED_RUST.toolchain;
  const good = fakeRustup(tmp, v, triple);
  const log = path.join(tmp, 'rustup.log');
  const env = { TMPDIR: tmp, FAKE_RUSTUP_LOG: log, RUSTUP_TOOLCHAIN: 'nightly', RUSTUP_DIST_SERVER: 'http://127.0.0.1:9', FF_TOOLS_RUSTUP_BASE: good.base, FF_TOOLS_RUSTUP_ASSET: good.asset };
  const root = path.join(tmp, 'root');
  const daemon = path.join(root, 'daemon');
  const dir = path.join(daemon, DAEMON_RUST_FOLDER);
  const bin = path.join(dir, 'rustup', 'toolchains', `${v}-${triple}`, 'bin');

  // A dry or no-place run moves and removes nothing.
  for (const flag of ['FF_TOOLS_DRY', 'FF_TOOLS_NO_PLACE']) {
    const r = place(root, { ...env, [flag]: '1' }, 'ff_place_rust');
    assert.equal(r.rc, 1, r.out);
    assert.ok(!fs.existsSync(root), `${flag} places nothing`);
  }

  const first = place(root, env, 'ff_place_rust');
  assert.equal(first.rc, 0, first.out);
  assert.match(first.out, new RegExp(`Pinned Rust: rustup ${PINNED_RUSTUP.version.replace(/\./g, '\\.')} with Rust ${v.replace(/\./g, '\\.')} put at`));
  const rustup = path.join(dir, 'bin', 'rustup');
  fs.accessSync(rustup, fs.constants.X_OK);
  assert.ok(fs.existsSync(path.join(bin, 'rustc')) && fs.existsSync(path.join(bin, 'cargo')));
  assert.equal(fs.readFileSync(path.join(dir, '.ff-pinned'), 'utf8').trim(), good.sha, 'stamped with the rustup-init SHA-256');
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.ff-pinned', 'bin', 'rustup'], 'the stage dropped its cargo folder and log');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'rustup')).sort(), ['settings.toml', 'toolchains'], 'and its downloads and tmp folders');
  assert.deepEqual(fs.readdirSync(daemon), [DAEMON_RUST_FOLDER], 'no stage left');
  assert.ok(toolsOnlyRoot(root, fs.readdirSync(root)), 'a root holding only the pinned rust counts as empty for the first install');
  // The two calls the spec names, in the stage's own RUSTUP_HOME and CARGO_HOME, with the computer's toolchain override dropped.
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.length, 2, calls.join('\n'));
  assert.match(calls[0]!, new RegExp(`^toolchain install ${v.replace(/\./g, '\\.')} --profile minimal -c clippy -c rustfmt --no-self-update RUSTUP_HOME=\\S+/${DAEMON_RUST_FOLDER}-\\d+\\.part/rustup CARGO_HOME=\\S+/cargo RUSTUP_TOOLCHAIN=unset DIST=unset$`));
  assert.match(calls[1]!, new RegExp(`^default ${v.replace(/\./g, '\\.')} RUSTUP_HOME=\\S+/rustup CARGO_HOME=\\S+/cargo RUSTUP_TOOLCHAIN=unset DIST=unset$`));
  assert.ok(!calls.some((c) => /^(--|-y)/.test(c)), "rustup-init's installer mode is never run");

  const again = place(root, env, 'ff_place_rust');
  assert.match(again.out, /\(kept\)/);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2, 'a kept copy runs nothing');

  // Stage and put-aside leftovers an hour old go; a younger one stays (a live placement's).
  const old = Math.floor(Date.now() / 1000) - 7200;
  const young = Math.floor(Date.now() / 1000) - 60;
  const left = [`${DAEMON_RUST_FOLDER}-${old}.part`, `${DAEMON_RUST_FOLDER}.old-${old}`];
  for (const n of [...left, `${DAEMON_RUST_FOLDER}-${young}.part`]) fs.mkdirSync(path.join(daemon, n), { recursive: true });
  place(root, env, 'ff_place_rust');
  assert.deepEqual(fs.readdirSync(daemon).sort(), [DAEMON_RUST_FOLDER, `${DAEMON_RUST_FOLDER}-${young}.part`].sort());
  fs.rmSync(path.join(daemon, `${DAEMON_RUST_FOLDER}-${young}.part`), { recursive: true });

  // A wrong SHA-256 on a fresh root: a WARNING, rc 1, and nothing left (no stage, no folder).
  const fresh = path.join(tmp, 'fresh');
  const wrongFresh = place(fresh, { ...env, FF_TOOLS_RUSTUP_ASSET: `${triple} ${'0'.repeat(64)}` }, 'ff_place_rust');
  assert.equal(wrongFresh.rc, 1, wrongFresh.out);
  assert.match(wrongFresh.out, /WARNING: Pinned Rust: rustup-init has SHA-256 .* not the pinned/);
  assert.deepEqual(fs.readdirSync(path.join(fresh, 'daemon')), [], 'nothing placed');

  // Over a copy that is not the pinned one's stamp: the old one stays when the new one cannot be had or is wrong.
  fs.writeFileSync(path.join(dir, '.ff-pinned'), 'other\n');
  const wrongSha = place(root, { ...env, FF_TOOLS_RUSTUP_ASSET: `${triple} ${'0'.repeat(64)}` }, 'ff_place_rust');
  assert.equal(wrongSha.rc, 1, wrongSha.out);
  assert.match(wrongSha.out, /WARNING/);
  const refused = place(root, { ...env, FF_TOOLS_RUSTUP_BASE: path.join(tmp, 'nowhere') }, 'ff_place_rust');
  assert.equal(refused.rc, 1, refused.out);
  assert.match(refused.out, /WARNING: Pinned Rust: could not download/);
  const bad = fakeRustup(tmp, '1.0.0', triple);
  const wrongVersion = place(root, { ...env, FF_TOOLS_RUSTUP_BASE: bad.base, FF_TOOLS_RUSTUP_ASSET: bad.asset }, 'ff_place_rust');
  assert.equal(wrongVersion.rc, 1, wrongVersion.out);
  assert.match(wrongVersion.out, /WARNING: Pinned Rust: the installed toolchain says rustc 1\.0\.0/);
  const failing = path.join(tmp, 'failing-base', triple);
  fs.mkdirSync(failing, { recursive: true });
  fs.writeFileSync(path.join(failing, 'rustup-init'), '#!/bin/sh\necho "error: no network" >&2\nexit 1\n', { mode: 0o755 });
  const failed = place(root, { ...env, FF_TOOLS_RUSTUP_BASE: path.dirname(failing), FF_TOOLS_RUSTUP_ASSET: `${triple} ${crypto.createHash('sha256').update(fs.readFileSync(path.join(failing, 'rustup-init'))).digest('hex')}` }, 'ff_place_rust');
  assert.equal(failed.rc, 1, failed.out);
  assert.match(failed.out, /WARNING: Pinned Rust: rustup toolchain install .*failed \(error: no network\)/);
  assert.ok(fs.existsSync(path.join(bin, 'rustc')), 'the copy that was there stays');
  assert.deepEqual(fs.readdirSync(daemon), [DAEMON_RUST_FOLDER], 'and no stage is left');

  // A good download over the other stamp replaces the copy, and the old one goes.
  const replaced = place(root, env, 'ff_place_rust');
  assert.equal(replaced.rc, 0, replaced.out);
  assert.equal(fs.readFileSync(path.join(dir, '.ff-pinned'), 'utf8').trim(), good.sha);
  assert.deepEqual(fs.readdirSync(daemon), [DAEMON_RUST_FOLDER]);
});

test('tools.sh ff_place_pinned places the rust with the other tools, and a refused rustup is only a WARNING', { skip: isWin && 'bash: Mac and Linux' }, () => {
  const tmp = tmpDir('fftoolsrustall-');
  const triple = 'x86_64-unknown-linux-gnu';
  const good = fakeRustup(tmp, PINNED_RUST.toolchain, triple);
  const nowhere = path.join(tmp, 'nowhere');
  // Node, Python, git-lfs, uv and gh cannot be fetched here; rustup can.
  const env = { TMPDIR: tmp, FAKE_RUSTUP_LOG: path.join(tmp, 'rustup.log'), FF_TOOLS_NODE_BASE: nowhere, FF_TOOLS_NODE_ASSET: 'x.tar.gz 00', FF_TOOLS_PYTHON_BASE: nowhere, FF_TOOLS_PYTHON_ASSET: 'x.tar.gz 00', FF_TOOLS_LFS_BASE: nowhere, FF_TOOLS_LFS_ASSET: 'x.tar.gz 00', FF_TOOLS_UV_BASE: nowhere, FF_TOOLS_UV_ASSET: 'x.tar.gz 00', FF_TOOLS_GH_BASE: nowhere, FF_TOOLS_GH_ASSET: 'x.tar.gz 00' };
  const ok = place(path.join(tmp, 'root'), { ...env, FF_TOOLS_RUSTUP_BASE: good.base, FF_TOOLS_RUSTUP_ASSET: good.asset }, 'ff_place_pinned');
  assert.equal(ok.rc, 0, ok.out);
  assert.ok(fs.existsSync(path.join(tmp, 'root', 'daemon', DAEMON_RUST_FOLDER, 'rustup', 'toolchains', `${PINNED_RUST.toolchain}-${triple}`, 'bin', 'cargo')));
  const refused = place(path.join(tmp, 'root2'), { ...env, FF_TOOLS_RUSTUP_BASE: nowhere, FF_TOOLS_RUSTUP_ASSET: good.asset }, 'ff_place_pinned');
  assert.equal(refused.rc, 0, refused.out);
  assert.match(refused.out, /WARNING: Pinned Rust: could not download/);
  assert.ok(!fs.existsSync(path.join(tmp, 'root2', 'daemon', DAEMON_RUST_FOLDER)));
});

test('pathWithFirst: the pinned git-lfs goes first and appears once; with none, the PATH is unchanged', () => {
  assert.equal(pathWithFirst('/opt/homebrew/bin:/usr/bin', '/r/daemon/git-lfs-3.8.1'), '/r/daemon/git-lfs-3.8.1:/opt/homebrew/bin:/usr/bin');
  assert.equal(pathWithFirst('/usr/bin:/r/daemon/git-lfs-3.8.1::/bin', '/r/daemon/git-lfs-3.8.1'), '/r/daemon/git-lfs-3.8.1:/usr/bin:/bin', 'an update moves it first');
  assert.equal(pathWithFirst('/usr/bin:/bin', undefined), '/usr/bin:/bin');
});

/** A pinned uv in ROOT whose `python install` leaves a cpython folder whose bin/python3 says `says` (w7004 step 6). */
function fakeAgentUv(root: string, says: string): string {
  const dir = path.join(root, 'daemon', DAEMON_UV_FOLDER);
  fs.mkdirSync(dir, { recursive: true });
  const uv = `#!/bin/sh\nif [ "$1" = --version ]; then echo "uv ${PINNED_UV.version}"; exit 0; fi\nd="$UV_PYTHON_INSTALL_DIR/cpython-${DAEMON_PYTHON.version}-fake"\nmkdir -p "$d/bin" && printf '#!/bin/sh\necho ${says}\n' >"$d/bin/python3" && chmod 755 "$d/bin/python3"\n`;
  fs.writeFileSync(path.join(dir, 'uv'), uv);
  fs.writeFileSync(path.join(dir, 'uvx'), '#!/bin/sh\n');
  for (const f of ['uv', 'uvx']) fs.chmodSync(path.join(dir, f), 0o755);
  return dir;
}

test("tools.sh ff_place_agent_python: a dry or no-place run moves and removes nothing (w7107 review); a placement marks its copy and removes other versions", { skip: isWin && 'bash: Mac and Linux' }, (t) => {
  fencedPs(t);
  const tmp = tmpDir('fftoolsagentpy-');
  const root = path.join(tmp, 'root');
  const daemon = path.join(root, 'daemon');
  const v = DAEMON_PYTHON.version;
  const dir = path.join(daemon, `agent-python-${v}`);
  fakeAgentUv(root, v);
  const old = Math.floor(Date.now() / 1000) - 7200;
  const left = [`agent-python-${v}-${old}.part`, `agent-python-${v}.old-${old}`, `agent-python-3.12.0-${old}.part`];
  for (const n of left) fs.mkdirSync(path.join(daemon, n), { recursive: true });
  const other = path.join(daemon, 'agent-python-3.12.0');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, '.ff-pinned'), '3.12.0\n');
  const notOurs = path.join(daemon, 'agent-python-mine');
  fs.mkdirSync(notOurs);
  for (const flag of ['FF_TOOLS_DRY', 'FF_TOOLS_NO_PLACE']) {
    const r = place(root, { TMPDIR: tmp, [flag]: '1' }, 'ff_place_agent_python');
    assert.equal(r.rc, 1, r.out);
    for (const n of left) assert.ok(fs.existsSync(path.join(daemon, n)), `${flag}: ${n} stays`);
    assert.ok(!fs.existsSync(dir) && fs.existsSync(other), `${flag}: nothing put back, placed or pruned`);
  }
  const r = place(root, { TMPDIR: tmp }, 'ff_place_agent_python');
  assert.equal(r.rc, 0, r.out);
  assert.match(r.out, /put at/);
  assert.equal(fs.readFileSync(path.join(dir, '.ff-pinned'), 'utf8').trim(), v, 'marked as the installer\'s');
  for (const n of left) assert.ok(!fs.existsSync(path.join(daemon, n)), `${n} is cleared`);
  if (psWorks()) {
    // Agents run it from their own PATH, which ps does not show (w7110 review): retired first, removed a grace later.
    assert.ok(fs.existsSync(other) && /^\d+$/.test(fs.readFileSync(path.join(other, '.ff-retired'), 'utf8').trim()), 'the other version is retired, not removed');
    assert.match(r.out, /is retired/);
    // w7119 review: a grace that is not a number still waits, a mark in the future counts as now, and the current
    // folder's own mark (a pin rolled back to a retired version) is cleared.
    const nowS = Math.floor(Date.now() / 1000);
    fs.writeFileSync(path.join(other, '.ff-retired'), `${nowS + 30 * 86400}\n`);
    fs.writeFileSync(path.join(dir, '.ff-retired'), `${nowS - 30 * 86400}\n`);
    const odd = place(root, { TMPDIR: tmp, FF_AGENT_PYTHON_GRACE: '7d' }, 'ff_place_agent_python');
    assert.equal(odd.rc, 0, odd.out);
    assert.ok(fs.existsSync(other), 'a grace of 7d is not none: the other version stays');
    assert.ok(Number(fs.readFileSync(path.join(other, '.ff-retired'), 'utf8').trim()) <= nowS + 60, 'a future mark becomes now');
    assert.ok(!fs.existsSync(path.join(dir, '.ff-retired')), 'the current folder carries no mark');
    fs.writeFileSync(path.join(other, '.ff-retired'), `${nowS - 8 * 86400}\n`);
    const later = place(root, { TMPDIR: tmp }, 'ff_place_agent_python');
    assert.equal(later.rc, 0, later.out);
    assert.ok(!fs.existsSync(other), 'removed once its grace is over');
  } else assert.match(r.out, /in use by a running process/, 'with ps refused, it counts as in use and stays');
  assert.ok(fs.existsSync(notOurs), 'a folder the installer did not mark stays');
  const kept = place(root, { TMPDIR: tmp }, 'ff_place_agent_python');
  assert.equal(kept.rc, 0, kept.out);
  assert.match(kept.out, /\(kept\)/);
});

test('tools.sh ff_pinned_prune: a grace or mark with a leading 0 or too many digits neither errors nor removes early (w7127 review)', { skip: isWin && 'bash: Mac and Linux' }, () => {
  const tmp = tmpDir('ffprune-');
  const dir = path.join(tmp, 'agent-python-3.13.17');
  const other = path.join(tmp, 'agent-python-3.12.0');
  const mark = path.join(other, '.ff-retired');
  const nowS = () => Math.floor(Date.now() / 1000);
  const prune = (grace: string, since: string | null) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, '.ff-pinned'), '3.12.0\n');
    if (since === null) fs.rmSync(mark, { force: true });
    else fs.writeFileSync(mark, `${since}\n`);
    // In-use check stubbed out: ps differs per computer, and this test is about the grace and the mark.
    const r = spawnSync('bash', ['-c', 'set -e; source "$1"; ff_dir_in_use() { return 1; }; ff_pinned_prune T "$2" 3.13.17 "$3" || true; echo after', 'x', TOOLS, dir, grace], { encoding: 'utf8' });
    const out = `${r.stdout}${r.stderr}`;
    assert.match(out, /after/, `the installer goes on: ${out}`);
    assert.doesNotMatch(out, /value too great|invalid number|integer expected|syntax error/, out);
    return out;
  };
  prune('08', null);
  assert.ok(fs.existsSync(other) && /^\d+$/.test(fs.readFileSync(mark, 'utf8').trim()), 'grace 08: retired, not removed');
  prune('99999999999999999999', String(nowS() - 86400));
  assert.ok(fs.existsSync(other), 'a grace past 64 bits counts as 7 days: a day-old mark stays');
  prune('604800', '99999999999999999999');
  assert.ok(fs.existsSync(other) && Number(fs.readFileSync(mark, 'utf8').trim()) <= nowS() + 60, 'a mark past 64 bits becomes now, not for ever');
  prune('604800', '0' + String(nowS() - 86400));
  assert.ok(fs.existsSync(other), 'a leading-0 mark a day old is read in base 10 and stays');
  prune('09', '08');
  assert.ok(!fs.existsSync(other), 'grace 09 s, mark 08 (1970): read in base 10, removed');
});

// w8014: Google's Antigravity CLI (agy), pinned the same way, its one program renamed to bin/agy as Google's own installer does.
test('w8014: tools.sh pins agy by the same version, archive and SHA-256 as server/uvGhPin.ts, and workers can read it', () => {
  const sh = fs.readFileSync(TOOLS, 'utf8');
  assert.equal(/^FF_AGY_VERSION=(\S+)$/m.exec(sh)?.[1], PINNED_AGY.version, 'tools.sh FF_AGY_VERSION follows server/uvGhPin.ts');
  assert.equal(DAEMON_AGY_FOLDER, `agy-${PINNED_AGY.version}`);
  assert.ok(FENCE_READ_ALLOW.includes(DAEMON_AGY_FOLDER), 'workers can read and run it (daemonReads.ts)');
  for (const t of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'] as const) {
    const a = PINNED_AGY.assets[t];
    assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.ok(sh.includes(`"${a.file} ${a.sha256}"`), `${a.file} ${a.sha256} (${t}) is pinned in tools.sh`);
    assert.equal(a.inner, '', 'the program sits at the top of the archive');
    assert.ok(a.file.endsWith('.tar.gz'));
  }
  assert.equal(sh.match(/^ {4}(Darwin|Linux)\/[A-Za-z0-9_ |/]+\) echo "agy_cli_/gm)?.length, 4, 'tools.sh pins exactly those four archives');
  assert.ok(!sh.includes(PINNED_AGY.assets['win32-x64'].sha256), "the Windows digest is server/agentUvGh.ts's alone");
  assert.match(sh, /ff_place_gh "\$1" \|\| true\n {2}ff_place_agy "\$1" \|\| true/, 'ff_place_pinned places it');
  assert.match(sh, /\n {2}ff_place_agy "\$root" \|\| true\n/, 'ff_tools places it');
});

test('w8014: ff_place_agy puts the archive\'s antigravity at <root>/daemon/agy-<v>/bin/agy, keeps it on the next run, and refuses a wrong digest', { skip: process.platform === 'win32' }, () => {
  const t = tmpDir('ff-agy-');
  const src = path.join(t, 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'antigravity'), `#!/bin/sh\necho ${PINNED_AGY.version}\n`, { mode: 0o755 });
  const archive = 'agy_cli_test.tar.gz';
  spawnSync('tar', ['-czf', path.join(t, archive), '-C', src, 'antigravity']);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(t, archive))).digest('hex');
  const root = path.join(t, 'root');
  fs.mkdirSync(path.join(root, 'daemon'), { recursive: true });
  const place = (asset: string) =>
    spawnSync('bash', ['-c', `source "${TOOLS}"; ff_place_agy "${root}"`], { encoding: 'utf8', env: { ...process.env, FF_TOOLS_AGY_BASE: t, FF_TOOLS_AGY_ASSET: asset } });
  const first = place(`${archive} ${sha}`);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const agy = path.join(root, 'daemon', DAEMON_AGY_FOLDER, 'bin', 'agy');
  assert.equal(spawnSync(agy, ['--version'], { encoding: 'utf8' }).stdout.trim(), PINNED_AGY.version);
  assert.ok(!fs.existsSync(path.join(root, 'daemon', DAEMON_AGY_FOLDER, 'antigravity')), 'renamed, not copied');
  const again = place(`${archive} ${sha}`);
  assert.equal(again.status, 0);
  assert.match(again.stdout + again.stderr, /\(kept\)/);
  fs.rmSync(path.join(root, 'daemon', DAEMON_AGY_FOLDER), { recursive: true });
  fs.rmSync(path.join(root, 'daemon', 'agy-package'), { recursive: true });
  const bad = place(`${archive} ${'0'.repeat(64)}`);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout + bad.stderr, /not the pinned/);
  assert.ok(!fs.existsSync(agy));
  fs.rmSync(t, { recursive: true, force: true });
});

// w8987: ShellCheck and gitleaks (`npm run prepush`'s two checks), pinned the same way, each program alone in bin/.
const w8987 = [
  { name: 'shellcheck', Name: 'SHELLCHECK', pin: PINNED_SHELLCHECK, folder: DAEMON_SHELLCHECK_FOLDER, inner: `shellcheck-v${PINNED_SHELLCHECK.version}`, prefix: 'shellcheck-v' },
  { name: 'gitleaks', Name: 'GITLEAKS', pin: PINNED_GITLEAKS, folder: DAEMON_GITLEAKS_FOLDER, inner: '', prefix: 'gitleaks_' },
] satisfies { name: string; Name: string; pin: PinnedTool; folder: string; inner: string; prefix: string }[];

for (const t of w8987) {
  test(`w8987: tools.sh pins ${t.name} by the same version, archive and SHA-256 as server/uvGhPin.ts, and workers can read it`, () => {
    const sh = fs.readFileSync(TOOLS, 'utf8');
    assert.equal(new RegExp(`^FF_${t.Name}_VERSION=(\\S+)$`, 'm').exec(sh)?.[1], t.pin.version, `tools.sh FF_${t.Name}_VERSION follows server/uvGhPin.ts`);
    assert.equal(t.folder, `${t.name}-${t.pin.version}`);
    assert.ok(FENCE_READ_ALLOW.includes(t.folder), 'workers can read and run it (daemonReads.ts)');
    // tools.sh spells the version through its variable; the pin spells it out.
    const spelled = (file: string) => file.replaceAll(t.pin.version, t.name === 'shellcheck' ? '$FF_SHELLCHECK_VERSION' : '${v}');
    for (const k of ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64'] as const) {
      const a = t.pin.assets[k];
      assert.match(a.sha256, /^[0-9a-f]{64}$/);
      assert.ok(sh.includes(`"${spelled(a.file)} ${a.sha256}"`), `${a.file} ${a.sha256} (${k}) is pinned in tools.sh`);
      assert.equal(a.inner, t.inner);
      assert.ok(a.file.endsWith('.tar.gz'), 'a tar.gz: tools.sh unpacks with tar -z only');
    }
    assert.equal(sh.match(new RegExp(`^ {4}(Darwin|Linux)/[A-Za-z0-9_ |/]+\\) echo "${t.prefix}`, 'gm'))?.length, 4, 'tools.sh pins exactly those four archives');
    assert.ok(t.pin.assets['win32-x64'].file.endsWith('.zip') && t.pin.assets['win32-x64'].inner === '');
    assert.ok(!sh.includes(t.pin.assets['win32-x64'].sha256), "the Windows digest is server/agentUvGh.ts's alone");
    assert.ok(sh.includes(`ff_place_${t.name} "$1" || true`), 'ff_place_pinned places it');
    assert.match(sh, new RegExp(`\\n {2}ff_place_${t.name} "\\$root" \\|\\| true\\n`), 'ff_tools places it');
  });
}

test('w8987: the pinned digests are the ones GitHub and the publisher list (ShellCheck: asset digests, read 2026-12-10; gitleaks: its checksums.txt)', () => {
  const sums = new Map([
    ['shellcheck-v0.11.0.darwin.aarch64.tar.gz', '339b930feb1ea764467013cc1f72d09cd6b869ebf1013296ba9055ab2ffbd26f'],
    ['shellcheck-v0.11.0.darwin.x86_64.tar.gz', 'c2c15e08df0e8fbc374c335b230a7ee958c313fa5714817a59aa59f1aa594f51'],
    ['shellcheck-v0.11.0.linux.aarch64.tar.gz', '68a8133197a50beb8803f8d42f9908d1af1c5540d4bb05fdfca8c1fa47decefc'],
    ['shellcheck-v0.11.0.linux.x86_64.tar.gz', 'b7af85e41cc99489dcc21d66c6d5f3685138f06d34651e6d34b42ec6d54fe6f6'],
    ['shellcheck-v0.11.0.zip', '8a4e35ab0b331c85d73567b12f2a444df187f483e5079ceffa6bda1faa2e740e'],
    ['gitleaks_8.30.1_darwin_arm64.tar.gz', 'b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5'],
    ['gitleaks_8.30.1_darwin_x64.tar.gz', 'dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709'],
    ['gitleaks_8.30.1_linux_arm64.tar.gz', 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080'],
    ['gitleaks_8.30.1_linux_x64.tar.gz', '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb'],
    ['gitleaks_8.30.1_windows_x64.zip', 'd29144deff3a68aa93ced33dddf84b7fdc26070add4aa0f4513094c8332afc4e'],
  ]);
  const pinned = [...Object.values(PINNED_SHELLCHECK.assets), ...Object.values(PINNED_GITLEAKS.assets)];
  assert.equal(pinned.length, sums.size);
  for (const a of pinned) assert.equal(a.sha256, sums.get(a.file), a.file);
});

for (const t of w8987) {
  test(`w8987: ff_place_${t.name} puts the archive's program at <root>/daemon/${t.name}-<v>/bin/${t.name}, keeps it on the next run, and refuses a wrong digest`, { skip: process.platform === 'win32' }, () => {
    const d = tmpDir(`ff-${t.name}-`);
    const src = path.join(d, 'src');
    fs.mkdirSync(path.join(src, t.inner), { recursive: true });
    // What each prints for its version: ShellCheck four lines; gitleaks `version` the bare number (and --version a longer line).
    const body =
      t.name === 'shellcheck'
        ? `#!/bin/sh\nprintf 'ShellCheck - shell script analysis tool\\nversion: ${t.pin.version}\\nlicense: GPL\\nwebsite: x\\n'\n`
        : `#!/bin/sh\n[ "$1" = version ] && echo ${t.pin.version} || echo "gitleaks version ${t.pin.version}"\n`;
    fs.writeFileSync(path.join(src, t.inner, t.name), body, { mode: 0o755 });
    const archive = `${t.name}_test.tar.gz`;
    spawnSync('tar', ['-czf', path.join(d, archive), '-C', src, ...(t.inner ? [t.inner] : [t.name])]);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(path.join(d, archive))).digest('hex');
    const root = path.join(d, 'root');
    fs.mkdirSync(path.join(root, 'daemon'), { recursive: true });
    const place = (asset: string) =>
      spawnSync('bash', ['-c', `source "${TOOLS}"; ff_place_${t.name} "${root}"`], { encoding: 'utf8', env: { ...process.env, [`FF_TOOLS_${t.Name}_BASE`]: d, [`FF_TOOLS_${t.Name}_ASSET`]: asset } });
    const first = place(`${archive} ${sha}`);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const exe = path.join(root, 'daemon', t.folder, 'bin', t.name);
    assert.match(spawnSync(exe, ['--version'], { encoding: 'utf8' }).stdout, new RegExp(t.pin.version.replaceAll('.', '\\.')));
    assert.ok(!fs.existsSync(path.join(root, 'daemon', t.folder, t.name)), 'moved into bin, not copied');
    const again = place(`${archive} ${sha}`);
    assert.equal(again.status, 0);
    assert.match(again.stdout + again.stderr, /\(kept\)/);
    fs.rmSync(path.join(root, 'daemon', t.folder), { recursive: true });
    fs.rmSync(path.join(root, 'daemon', `${t.name}-package`), { recursive: true });
    const bad = place(`${archive} ${'0'.repeat(64)}`);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout + bad.stderr, /not the pinned/);
    assert.ok(!fs.existsSync(exe));
    fs.rmSync(d, { recursive: true, force: true });
  });
}
