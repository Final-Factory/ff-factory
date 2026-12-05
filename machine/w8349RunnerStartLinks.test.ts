// w8349: the runner start look (machine/runnerStart.ts writeOver) writes the standard start file (<host>/runner-start), the
// kept original of a logon entry (<root>/tmp/runner-start) and the entry itself through a temp beside each and a rename. A CI
// job of the same user can write each of those folders on every OS (and a fenced worker the ones inside the root), and a
// write at a planted junction or dangling file symlink makes the link's target (Windows: even an exclusive create, measured
// for w8299; POSIX: a plain write follows a dangling symlink). Before w8349 the temp was a fixed <file>.tmp, a name a job
// could plant such a link at. Each test plants links to a missing X at that old name or at the file's own name (raced
// after the remove of a temp whose rename failed), runs the daemon's own writer (fsStartIo), and checks X was never made. Pattern: machine/w8312WindowsSafeCreates.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureStartFile, fsStartIo, startFileOf, startFileText, writeOver, type StartIo } from './runnerStart.ts';

/** Whether this process may make a file symlink: always on POSIX; on Windows with Developer Mode or admin (the CI job can). */
function canSymlink(): boolean {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8349-probe-'));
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

type Kind = 'junction' | 'file';
const io: StartIo = fsStartIo;
const platform = process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';

/**
 * Plants a `kind` link to the missing `x` at `p`; whether it was planted. A Windows Dev Drive refuses a junction to a missing
 * target (ENOENT, measured on LothDesktop's V: for w8349): there it is made to x as a folder, which is then removed.
 */
function plant(kind: Kind, x: string, p: string): boolean {
  try {
    fs.symlinkSync(x, p, kind);
    return true;
  } catch (e) {
    if (kind !== 'junction' || (e as NodeJS.ErrnoException).code !== 'ENOENT' || fs.existsSync(x)) return false;
    try {
      fs.mkdirSync(x);
      try {
        fs.symlinkSync(x, p, kind);
        return true;
      } finally {
        fs.rmdirSync(x);
      }
    } catch {
      return false;
    }
  }
}

/** Runs fn with a link to x planted right after every unlink or rm (the race won every time): a write after a remove meets it. */
function plantingAfterRemoves<T>(kind: Kind, x: string, fn: () => T): T {
  const unlink = fs.unlinkSync;
  const rm = fs.rmSync;
  fs.unlinkSync = (p: fs.PathLike) => {
    try {
      unlink(p);
    } finally {
      plant(kind, x, String(p));
    }
  };
  fs.rmSync = (p: fs.PathLike, o?: fs.RmOptions) => {
    try {
      rm(p, o);
    } finally {
      plant(kind, x, String(p));
    }
  };
  try {
    return fn();
  } finally {
    fs.unlinkSync = unlink;
    fs.rmSync = rm;
  }
}

function tryCode(fn: () => unknown): string {
  try {
    const out = fn();
    return typeof out === 'string' ? out : 'nothing';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code ?? String(e);
  }
}

for (const kind of ['junction', 'file'] as Kind[]) {
  test(`w8349 ensureStartFile: a ${kind} to a missing X at the old fixed <file>.tmp makes no X; the start file is written`, kind === 'file' ? links : {}, async (t) => {
    const host = fs.mkdtempSync(path.join(os.tmpdir(), 'w8349-'));
    try {
      const x = path.join(host, 'X');
      const file = startFileOf(host, platform);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'old');
      assert.ok(plant(kind, x, `${file}.tmp`), 'the link at the old name was planted');
      const out = await ensureStartFile(host, platform, io);
      t.diagnostic(`${process.platform} ${kind} at ${path.basename(file)}.tmp: ${out}, X made: ${fs.existsSync(x)}`);
      assert.equal(fs.existsSync(x), false, `ensureStartFile made X through a ${kind} at ${path.basename(file)}.tmp`);
      assert.equal(out, 'written');
      assert.equal(fs.readFileSync(file, 'utf8'), startFileText(platform));
      // nothing of its own left beside it: only the start file and the planted link
      assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), [path.basename(file), `${path.basename(file)}.tmp`].sort());
    } finally {
      fs.rmSync(host, { recursive: true, force: true });
    }
  });

  test(`w8349 writeOver (the kept original and the logon entry): a ${kind} to a missing X at the old fixed <file>.tmp makes no X`, kind === 'file' ? links : {}, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8349-'));
    try {
      const x = path.join(dir, 'X');
      for (const exec of [false, true]) {
        const f = path.join(dir, `entry-${exec}.cmd`);
        fs.writeFileSync(f, 'old');
        assert.ok(plant(kind, x, `${f}.tmp`), 'the link at the old name was planted');
        const threw = tryCode(() => writeOver(io, f, 'new', exec && process.platform !== 'win32'));
        t.diagnostic(`${process.platform} ${kind}, exec ${exec}: threw ${threw}, X made: ${fs.existsSync(x)}`);
        assert.equal(fs.existsSync(x), false, `writeOver made X through a ${kind}`);
        assert.equal(threw, 'nothing');
        assert.equal(fs.readFileSync(f, 'utf8'), 'new');
      }
      // nothing of its own left: the two files and the two planted links
      assert.deepEqual(fs.readdirSync(dir).filter((n) => /\.[0-9a-f]{24}\.tmp$/.test(n)), [], 'no temp left');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`w8349 writeOver: a ${kind} to a missing X at the file's own name is replaced or refused, never followed`, kind === 'file' ? links : {}, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8349-'));
    try {
      const x = path.join(dir, 'X');
      const f = path.join(dir, 'start-runner.cmd');
      assert.ok(plant(kind, x, f), 'the link at the name was planted');
      const threw = plantingAfterRemoves(kind, x, () => tryCode(() => writeOver(io, f, 'new', false)));
      t.diagnostic(`${process.platform} ${kind} at the name: threw ${threw}, X made: ${fs.existsSync(x)}`);
      assert.equal(fs.existsSync(x), false, `writeOver made X through a ${kind} at its name`);
      if (threw === 'nothing') assert.equal(fs.readFileSync(f, 'utf8'), 'new', 'the link replaced by the file');
      // a refused rename (Windows: a file over a junction) removes the temp it made, so a plant lands, and still no X
      assert.deepEqual(fs.readdirSync(dir, { withFileTypes: true }).filter((n) => /\.[0-9a-f]{24}\.tmp$/.test(n.name) && n.isFile()).map((n) => n.name), [], 'no temp of its own left');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('w8349 fsStartIo.write: makes only a new file; at an existing name it refuses and leaves that file whole', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8349-'));
  try {
    const f = path.join(dir, 'a.tmp');
    fs.writeFileSync(f, 'theirs');
    assert.equal(tryCode(() => io.write(f, 'mine')), 'EEXIST');
    assert.equal(fs.readFileSync(f, 'utf8'), 'theirs');
    const g = path.join(dir, 'b.tmp');
    io.write(g, 'mine');
    assert.equal(fs.readFileSync(g, 'utf8'), 'mine');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w8349 writeOver: the temp is <file>.<24 hex>.tmp, new each time, and none is left after a write', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8349-'));
  try {
    const f = path.join(dir, 'start-runner.sh');
    const seen: string[] = [];
    const spy: StartIo = { ...io, write: (p, text) => (seen.push(p), io.write(p, text)) };
    writeOver(spy, f, 'one', false);
    writeOver(spy, f, 'two', false);
    assert.equal(seen.length, 2);
    for (const p of seen) assert.match(path.basename(p), /^start-runner\.sh\.[0-9a-f]{24}\.tmp$/);
    assert.notEqual(seen[0], seen[1]);
    assert.deepEqual(fs.readdirSync(dir), ['start-runner.sh']);
    assert.equal(fs.readFileSync(f, 'utf8'), 'two');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
