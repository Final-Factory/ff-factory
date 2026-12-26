// The start-up scrub's thread (w5613): it walks the data folder, reads, unzips, masks and zips each file and writes the
// masked copy beside it, so none of that holds the portal's event loop (a 10 s block over one big transcript after w5526's
// scrub version 3, measured on the portal 2026-11-25). The portal's own thread only swaps a masked copy in
// (server/scrubSecrets.ts commitScrubbed), in one turn, so nothing it appends to a file meanwhile is lost.
//
// w11540: a transcript is read, masked and written a few lines at a time (one 500 MB file whole took over 1 GB), and each
// finished file is noted in SCRUB_PROGRESS, so a scan killed midway goes on where it stopped at the next start.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { parentPort, workerData } from 'node:worker_threads';
import { filePieces, lineBlocks } from './filePieces.ts';
import { registerSecretValues } from './secrets.ts';
import {
  MAX_BYTES,
  SCRUB_PROGRESS,
  SCRUB_VERSION,
  emptyReport,
  isJsonLines,
  redactFileText,
  scrubFiles,
  scrubTmp,
  type ScrubCommit,
  type ScrubReply,
  type ScrubStart,
} from './scrubSecrets.ts';

/** A file the portal rewrote while it was masked is read again, this many times, before it is named as not scrubbed. */
const TRIES = 3;

const port = parentPort!;
const { dataDir, values, fresh } = workerData as { dataDir: string; values: string[]; fresh: boolean };
// the vault's values, as the portal knows them now: the masks come out the same as on its own thread
registerSecretValues(values);

const reply = () => new Promise<ScrubReply>((resolve) => port.once('message', resolve));

/** The first `st.size` bytes of `file` with its secrets masked, written to `tmp` when it held any. How many it held, and its stat at the read. */
async function maskFile(file: string, tmp: string): Promise<{ n: number; st: fs.Stats }> {
  const name = path.basename(file);
  const gz = /\.gz$/i.test(file);
  // Held open to the end, so its inode number is not given to another file: the swap tells a replaced file by it.
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd);
    const o = { mode: st.mode & 0o777 };
    const pieces = () => filePieces(file, { gz, end: st.size });
    let n = 0;
    if (isJsonLines(name)) {
      // Most files hold none: the first pass only looks, and stops at the first one.
      for await (const b of lineBlocks(pieces())) if ((n = redactFileText(name, b.toString('utf8')).n)) break;
      if (!n) return { n, st };
      n = 0;
      const masked = async function* () {
        for await (const b of lineBlocks(pieces())) {
          const r = redactFileText(name, b.toString('utf8'));
          n += r.n;
          yield r.n ? Buffer.from(r.text) : b;
        }
      };
      const out = fs.createWriteStream(tmp, o);
      if (gz) await pipeline(Readable.from(masked()), zlib.createGzip(), out);
      else await pipeline(Readable.from(masked()), out);
    } else {
      // JSON is masked as one value, and a key block in a log spans lines.
      const all: Buffer[] = [];
      for await (const p of pieces()) all.push(p);
      const r = redactFileText(name, Buffer.concat(all.splice(0)).toString('utf8'));
      n = r.n;
      if (!n) return { n, st };
      fs.writeFileSync(tmp, gz ? zlib.gzipSync(r.text) : r.text, o);
    }
    if (process.getuid?.() === 0) fs.chownSync(tmp, st.uid, st.gid);
    return { n, st };
  } finally {
    fs.closeSync(fd);
  }
}

/** A file as it was left: changed in any way since, it is scanned again. */
const stamp = (st: fs.Stats) => `${st.ino} ${st.size} ${st.mtimeMs}`;

/** The files an earlier start finished: each with its stamp and how many were masked in it. */
function earlier(progress: string): Map<string, { was: string; n: number }> {
  const done = new Map<string, { was: string; n: number }>();
  try {
    const [head, ...lines] = fs.readFileSync(progress, 'utf8').split('\n');
    if (fresh || (JSON.parse(head) as { version?: number }).version !== SCRUB_VERSION) throw new Error('another scan');
    for (const l of lines) {
      try {
        const [file, was, n] = JSON.parse(l) as [string, string, number];
        done.set(file, { was, n });
      } catch {
        // the line a kill cut short: that file is scanned again
      }
    }
    fs.appendFileSync(progress, '\n');
  } catch {
    fs.writeFileSync(progress, JSON.stringify({ version: SCRUB_VERSION }) + '\n', { mode: 0o600 });
  }
  return done;
}

/** Masked copies a killed scan left behind. One of a process that still runs (`fffctl scrub-secrets`) stays. */
function dropLeftovers(files: readonly string[]) {
  for (const dir of new Set(files.map((f) => path.dirname(f)))) {
    for (const name of fs.readdirSync(dir)) {
      const pid = Number(/\.scrub-(\d+)\.tmp$/.exec(name)?.[1]);
      if (!pid) continue;
      try {
        if (pid !== process.pid) process.kill(pid, 0);
        else fs.rmSync(path.join(dir, name), { force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ESRCH') fs.rmSync(path.join(dir, name), { force: true });
      }
    }
  }
}

async function run() {
  const report = emptyReport();
  const progress = path.join(dataDir, SCRUB_PROGRESS);
  const files = scrubFiles([dataDir]);
  dropLeftovers(files);
  const done = earlier(progress);
  const start: ScrubStart = { files: files.length, bytes: 0, largest: 0, done: 0 };
  const todo: string[] = [];
  for (const file of files) {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st) continue;
    start.bytes += st.size;
    start.largest = Math.max(start.largest, st.size);
    const d = done.get(path.relative(dataDir, file));
    if (d && d.was === stamp(st)) {
      start.done++;
      report.total += d.n;
    } else todo.push(file);
  }
  report.resumed = start.done;
  port.postMessage({ start });
  for (const file of todo) {
    const tmp = scrubTmp(file);
    try {
      if (fs.statSync(file).size > MAX_BYTES && !isJsonLines(path.basename(file))) {
        report.skipped.push(file);
        continue;
      }
      report.scanned++;
      let settled = false;
      for (let i = 0; i < TRIES && !settled; i++) {
        const { n, st } = await maskFile(file, tmp);
        let left: fs.Stats | undefined = st;
        let masked = 0;
        if (n) {
          const ask: ScrubCommit = { file, tmp, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, n, gz: /\.gz$/i.test(file) };
          port.postMessage({ commit: ask });
          const r = await reply();
          if ('error' in r) throw Object.assign(new Error('commit'), { code: r.error });
          if ('changed' in r) continue;
          if ('ok' in r) {
            masked = r.ok;
            report.files.push({ file, count: masked });
            report.total += masked;
            left = fs.statSync(file, { throwIfNoEntry: false });
          } else left = undefined; // deleted meanwhile
        }
        settled = true;
        if (left) fs.appendFileSync(progress, JSON.stringify([path.relative(dataDir, file), stamp(left), masked]) + '\n');
      }
      if (!settled) report.errors.push({ file, error: 'changed while it was scrubbed' });
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      // the message names the file and the system call, never its content
      report.errors.push({ file, error: (e as NodeJS.ErrnoException).code ?? (e as Error).name });
    }
  }
  port.postMessage({ done: report });
}

void run();
