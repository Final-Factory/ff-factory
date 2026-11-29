// w6919: tools.sh, the one tools step join.sh and install.sh both run on a Mac or Linux PC (docs/worker-install.md
// "The tools"). These run its node placement against a fake tarball in a temp folder: no download, nothing outside it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { AGENT_NODE, DAEMON_NODE_FOLDER } from '../../server/agentNodePin.ts';
import { tmpDir } from '../../server/testTmp.ts';
import { pinnedNode, pinnedNodeDir, toolsOnlyRoot } from './unixTools.ts';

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

function place(root: string, env: Record<string, string>): { rc: number; out: string } {
  const r = spawnSync('bash', ['-c', 'set -e; source "$1"; rc=0; ff_place_node "$2" || rc=$?; echo "rc=$rc"', 'x', TOOLS, root], { encoding: 'utf8', env: { ...process.env, ...env } });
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
