import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bringMovedNotes } from './movedNotes.ts';

test("w11545: a moved standing agent's notes come from the main daemon's folder once, and nothing is written over", () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-moved-notes-'));
  try {
    const main = path.join(base, 'daemon');
    const child = path.join(base, 'projects', 'final-factory');
    const old = path.join(main, 'agents', 'sentry');
    const now = path.join(child, 'agents', 'sentry');
    fs.mkdirSync(path.join(old, 'clone'), { recursive: true });
    fs.writeFileSync(path.join(old, 'NOTES.md'), 'what I know');
    fs.writeFileSync(path.join(old, 'big.log'), Buffer.alloc(1024 * 1024 + 1));
    if (process.platform !== 'win32') fs.symlinkSync(path.join(base, 'secret'), path.join(old, 'link'));

    assert.equal(bringMovedNotes(now, child, undefined), undefined, 'the main daemon itself');
    assert.equal(bringMovedNotes(path.join(base, 'elsewhere', 'sentry'), child, main), undefined, 'only this daemon\'s agents folder');
    assert.equal(bringMovedNotes(path.join(child, 'agents', 'new'), child, main), undefined, 'an agent made here');
    assert.equal(fs.existsSync(child), false, 'and nothing was made');

    const r = bringMovedNotes(now, child, main);
    assert.deepEqual(r?.copied, ['NOTES.md']);
    assert.deepEqual(r?.left.sort(), ['big.log', 'clone', ...(process.platform === 'win32' ? [] : ['link'])]);
    assert.deepEqual(fs.readdirSync(path.join(child, 'agents')), ['sentry'], 'no half copy left');
    assert.equal(fs.readFileSync(path.join(now, 'NOTES.md'), 'utf8'), 'what I know');
    assert.equal(fs.existsSync(path.join(old, 'big.log')), true, 'the old folder stays');

    fs.writeFileSync(path.join(now, 'NOTES.md'), 'newer');
    fs.writeFileSync(path.join(old, 'later.md'), 'x');
    assert.equal(bringMovedNotes(now, child, main), undefined, 'it has run here');
    assert.equal(fs.readFileSync(path.join(now, 'NOTES.md'), 'utf8'), 'newer');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
