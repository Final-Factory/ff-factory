// w8241 (w8106 follow-up): the daemon's other readers of a runner's `.runner` read it as a regular file only. A job can write
// the runner's folder; a FIFO planted at `.runner` must be refused without the daemon waiting on it, and a link to another file
// must not be followed. Each read runs in a child with a time limit, so a reader that blocks fails the test instead of hanging it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readText } from './hookRefresh.ts';
import { runsAs } from './runnerAdopt.ts';

const posix = { skip: process.platform === 'win32' ? 'Windows has no FIFOs' : false };

/** Whether this process may make a file symlink: always on POSIX; on Windows with Developer Mode or admin (the CI job can). */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8241-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'a'), '');
    fs.symlinkSync(path.join(dir, 'a'), path.join(dir, 'b'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const links = { skip: canSymlink() ? false : 'no file symlinks here (Windows without Developer Mode or admin)' };
const NAME = 'ffu-w8241-1';
const registration = `﻿${JSON.stringify({ agentId: 7, agentName: NAME, workFolder: '_work' })}`;
/** A valid registration padded past 64 KB with whitespace JSON.parse accepts: only the size cap refuses it. */
const padded = registration + ' '.repeat(65 * 1024);

function mkfifo(p: string): void {
  const r = spawnSync('mkfifo', [p]);
  assert.equal(r.status, 0, `mkfifo ${p}: ${String(r.stderr)}`);
}

/** Runs `expr` (with `m` the module at `rel`) in a child node and answers what it printed; fails when the child takes over 10 s. */
function inChild(rel: string, expr: string, arg: string): string {
  const url = pathToFileURL(path.join(import.meta.dirname, rel)).href;
  const code = `import(${JSON.stringify(url)}).then((m) => { let out; try { out = JSON.stringify(${expr}); } catch (e) { out = 'threw: ' + e.message; } process.stdout.write(String(out)); process.exit(0); });`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code, arg], { timeout: 10_000, encoding: 'utf8' });
  assert.equal(r.error, undefined, `the read did not finish within 10 s (it waited on the FIFO): ${String(r.error)}`);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

function planted(): { root: string; target: string; done: () => void } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'w8241-'));
  const root = path.join(base, 'runner');
  fs.mkdirSync(root);
  const target = path.join(base, 'elsewhere.json');
  fs.writeFileSync(target, registration);
  return { root, target, done: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('hookRefresh readText: a FIFO at .runner is refused without waiting on it', posix, () => {
  const t = planted();
  try {
    mkfifo(path.join(t.root, '.runner'));
    const out = inChild('hookRefresh.ts', 'm.readText(process.argv[1])', path.join(t.root, '.runner'));
    assert.match(out, /^threw: /);
    assert.throws(() => readText(path.join(t.root, '.runner')));
  } finally {
    t.done();
  }
});

test('hookRefresh readText: a link at .runner to another file is refused, a regular one read, a missing one undefined', links, () => {
  const t = planted();
  try {
    const file = path.join(t.root, '.runner');
    assert.equal(readText(file), undefined);
    fs.symlinkSync(t.target, file, 'file');
    assert.throws(() => readText(file), /link/);
    fs.rmSync(file);
    fs.writeFileSync(file, registration);
    assert.equal(readText(file), registration);
  } finally {
    t.done();
  }
});

test('runnerAdopt runsAs: a FIFO at .runner answers false without waiting on it', posix, () => {
  const t = planted();
  try {
    mkfifo(path.join(t.root, '.runner'));
    assert.equal(inChild('runnerAdopt.ts', `m.runsAs(process.argv[1], ${JSON.stringify(NAME)})`, t.root), 'false');
    assert.equal(runsAs(t.root, NAME), false);
  } finally {
    t.done();
  }
});

test('runnerAdopt runsAs: a link at .runner to a registration naming <name> is not followed; the same file in place is', links, () => {
  const t = planted();
  try {
    const file = path.join(t.root, '.runner');
    fs.symlinkSync(t.target, file, 'file');
    assert.equal(runsAs(t.root, NAME), false);
    fs.rmSync(file);
    fs.writeFileSync(file, registration);
    assert.equal(runsAs(t.root, NAME), true);
  } finally {
    t.done();
  }
});

// Runs on every OS (listed in .github/windows-tests.txt, with the link tests above): the readers' ordinary path through
// readRegularFile on Windows, where open has neither O_NONBLOCK nor O_NOFOLLOW and the lstat and fstat checks stand alone, a
// registration past the 64 KB cap, and a junction planted at .runner.
test('both readers on every OS: a registration with a BOM reads, a missing one is none, a junction (a folder link) at .runner is refused', () => {
  const t = planted();
  try {
    const file = path.join(t.root, '.runner');
    assert.equal(readText(file), undefined);
    assert.equal(runsAs(t.root, NAME), false);
    fs.writeFileSync(file, registration);
    assert.equal(readText(file), registration);
    assert.equal(runsAs(t.root, NAME), true);
    assert.equal(JSON.parse(padded.slice(1)).agentName, NAME, 'the padded registration is valid JSON');
    fs.writeFileSync(file, padded);
    assert.equal(runsAs(t.root, NAME), false, 'over 64 KB is no registration');
    fs.rmSync(file);
    const folder = path.join(path.dirname(t.root), 'folder');
    fs.mkdirSync(folder);
    fs.symlinkSync(folder, file, 'junction');
    assert.throws(() => readText(file), /link|junction|not a regular file/);
    assert.equal(runsAs(t.root, NAME), false);
  } finally {
    t.done();
  }
});
