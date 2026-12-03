import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bridgeInfo, bridgeUpSince, readCappedAsync, readCappedSync, readStatusText, readStatusTextAsync, statusDirSandbox, statusTrusted } from './unityHang.ts';
import { readStatusFiles, readStatusFilesAsync } from './unityMcp.ts';

// w7451 (review w7444 of ff-factory#1816): the daemon's bridge status readers read only plain files, and a sandbox's own
// editor home (`<root>/home/editors/<sandbox>/.unity-mcp`, w5616) speaks only for that sandbox's project.

const tmp = (t: { after: (fn: () => void) => void }) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w7451-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
const status = (dir: string, name: string, project: string, port: number, atMs = Date.now()) => {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `unity-mcp-status-${name}.json`);
  fs.writeFileSync(f, JSON.stringify({ project_path: path.join(project, 'Assets'), unity_port: port, reloading: false }));
  fs.utimesSync(f, atMs / 1000, atMs / 1000);
  return f;
};

const HANG = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'unityHang.ts')).href;
const MCP = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'unityMcp.ts')).href;

test('w7451: a FIFO planted under a status file name is skipped at once by every reader, sync and async', { skip: process.platform === 'win32' && 'no FIFO can be made in a folder on Windows' }, (t) => {
  const dir = path.join(tmp(t), '.unity-mcp');
  const project = path.join(dir, '..', 'sandboxes', 'slot2');
  status(dir, 'real', project, 6401, Date.now() - 1000);
  const made = spawnSync('mkfifo', [path.join(dir, 'unity-mcp-status-x.json')]);
  if (made.status !== 0) return t.skip(`mkfifo failed here: ${made.stderr}`);
  // The reads run in a child with a deadline: the old readFileSync blocked until a writer came (w7444: 8 s, cut by an alarm),
  // and a hang in this process would hang the whole test run instead of failing it.
  const script = `
    const { bridgeInfo, bridgeUpSince, readStatusText } = await import(${JSON.stringify(HANG)});
    const { readStatusFiles, readStatusFilesAsync } = await import(${JSON.stringify(MCP)});
    const [dir, project] = process.argv.slice(-2);
    const t0 = Date.now();
    const out = {
      info: bridgeInfo(project, [dir]),
      up: bridgeUpSince(project, Date.now() - 60000, [dir]),
      fifo: readStatusText(dir + '/unity-mcp-status-x.json') === undefined,
      sync: readStatusFiles(dir).map((f) => f.name),
      async: (await readStatusFilesAsync(dir)).map((f) => f.name),
    };
    out.ms = Date.now() - t0;
    console.log(JSON.stringify(out));`;
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script, dir, project], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.signal, null, `the reads hung on the FIFO (killed by the deadline): ${r.stderr}`);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split('\n').pop()!) as { info: { port?: number }; up: boolean; fifo: boolean; sync: string[]; async: string[]; ms: number };
  assert.deepEqual(out.info, { port: 6401, reloading: false }, 'the real file still answers');
  assert.equal(out.up, true);
  assert.equal(out.fifo, true, 'the FIFO itself reads as nothing');
  assert.deepEqual(out.sync, ['unity-mcp-status-real.json']);
  assert.deepEqual(out.async, ['unity-mcp-status-real.json']);
  assert.ok(out.ms < 2000, `read in ${out.ms} ms`);
});

test('w7451: a link at a status name, a folder there and a file over 1 MB are not read; a plain file with a byte order mark is', { skip: process.platform === 'win32' && 'a file symlink needs a privilege the run lacks' }, (t) => {
  const root = tmp(t);
  const dir = path.join(root, '.unity-mcp');
  const project = path.join(root, 'sandboxes', 'slot2');
  const real = status(path.join(root, 'elsewhere'), 'a', project, 6402);
  fs.mkdirSync(dir);
  fs.symlinkSync(real, path.join(dir, 'unity-mcp-status-link.json'));
  fs.mkdirSync(path.join(dir, 'unity-mcp-status-folder.json'));
  fs.writeFileSync(path.join(dir, 'unity-mcp-status-big.json'), JSON.stringify({ project_path: project, unity_port: 6403, pad: 'x'.repeat(1 << 20) }));
  assert.equal(readStatusText(path.join(dir, 'unity-mcp-status-link.json')), undefined);
  assert.deepEqual(bridgeInfo(project, [dir]), {}, 'neither the link, the folder nor the big file answers');
  fs.writeFileSync(path.join(dir, 'unity-mcp-status-bom.json'), '﻿' + JSON.stringify({ project_path: project, unity_port: 6404 }));
  assert.equal(bridgeInfo(project, [dir]).port, 6404);
  assert.deepEqual(readStatusFiles(dir).map((f) => f.name), ['unity-mcp-status-bom.json']);
});

test('w7451: statusDirSandbox names the sandbox of <root>/home/editors/<sandbox>/.unity-mcp only', () => {
  const root = path.resolve(os.tmpdir(), 'ffw');
  assert.equal(statusDirSandbox(path.join(root, 'home', 'editors', 'slot3', '.unity-mcp')), 'slot3');
  assert.equal(statusDirSandbox(path.join(root, 'home', '.unity-mcp')), undefined, 'the shared folder');
  assert.equal(statusDirSandbox(path.join(os.homedir(), '.unity-mcp')), undefined, 'the person\'s');
  assert.equal(statusDirSandbox(path.join(root, 'home', 'editors', 'slot3')), undefined);
  assert.equal(statusDirSandbox(path.join(root, 'other', 'editors', 'slot3', '.unity-mcp')), undefined);
  assert.equal(statusTrusted(path.join(root, 'home', 'editors', 'slot3', '.unity-mcp'), path.join(root, 'sandboxes', 'Slot3', 'Assets')), true);
  assert.equal(statusTrusted(path.join(root, 'home', 'editors', 'slot3', '.unity-mcp'), path.join(root, 'sandboxes', 'slot2')), false);
  assert.equal(statusTrusted(path.join(root, 'home', 'editors', 'slot3', '.unity-mcp'), path.join(root, 'sandboxes', 'slot3_clone_0')), false);
  assert.equal(statusTrusted(path.join(root, 'home', '.unity-mcp'), path.join(root, 'sandboxes', 'slot2')), true);
});

test('w7451: a status file in slot A\'s own folder naming slot B\'s project is ignored by every reader; A\'s own still answers', async (t) => {
  const root = tmp(t);
  const shared = path.join(root, 'home', '.unity-mcp');
  const slotA = path.join(root, 'home', 'editors', 'slotA', '.unity-mcp');
  const slotB = path.join(root, 'home', 'editors', 'slotB', '.unity-mcp');
  const projA = path.join(root, 'sandboxes', 'slotA');
  const projB = path.join(root, 'sandboxes', 'slotB');
  const now = Date.now();
  status(slotB, 'b', projB, 6402, now - 60_000); // B's editor, writing its own folder
  status(shared, 'old', projB, 6400, now - 120_000); // and an older file of B's in the shared folder
  status(slotA, 'a', projA, 6401, now);
  status(slotA, 'planted', projB, 6666, now); // A's worker plants a newer file naming B's project
  const dirs = [shared, slotA, slotB];
  assert.equal(bridgeInfo(projB, dirs).port, 6402, 'B is still found at its own port, not the planted one');
  assert.equal(bridgeInfo(projB, [shared, slotA]).port, 6400, 'with B\'s folder unread, the shared file answers, never the plant');
  assert.equal(bridgeInfo(projA, dirs).port, 6401, 'A\'s own file answers for A');
  assert.equal(bridgeUpSince(projB, now - 30_000, [shared, slotA]), false, 'the plant does not make B look up');
  assert.equal(bridgeUpSince(projA, now - 30_000, dirs), true);
  const names = (fs: { name: string }[]) => fs.map((f) => f.name).sort();
  assert.deepEqual(names(readStatusFiles(dirs)), ['unity-mcp-status-a.json', 'unity-mcp-status-b.json', 'unity-mcp-status-old.json']);
  assert.deepEqual(names(await readStatusFilesAsync(dirs)), ['unity-mcp-status-a.json', 'unity-mcp-status-b.json', 'unity-mcp-status-old.json']);
});

test('w5616 (w7453 P3): the cap is on the bytes read, so a file that grows past it after the size check is refused, sync and async', async (t) => {
  const root = tmp(t);
  const file = path.join(root, 'unity-mcp-status-grow.json');
  const capSync = (max: number) => {
    const fd = fs.openSync(file, 'r');
    try {
      return readCappedSync(fd, max);
    } finally {
      fs.closeSync(fd);
    }
  };
  fs.writeFileSync(file, 'x'.repeat(10));
  assert.equal(capSync(15), 'x'.repeat(10), 'under the cap: read whole');
  // The race the review named: opened and checked at 10 bytes, then a worker appends before the read.
  const fd = fs.openSync(file, 'r');
  const fh = await fs.promises.open(file, 'r');
  try {
    assert.equal(fs.fstatSync(fd).size, 10, 'small at the check');
    assert.equal((await fh.stat()).size, 10);
    fs.appendFileSync(file, 'y'.repeat(10));
    assert.equal(readCappedSync(fd, 15), undefined, 'grown past the cap after the check: refused (sync)');
    assert.equal(await readCappedAsync(fh, 15), undefined, 'and async');
  } finally {
    fs.closeSync(fd);
    await fh.close();
  }
  assert.equal(capSync(20), 'x'.repeat(10) + 'y'.repeat(10), 'exactly the cap: read whole');
  assert.equal(capSync(19), undefined, 'one byte over: refused');
});

test('w5616 (w7671 P3): readStatusText and readStatusTextAsync use the capped read, so a file that grows past 1 MB after their size check is refused', async (t) => {
  const root = tmp(t);
  const file = path.join(root, 'unity-mcp-status-grow.json');
  const body = JSON.stringify({ project_path: '/p/Assets', unity_port: 1 });
  const grow = () => fs.appendFileSync(file, ' '.repeat(1024 * 1024 + 10));
  fs.writeFileSync(file, '﻿' + body);
  assert.equal(readStatusText(file)?.text, body, 'a small file is read whole, its byte order mark stripped');
  assert.equal((await readStatusTextAsync(file))?.text, body);
  // Grow the file right after the reader's own size check, as a worker appending to it would.
  const fstatSync = fs.fstatSync;
  t.after(() => { fs.fstatSync = fstatSync; });
  fs.fstatSync = ((fd: number, ...rest: unknown[]) => {
    const st = (fstatSync as (...a: unknown[]) => fs.Stats)(fd, ...rest);
    grow();
    return st;
  }) as typeof fs.fstatSync;
  assert.equal(readStatusText(file), undefined, 'grown past 1 MB after the check: refused (sync)');
  fs.fstatSync = fstatSync;
  fs.writeFileSync(file, body);
  const open = fs.promises.open;
  t.after(() => { fs.promises.open = open; });
  fs.promises.open = (async (...a: Parameters<typeof open>) => {
    const fh = await open(...a);
    const stat = fh.stat.bind(fh);
    fh.stat = (async (...s: unknown[]) => {
      const st = await (stat as (...x: unknown[]) => Promise<fs.Stats>)(...s);
      grow();
      return st;
    }) as typeof fh.stat;
    return fh;
  }) as typeof open;
  assert.equal(await readStatusTextAsync(file), undefined, 'and async');
});
