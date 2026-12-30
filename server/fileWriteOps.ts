// The file writes the write lane runs (w11167, server/writeLane.ts): plain synchronous steps, each whole before the next starts.
// They run in the write thread (server/fileWriteThread.ts), and on the main thread only when that thread cannot be started.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { commitDurable, fsyncDir, replaceDurable, retrySync, type DurableOptions } from './durable.ts';
import { appendThrottleLog } from './throttleLog.ts';
import { appendUsageSample } from './usageHistoryStore.ts';
import type { ProcessThrottleEvent } from '../shared/processThrottle.ts';
import type { UsageSample } from '../shared/usageHistory.ts';

/** Pieces of a snapshot being written: its temp file, open until its commit or drop. */
const open = new Map<string, number>();

function closePieces(tmp: string) {
  const fd = open.get(tmp);
  if (fd === undefined) return false;
  open.delete(tmp);
  fs.closeSync(fd);
  return true;
}

/** How many of the last bytes of the file are the first bytes of `data`: what a lost thread had appended of it. */
function alreadyThere(file: string, data: Buffer): number {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw e;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const end = Buffer.alloc(Math.min(size, data.length));
    let got = 0;
    while (got < end.length) {
      const n = fs.readSync(fd, end, got, end.length - got, size - end.length + got);
      if (n <= 0) break;
      got += n;
    }
    return overlap(end.subarray(0, got), data);
  } finally {
    fs.closeSync(fd);
  }
}

/** The longest k where `end` ends with the first k bytes of `data`. */
export function overlap(end: Buffer, data: Buffer): number {
  for (let k = Math.min(end.length, data.length); k > 0; k--) {
    if (end[end.length - 1] === data[k - 1] && end[end.length - k] === data[0] && end.compare(data, 0, k, end.length - k) === 0) return k;
  }
  return 0;
}

function lastByte(file: string): number | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (!size) return undefined;
    const b = Buffer.alloc(1);
    fs.readSync(fd, b, 0, 1, size - 1);
    return b[0];
  } finally {
    fs.closeSync(fd);
  }
}

/** The one folder a file goes in, never its parents: a data folder that is gone (a test's) must not come back for a late write. */
function makeLeaf(dir: string) {
  try {
    fs.mkdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
}

function append(file: string, data: string, redo: boolean) {
  if (!fs.existsSync(file) && fs.existsSync(`${file}.gz`)) {
    replaceDurable(file, zlib.gunzipSync(fs.readFileSync(`${file}.gz`)), { generations: 0 });
    fs.rmSync(`${file}.gz`, { force: true });
    fs.rmSync(`${file}.gz.tail`, { force: true });
  }
  if (!fs.existsSync(path.dirname(file))) makeLeaf(path.dirname(file));
  if (redo) {
    const bytes = Buffer.from(data);
    const k = alreadyThere(file, bytes);
    if (k) return void (k < bytes.length && fs.appendFileSync(file, bytes.subarray(k)));
  }
  const last = lastByte(file);
  fs.appendFileSync(file, last === undefined || last === 0x0a ? data : `\n${data}`);
}

/** `force` passes over ENOENT only: below a path that is a file, POSIX says ENOTDIR where Windows says ENOENT (w11315). */
function removeFile(file: string) {
  try {
    fs.rmSync(file, { force: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOTDIR') throw e;
  }
}

const AMEND_CHUNK = 1024 * 1024;

/**
 * w11850: locate the byte range [start, end) of one JSONL transcript line matching `seq` (or `sentAs === seq` when `sent`
 * is true, falling back to `seq`) by scanning backwards in fixed chunks. Peak memory stays ~1 MB even on gigabyte
 * coordinator transcripts (never loads the file into a single V8 string or parses unrelated lines).
 */
export function findLineRangeInFd(fd: number, size: number, seq: number, sent: boolean): { start: number; end: number } | undefined {
  const needle = Buffer.from(String(seq));
  let fallback: { start: number; end: number } | undefined;
  let pos = size;
  let carry = Buffer.alloc(0);
  while (pos > 0) {
    const from = Math.max(0, pos - AMEND_CHUNK);
    const part = Buffer.alloc(pos - from);
    let got = 0;
    while (got < part.length) {
      const n = fs.readSync(fd, part, got, part.length - got, from + got); // sync-ok: write thread (or Store.amend tail scan)
      if (n <= 0) break;
      got += n;
    }
    const chunk = got === part.length ? part : part.subarray(0, got);
    const buf = carry.length ? Buffer.concat([chunk, carry]) : chunk;
    let scanStart = 0;
    let nextCarry = Buffer.alloc(0);
    if (from > 0) {
      const firstNl = buf.indexOf(0x0a);
      if (firstNl < 0) {
        carry = buf;
        pos = from;
        continue;
      }
      scanStart = firstNl + 1;
      nextCarry = buf.subarray(0, scanStart);
    }
    let lineEnd = buf.length;
    while (lineEnd > scanStart) {
      const contentEnd = buf[lineEnd - 1] === 0x0a ? lineEnd - 1 : lineEnd;
      const prevNl = contentEnd > scanStart ? buf.lastIndexOf(0x0a, contentEnd - 1) : -1;
      const lineStart = prevNl >= scanStart ? prevNl + 1 : scanStart;
      if (contentEnd > lineStart) {
        const slice = buf.subarray(lineStart, contentEnd);
        if (slice.includes(needle)) {
          try {
            const obj = JSON.parse(slice.toString('utf8').replace(/^\0+/, '')) as { seq?: number; sentAs?: number };
            if (sent && obj.sentAs === seq) return { start: from + lineStart, end: from + lineEnd };
            if (obj.seq === seq) {
              if (!sent) return { start: from + lineStart, end: from + lineEnd };
              fallback = { start: from + lineStart, end: from + lineEnd };
            }
          } catch {
            // torn line; skip
          }
        }
      }
      lineEnd = lineStart;
    }
    carry = nextCarry;
    pos = from;
  }
  return fallback;
}

/** Copy `[from, to)` bytes from `srcFd` to `dstFd` using a single reusable buffer. */
function copyRange(srcFd: number, dstFd: number, from: number, to: number, buf: Buffer) {
  let at = from;
  while (at < to) {
    const want = Math.min(buf.length, to - at);
    const n = fs.readSync(srcFd, buf, 0, want, at); // sync-ok: write thread (server/fileWriteThread.ts)
    if (n <= 0) break;
    fs.writeFileSync(dstFd, n === buf.length ? buf : buf.subarray(0, n)); // sync-ok: write thread (server/fileWriteThread.ts)
    at += n;
  }
}

/**
 * w11850: replace one line in a JSONL transcript durably in streaming chunks (O(1) memory, off the main thread).
 */
function amendLineInFile(file: string, seq: number, sent: boolean, newLine: string) {
  // sync-ok: write thread (server/fileWriteThread.ts)
  if (!fs.existsSync(file) && fs.existsSync(`${file}.gz`)) {
    // sync-ok: write thread (server/fileWriteThread.ts)
    replaceDurable(file, zlib.gunzipSync(fs.readFileSync(`${file}.gz`)), { generations: 0 });
    fs.rmSync(`${file}.gz`, { force: true }); // sync-ok: write thread (server/fileWriteThread.ts)
    fs.rmSync(`${file}.gz.tail`, { force: true }); // sync-ok: write thread (server/fileWriteThread.ts)
  }
  let fd: number;
  try {
    fd = fs.openSync(file, 'r'); // sync-ok: write thread (server/fileWriteThread.ts)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  let tmpFd: number | undefined;
  try {
    const st = fs.fstatSync(fd); // sync-ok: write thread (server/fileWriteThread.ts)
    const range = findLineRangeInFd(fd, st.size, seq, sent);
    if (!range) return;
    tmpFd = fs.openSync(tmp, 'w', st.mode & 0o777 || 0o600); // sync-ok: write thread (server/fileWriteThread.ts)
    const buf = Buffer.alloc(AMEND_CHUNK);
    copyRange(fd, tmpFd, 0, range.start, buf);
    fs.writeFileSync(tmpFd, `${newLine}\n`, 'utf8'); // sync-ok: write thread (server/fileWriteThread.ts)
    copyRange(fd, tmpFd, range.end, st.size, buf);
    fs.fsyncSync(tmpFd); // sync-ok: write thread (server/fileWriteThread.ts)
    fs.closeSync(tmpFd); // sync-ok: write thread (server/fileWriteThread.ts)
    tmpFd = undefined;
    fs.closeSync(fd); // sync-ok: write thread (server/fileWriteThread.ts)
    fd = -1;
    commitDurable(file, tmp, { generations: 0 });
    fsyncDir(path.dirname(file));
    fs.rmSync(`${file}.gz`, { force: true }); // sync-ok: write thread (server/fileWriteThread.ts)
    fs.rmSync(`${file}.gz.tail`, { force: true }); // sync-ok: write thread (server/fileWriteThread.ts)
  } catch (e) {
    if (tmpFd !== undefined) {
      try { fs.closeSync(tmpFd); } catch { /* ignore */ } // sync-ok: write thread (server/fileWriteThread.ts)
    }
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } // sync-ok: write thread (server/fileWriteThread.ts)
    throw e;
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* ignore */ } // sync-ok: write thread (server/fileWriteThread.ts)
    }
  }
}

export const FILE_WRITES = {
  write: (file: string, data: string | Uint8Array, o: DurableOptions) => replaceDurable(file, data, o),
  /**
   * Append whole lines. A transcript the data guard compressed (`<file>.gz`) gets its plain file back first; a last line torn by a
   * crash is ended first, or this text would be glued to it and lost. `redo`: an earlier try was cut off; only what it left is added.
   */
  appendLines: (file: string, data: string, redo: boolean) => append(file, data, redo),
  /** An appended file whole again, one of its lines changed. The compressed one it may have come from goes after. */
  rewrite: (file: string, data: string) => {
    replaceDurable(file, data, { generations: 0 });
    fs.rmSync(`${file}.gz`, { force: true });
    fs.rmSync(`${file}.gz.tail`, { force: true });
  },
  /** w11850: replace one line in a JSONL transcript in streaming chunks (O(1) memory). */
  amendLine: (file: string, seq: number, sent: boolean, newLine: string) => amendLineInFile(file, seq, sent, newLine),
  /** Files that go; one already gone is fine. */
  remove: (files: string[]) => files.forEach(removeFile),
  removeTree: (dir: string) => fs.rmSync(dir, { recursive: true, force: true }),
  /**
   * A file written whole beside itself and renamed, its folder made first (`root`, which must exist, and what is below it): one a
   * power cut may lose (no fsync), as these were written before.
   */
  put: (root: string, file: string, data: string | Uint8Array) => {
    fs.statSync(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, data);
    retrySync(() => fs.renameSync(tmp, file));
  },
  /** An image of a chat, by `put`: no newer version follows it, so a refused one is tried again (writeLane.ts KEPT). */
  image: (root: string, file: string, data: Uint8Array): void => FILE_WRITES.put(root, file, data),
  usageSample: (dir: string, sample: UsageSample) => appendUsageSample(dir, sample),
  throttleEvent: (dir: string, event: ProcessThrottleEvent) => appendThrottleLog(dir, event),
  /** One piece of a snapshot's temp file; `first` starts it. */
  piece: (tmp: string, data: string | Uint8Array, first: boolean, mode: number) => {
    if (first) {
      closePieces(tmp);
      open.set(tmp, fs.openSync(tmp, 'w', mode));
    }
    const fd = open.get(tmp);
    if (fd === undefined) throw new Error(`${path.basename(tmp)}: its earlier pieces are gone`);
    fs.writeFileSync(fd, data);
  },
  /** The pieces on disk, then the temp file made the current one. */
  commitPieces: (file: string, tmp: string, o: DurableOptions) => {
    const fd = open.get(tmp);
    if (fd === undefined) throw new Error(`${path.basename(tmp)}: its pieces are gone`);
    try {
      fs.fsyncSync(fd);
    } finally {
      closePieces(tmp);
    }
    commitDurable(file, tmp, o);
    fsyncDir(path.dirname(file));
  },
  dropPieces: (tmp: string) => {
    closePieces(tmp);
    fs.rmSync(tmp, { force: true });
  },
  exists: (p: string) => fs.existsSync(p),
};

export type FileWrites = typeof FILE_WRITES;
