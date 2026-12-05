// w8403: a worker's own git-lfs in a slot repo never hard-links the main clone's LFS objects (machine/slotRepo.ts
// storeAlternate), while the daemon's own checkout still reads them (storeLfsEnv). Real git and git-lfs, on every OS CI runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitPathForm, hideStoreLfs, makeSlotRepo, storeLfsEnv } from './slotRepo.ts';
import { unlinkLfsObjects } from './lfsUnlink.ts';

const haveLfs = spawnSync('git', ['lfs', 'version'], { encoding: 'utf8' }).status === 0;

type Env = Record<string, string | undefined>;

function sh(env: Env, cwd: string, args: string[]) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function must(env: Env, cwd: string, args: string[]): string {
  const r = sh(env, cwd, args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr || r.stdout}`);
  return r.stdout;
}

function objPath(base: string, oid: string) {
  return path.join(base, oid.slice(0, 2), oid.slice(2, 4), oid);
}

function oidOf(body: string) {
  return crypto.createHash('sha256').update(body).digest('hex');
}

/** A main clone (one LFS file per name, committed) and a slot repo made from it as the daemon makes one, not checked out. */
async function setUp(root: string, names: string[]) {
  const cfg = path.join(root, 'gitconfig');
  fs.writeFileSync(cfg, '[user]\n\tname = t\n\temail = t@t\n');
  // No system or global config of the machine's (its filters, its alternates); no prompt for the unreachable origin.
  const env: Env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: cfg, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  const main = path.join(root, 'repo');
  fs.mkdirSync(main);
  must(env, main, ['init', '-q', '-b', 'main']);
  must(env, main, ['lfs', 'install', '--local']);
  must(env, main, ['lfs', 'track', '*.bin']);
  for (const n of names) fs.writeFileSync(path.join(main, `${n}.bin`), `asset ${n}`);
  must(env, main, ['add', '.']);
  must(env, main, ['commit', '-q', '-m', 'one']);
  // Real slots' origin is GitHub: one that answers nothing, so an object the slot cannot get locally is a failed download.
  must(env, main, ['remote', 'add', 'origin', 'https://127.0.0.1:9/none.git']);
  const slot = path.join(root, 'sandboxes', 'slot1');
  await makeSlotRepo(async (args) => sh(env, main, args) as never, slot, 'main', 'HEAD');
  return { env, main, slot, mainStore: path.join(main, '.git', 'lfs', 'objects'), slotStore: path.join(slot, '.git', 'lfs', 'objects') };
}

/** The objects of `names` in the slot that are a second name of the main clone's file (its nlink, and the main one's). */
function linked(mainStore: string, slotStore: string, names: string[]): string[] {
  return names.filter((n) => {
    const oid = oidOf(`asset ${n}`);
    const m = fs.statSync(objPath(mainStore, oid), { bigint: true });
    let s: fs.BigIntStats;
    try {
      s = fs.statSync(objPath(slotStore, oid), { bigint: true });
    } catch {
      return m.nlink > 1n;
    }
    return m.nlink > 1n || (s.ino === m.ino && s.dev === m.dev);
  });
}

/** A worker's own commands, in its plain environment: a checkout of one file, a restore, `git lfs checkout`, `git lfs pull`. */
function workerCommands(env: Env, slot: string, names: string[]) {
  for (const n of names) fs.rmSync(path.join(slot, `${n}.bin`), { force: true });
  sh(env, slot, ['checkout', '--', `${names[0]}.bin`]);
  sh(env, slot, ['restore', `${names[1]}.bin`]);
  sh(env, slot, ['lfs', 'checkout', `${names[2]}.bin`]);
  sh(env, slot, ['lfs', 'pull']);
}

const NAMES = ['checkout', 'restore', 'lfscheckout', 'pull'];

test('w8403: a worker\'s own git-lfs in a slot repo leaves no name of a main clone LFS object; the daemon\'s checkout stays warm', { skip: !haveLfs && 'git-lfs is not installed' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8403-'));
  try {
    const { env, main, slot, mainStore, slotStore } = await setUp(root, NAMES);
    const alt = fs.readFileSync(path.join(slot, '.git', 'objects', 'info', 'alternates'), 'utf8').trim();
    assert.equal(alt, `${gitPathForm(path.join(main, '.git', 'objects'))}/`, 'the alternate ends in a slash');

    // The daemon's own checkout (provision's reset --hard) with the store given back: every file comes from the main
    // clone's store, nothing downloaded; then the sweep (machine/lfsUnlink.ts) gives each link its own copy.
    must({ ...env, ...storeLfsEnv(path.join(main, '.git')) }, slot, ['reset', '--hard', '--quiet']);
    for (const n of NAMES) assert.equal(fs.readFileSync(path.join(slot, `${n}.bin`), 'utf8'), `asset ${n}`, `${n}.bin checked out`);
    const swept = await unlinkLfsObjects(slot, undefined, root);
    t.diagnostic(`the daemon's checkout linked ${swept.linked} object(s) from the main clone; the sweep replaced ${swept.replaced}`);
    assert.deepEqual(linked(mainStore, slotStore, NAMES), [], 'after the sweep');

    // Objects the slot does not hold yet (new on origin, already in the main clone): the worker's own commands.
    fs.rmSync(slotStore, { recursive: true, force: true });
    workerCommands(env, slot, NAMES);
    assert.deepEqual(linked(mainStore, slotStore, NAMES), [], 'no worker command linked a main clone object');
    // The main clone's objects keep one name each and their bytes.
    for (const n of NAMES) {
      const p = objPath(mainStore, oidOf(`asset ${n}`));
      assert.equal(fs.statSync(p).nlink, 1);
      assert.equal(fs.readFileSync(p, 'utf8'), `asset ${n}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w8403: a slot repo made before w8403 (its alternate without the slash) links until hideStoreLfs rewrites it', { skip: !haveLfs && 'git-lfs is not installed' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8403b-'));
  try {
    const { env, main, slot, mainStore, slotStore } = await setUp(root, NAMES);
    const altFile = path.join(slot, '.git', 'objects', 'info', 'alternates');
    const old = gitPathForm(path.join(main, '.git', 'objects'));
    fs.writeFileSync(altFile, `${old}\n`);
    must(env, slot, ['reset', '--hard', '--quiet']);
    await unlinkLfsObjects(slot, undefined, root);

    // The repro of the gap: in the old form, git-lfs takes the main clone's store as its reference and hard-links.
    fs.rmSync(slotStore, { recursive: true, force: true });
    workerCommands(env, slot, NAMES);
    const before = linked(mainStore, slotStore, NAMES);
    t.diagnostic(`${process.platform}: with the old alternate a worker's own commands linked ${before.length} of ${NAMES.length} main clone object(s): ${before.join(', ') || 'none'}`);
    assert.deepEqual(before, NAMES, 'measured on macOS, Linux and Windows: every command links in the old form');
    await unlinkLfsObjects(slot, undefined, root);
    assert.deepEqual(linked(mainStore, slotStore, NAMES), []);

    assert.equal(hideStoreLfs(slot), true, 'rewritten');
    assert.equal(fs.readFileSync(altFile, 'utf8').trim(), `${old}/`);
    assert.equal(hideStoreLfs(slot), false, 'once');
    must(env, slot, ['rev-parse', '--verify', 'HEAD^{tree}']);
    assert.equal(sh(env, slot, ['cat-file', '-e', 'HEAD:checkout.bin']).code, 0, 'git still reads the main clone\'s objects');
    fs.rmSync(slotStore, { recursive: true, force: true });
    workerCommands(env, slot, NAMES);
    assert.deepEqual(linked(mainStore, slotStore, NAMES), [], 'no link after the rewrite');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w8403: hideStoreLfs writes only a real alternates file in real folders', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8403c-'));
  try {
    const target = path.join(root, 'target');
    fs.writeFileSync(target, '/x/objects\n');
    const slot = path.join(root, 'slot');
    fs.mkdirSync(path.join(slot, '.git', 'objects', 'info'), { recursive: true });
    const alt = path.join(slot, '.git', 'objects', 'info', 'alternates');
    // A link in place of the file: left alone, and the file it names is not written.
    fs.symlinkSync(target, alt, 'file');
    assert.equal(hideStoreLfs(slot), false);
    assert.equal(fs.readFileSync(target, 'utf8'), '/x/objects\n');
    fs.rmSync(alt);
    fs.writeFileSync(alt, '# a comment\n/x/objects/\n/y/objects\n');
    assert.equal(hideStoreLfs(slot), true);
    assert.equal(fs.readFileSync(alt, 'utf8'), '# a comment\n/x/objects/\n/y/objects/\n');
    assert.deepEqual(fs.readdirSync(path.dirname(alt)), ['alternates'], 'no temporary file left');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
