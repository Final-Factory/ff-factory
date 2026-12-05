// w8373: the runner start look writes the standard start file in <host>/runner-start and keeps a logon entry's original in
// <root>/tmp/runner-start. A same-user CI job can write both folders on every OS, and a fenced worker <root>/tmp on Windows
// (V:\ffw\tmp carries a Low no-write-up label on LothDesktop). w8349 made the file's own name safe (a random 'wx' temp), but a
// link or a junction planted at the FOLDER still took the writes elsewhere (its reviewer measured writeOver writing
// elsewhere/ffu-1.cmd.orig). Now both are read and written pinned (server/fsLink.ts ownFolderUnder and pinnedOps, w8312/w8340),
// so a link at either folder is refused. Each test plants a link at the folder to another folder E, runs the daemon's own io
// (fsStartIo), and checks nothing was written in E. Pattern: machine/w8349RunnerStartLinks.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunnerStart, ensureStartFile, fsStartIo, startFileOf, startFileText, type StartEntry } from './runnerStart.ts';
import type { PlacedRunner } from './runnerPlace.ts';

const platform = process.platform === 'win32' ? 'win32' : 'linux';

/** A new folder under the real temp folder (Windows: long names, so an entry's path passes the pointer's own-path check). */
function fresh(): string {
  return fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'w8373-'));
}

/** A junction on Windows, a folder symlink elsewhere ('junction' is a dir link on POSIX), from `at` to the existing `to`. */
function plantFolderLink(to: string, at: string): void {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(to, at, 'junction');
}

/** Removes `dir`, first taking away any link in it (so the rm never walks into its target). */
function clean(dir: string): void {
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || (process.platform === 'win32' && st.isDirectory() && fs.realpathSync.native(p).toLowerCase() !== path.join(fs.realpathSync.native(d), e.name).toLowerCase())) {
        try {
          fs.unlinkSync(p);
        } catch {
          fs.rmdirSync(p);
        }
      } else if (st.isDirectory()) walk(p);
    }
  };
  walk(dir);
  fs.rmSync(dir, { recursive: true, force: true });
}

test('w8373 ensureStartFile: a link at <host>/runner-start to another folder writes nothing there; the look fails instead', async () => {
  const top = fresh();
  try {
    const host = path.join(top, 'host');
    const e = path.join(top, 'E');
    fs.mkdirSync(host);
    fs.mkdirSync(e);
    const file = startFileOf(host, platform);
    plantFolderLink(e, path.dirname(file));
    const out = await ensureStartFile(host, platform, fsStartIo);
    const inE = fs.readdirSync(e);
    console.log(`${process.platform}: a link at ${path.basename(path.dirname(file))}: ${out}; in E: ${JSON.stringify(inE)}`);
    assert.deepEqual(inE, [], `ensureStartFile wrote ${inE.join(', ')} through the link at the folder`);
    assert.match(out, /^failed: /);
  } finally {
    clean(top);
  }
});

test('w8373 ensureStartFile: a real <host>/runner-start is written (made when missing), executable on POSIX', async () => {
  const host = fresh();
  try {
    const file = startFileOf(host, platform);
    assert.equal(await ensureStartFile(host, platform, fsStartIo), 'written');
    assert.equal(fs.readFileSync(file, 'utf8'), startFileText(platform));
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o755);
    assert.equal(await ensureStartFile(host, platform, fsStartIo), 'same');
    if (process.platform !== 'win32') {
      // the execute bit lost: written again (never chmod by path), then the same
      fs.chmodSync(file, 0o644);
      assert.equal(await ensureStartFile(host, platform, fsStartIo), 'written');
      assert.equal(fs.statSync(file).mode & 0o777, 0o755);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)], 'no temp left');
  } finally {
    clean(host);
  }
});

/** A RunnerStart (enforce) with one ffu runner whose logon entry runs it directly, on the real file system. */
function look(root: string) {
  const r: PlacedRunner = { name: 'ffu-x', root: path.join(root, 'ffu-runners', 'ffu-x') };
  const entryDir = path.join(root, 'startup');
  fs.mkdirSync(entryDir, { recursive: true });
  const file = path.join(entryDir, platform === 'win32' ? 'ffu-x.cmd' : 'ffu-x.service');
  const direct = platform === 'win32' ? `@start "" /d "${r.root}" conhost.exe --headless cmd.exe /c "${r.root}\\run.cmd"\r\n` : `[Service]\nExecStart=${r.root}/run.sh\nRestart=always\n`;
  fs.writeFileSync(file, direct);
  const lines: string[] = [];
  const rs = new RunnerStart({
    platform,
    host: () => root,
    owned: () => true,
    runners: async () => [r],
    entry: (): StartEntry => ({ file, text: fs.readFileSync(file, 'utf8') }),
    idle: async () => true,
    keepDir: path.join(root, 'tmp', 'runner-start'),
    keepRoot: root,
    io: fsStartIo,
    log: (l) => void lines.push(l),
    mode: () => 'enforce',
  } as ConstructorParameters<typeof RunnerStart>[0]);
  return { rs, file, direct, lines };
}

test('w8373 RunnerStart: a link at <root>/tmp/runner-start to another folder gets no kept original; the entry is left as it was', async () => {
  const top = fresh();
  try {
    const root = path.join(top, 'root');
    const e = path.join(top, 'E');
    fs.mkdirSync(root);
    fs.mkdirSync(e);
    plantFolderLink(e, path.join(root, 'tmp', 'runner-start'));
    const t = look(root);
    await t.rs.tick();
    const inE = fs.readdirSync(e);
    console.log(`${process.platform}: a link at tmp/runner-start: in E: ${JSON.stringify(inE)}; said: ${t.lines.filter((l) => /ffu-x/.test(l)).join(' / ')}`);
    assert.deepEqual(inE, [], `the look kept ${inE.join(', ')} through the link at the folder`);
    assert.equal(fs.readFileSync(t.file, 'utf8'), t.direct, 'the entry is not rewritten without its original kept');
    assert.ok(t.lines.some((l) => l.includes('pointing it at the standard file failed')), 'the failure is said');
  } finally {
    clean(top);
  }
});

test('w8373 RunnerStart: with real folders the original is kept and the entry pointed (made when missing)', async () => {
  const root = fresh();
  try {
    const t = look(root);
    await t.rs.tick();
    const kept = path.join(root, 'tmp', 'runner-start', `${path.basename(t.file)}.orig`);
    assert.equal(fs.readFileSync(kept, 'utf8'), t.direct);
    assert.notEqual(fs.readFileSync(t.file, 'utf8'), t.direct, 'the entry was pointed at the standard file');
    assert.ok(t.lines.some((l) => l.includes('pointed its logon entry')));
    assert.deepEqual(fs.readdirSync(path.dirname(kept)), [path.basename(kept)], 'no temp left');
  } finally {
    clean(root);
  }
});

/** Whether this process may make a file symlink: always on POSIX; on Windows with Developer Mode or admin (the CI job can). */
function canSymlink(): boolean {
  const dir = fresh();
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

test('w8373 ensureStartFile: a file symlink at the start file\'s own name is never read through; it is replaced by the file', { skip: canSymlink() ? false : 'no file symlinks here (Windows without Developer Mode or admin)' }, async () => {
  const top = fresh();
  try {
    const host = path.join(top, 'host');
    const file = startFileOf(host, platform);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // the link leads to a file with the right text: a read through it would say 'same' and leave the link standing
    const other = path.join(top, 'other');
    fs.writeFileSync(other, startFileText(platform), { mode: 0o755 });
    fs.symlinkSync(other, file, 'file');
    assert.equal(await ensureStartFile(host, platform, fsStartIo), 'written');
    assert.equal(fs.lstatSync(file).isSymbolicLink(), false, 'the link was replaced by a file of its own');
    assert.equal(fs.readFileSync(file, 'utf8'), startFileText(platform));
    assert.equal(fs.readFileSync(other, 'utf8'), startFileText(platform), 'the link\'s target is untouched');
  } finally {
    clean(top);
  }
});

test('w8373 RunnerStart: an entry changed while its original is kept is left as it was (read again after the keep)', async () => {
  const root = fresh();
  try {
    const t = look(root);
    const io = (t.rs as unknown as { d: { io: typeof fsStartIo } }).d;
    const edited = `${t.direct}rem edited meanwhile\r\n`;
    io.io = {
      ...fsStartIo,
      writeIn: async (r, folder, name, text, exec) => {
        await fsStartIo.writeIn!(r, folder, name, text, exec);
        if (name.endsWith('.orig')) fs.writeFileSync(t.file, edited);
      },
    };
    await t.rs.tick();
    assert.equal(fs.readFileSync(t.file, 'utf8'), edited, 'the change made meanwhile is not undone');
    assert.ok(t.lines.some((l) => l.includes('changed while this look ran')));
  } finally {
    clean(root);
  }
});
