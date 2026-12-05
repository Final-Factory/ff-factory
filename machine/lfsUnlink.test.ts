// w8365: a slot repo's LFS objects that git-lfs hard-linked from the main clone get copies of their own (machine/lfsUnlink.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lfsUnlinkWords, unlinkLfsObjects } from './lfsUnlink.ts';

function objPath(base: string, oid: string) {
  return path.join(base, oid.slice(0, 2), oid.slice(2, 4), oid);
}

function put(base: string, body: string): string {
  const oid = crypto.createHash('sha256').update(body).digest('hex');
  const p = objPath(base, oid);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  return oid;
}

test('unlinkLfsObjects: a linked object becomes a file of its own; the main clone keeps its name and bytes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8365-lfs-'));
  try {
    const store = path.join(root, 'repo', 'lfs', 'objects');
    const slot = path.join(root, 'slot1');
    const mine = path.join(slot, '.git', 'lfs', 'objects');
    fs.mkdirSync(mine, { recursive: true });
    const a = put(store, 'asset a');
    const b = put(store, 'asset b');
    // a: linked as git-lfs's LinkOrCopy does; b: the slot's own copy already; c: the slot's own object, not in the store.
    fs.mkdirSync(path.dirname(objPath(mine, a)), { recursive: true });
    fs.linkSync(objPath(store, a), objPath(mine, a));
    fs.mkdirSync(path.dirname(objPath(mine, b)), { recursive: true });
    fs.copyFileSync(objPath(store, b), objPath(mine, b));
    put(mine, 'asset c');
    // d: linked, but its bytes are not its id (a name swapped for another file): left as it is, nothing copied.
    const d = crypto.createHash('sha256').update('asset d').digest('hex');
    fs.mkdirSync(path.dirname(objPath(store, d)), { recursive: true });
    fs.writeFileSync(objPath(store, d), 'not asset d');
    fs.mkdirSync(path.dirname(objPath(mine, d)), { recursive: true });
    fs.linkSync(objPath(store, d), objPath(mine, d));

    const scratch = path.join(root, 'daemon-tmp');
    fs.mkdirSync(scratch);
    const res = await unlinkLfsObjects(slot, undefined, scratch);
    assert.equal(res.linked, 2);
    assert.equal(res.replaced, 1);
    assert.equal(res.skipped.length, 1);
    assert.match(res.skipped[0]!, /content is not its id/);
    assert.match(lfsUnlinkWords(res), /1 of 2 LFS object/);

    const sa = fs.statSync(objPath(store, a), { bigint: true });
    const ma = fs.statSync(objPath(mine, a), { bigint: true });
    assert.notEqual(sa.ino, ma.ino);
    assert.equal(sa.nlink, 1n);
    assert.equal(ma.nlink, 1n);
    assert.equal(fs.readFileSync(objPath(store, a), 'utf8'), 'asset a');
    assert.equal(fs.readFileSync(objPath(mine, a), 'utf8'), 'asset a');
    assert.equal(fs.statSync(objPath(store, d)).nlink, 2, 'the mismatched one keeps its link');
    // No temporary copy is left behind.
    const left = fs.readdirSync(path.dirname(objPath(mine, d))).concat(fs.readdirSync(path.dirname(objPath(mine, a))));
    assert.deepEqual(left.filter((n) => n.includes('w8365')), []);

    assert.deepEqual(fs.readdirSync(scratch), [], 'the scratch folder is emptied');
    const again = await unlinkLfsObjects(slot, undefined, scratch);
    assert.equal(again.replaced, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unlinkLfsObjects: a worktree (a .git file) and a folder without LFS objects are left alone', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8365-lfs2-'));
  try {
    fs.writeFileSync(path.join(root, '.git'), 'gitdir: elsewhere\n');
    assert.deepEqual(await unlinkLfsObjects(root), { linked: 0, replaced: 0, skipped: [] });
    assert.deepEqual(await unlinkLfsObjects(path.join(root, 'none')), { linked: 0, replaced: 0, skipped: [] });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('unlinkLfsObjects: a folder swapped for a junction or link to the main clone\'s store is not walked or written', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w8365-lfs3-'));
  try {
    const store = path.join(root, 'repo', 'lfs', 'objects');
    const slot = path.join(root, 'slot1');
    const mine = path.join(slot, '.git', 'lfs', 'objects');
    fs.mkdirSync(mine, { recursive: true });
    const a = put(store, 'asset a');
    // The store's object has a second name elsewhere in the store, so it would be swept if the walk got there.
    fs.linkSync(objPath(store, a), path.join(store, 'second'));
    // The slot's `ab` folder is a junction (Windows) or a symbolic link to the store's.
    fs.symlinkSync(path.join(store, a.slice(0, 2)), path.join(mine, a.slice(0, 2)), process.platform === 'win32' ? 'junction' : 'dir');
    const before = fs.statSync(objPath(store, a), { bigint: true }).ino;
    const scratch = path.join(root, 'daemon-tmp');
    fs.mkdirSync(scratch);
    const res = await unlinkLfsObjects(slot, undefined, scratch);
    assert.equal(res.replaced, 0);
    assert.equal(fs.statSync(objPath(store, a), { bigint: true }).ino, before, 'the store keeps its own file');
    assert.equal(fs.statSync(objPath(store, a)).nlink, 2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
