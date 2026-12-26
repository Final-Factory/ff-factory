// A conversation's Claude Code transcript is cut to its last compactions before a resume when it is very large (w11540).
//
// Claude Code only appends to a conversation's transcript, and reads the whole file into memory to resume it. Measured on
// biscuit, 2026-12-25 (Claude Code 2.1.358): a 99 MB transcript takes a 148 MB process, a 2,263 MB one 2,742 MB, and the model
// is sent only what follows the last compaction. On the portal VM (7.7 GiB, no swap) one such chat's process could take what the
// hub and the project cells need. So what no resume sends is moved out of the file first.
//
// What is kept starts at the second-last compaction: a compaction may keep some messages from just before it, which lie in
// front of its line in the file. The whole transcript stays beside it as `<session id>.jsonl.<time>.whole.log` for
// WHOLE_DAYS: a name no conversation has, with an extension the secret scrub covers (server/cliScrub.ts). The chat's own
// history in FF Factory is another file and is not touched.
//
// Nothing here may cost a conversation: the caller has checked the file against its seal (server/transcriptSeal.ts); the cut
// file's seal is on disk, naming the whole file's too (`was`), before the cut file takes the name; any error leaves the
// transcript as it was, and it resumes whole.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** A transcript is cut before a resume from this size on: below it, a resume costs little more than the file's size. */
export const TRIM_FROM_BYTES = 128 * 1024 * 1024;
/** How long the whole transcript is kept beside the cut one. */
export const WHOLE_DAYS = 30;
/** Its name, and a cut file's a host left when it ended in the middle. */
const WHOLE = /\.jsonl\.\d+\.(?:whole\.log|cut\.tmp)$/;

const WINDOW = 8 << 20;
/** A compaction's line is a few hundred bytes to some KB; a longer line is none. */
const MAX_LINE = 1 << 20;
/** Inside a message's text the quotes are escaped, so this matches a line's own field only. */
const NEEDLE = Buffer.from('"subtype":"compact_boundary"');

async function readAt(fh: fs.promises.FileHandle, from: number, to: number): Promise<Buffer> {
  const b = Buffer.allocUnsafe(to - from);
  let got = 0;
  while (got < b.length) {
    const { bytesRead } = await fh.read(b, got, b.length - got, from + got);
    if (!bytesRead) break;
    got += bytesRead;
  }
  return b.subarray(0, got);
}

/** The start of the line around byte `at` when that line is a compaction of the conversation itself; undefined when it is not. */
async function compactionLine(fh: fs.promises.FileHandle, at: number, size: number): Promise<number | undefined> {
  const from = Math.max(0, at - MAX_LINE);
  const buf = await readAt(fh, from, Math.min(size, at + MAX_LINE));
  const nl = at === from ? -1 : buf.lastIndexOf(10, at - from - 1);
  if (nl < 0 && from > 0) return undefined;
  const end = buf.indexOf(10, at - from);
  if (end < 0) return undefined;
  try {
    const o = JSON.parse(buf.toString('utf8', nl + 1, end)) as Record<string, unknown>;
    return o.type === 'system' && o.subtype === 'compact_boundary' && o.isSidechain !== true ? from + nl + 1 : undefined;
  } catch {
    return undefined;
  }
}

/** Where the last `count` compactions' lines start in the file's first `size` bytes, the last first; it reads from the end back. */
export async function lastCompactions(file: string, size: number, count: number, window = WINDOW): Promise<number[]> {
  const found: number[] = [];
  const fh = await fs.promises.open(file, 'r');
  try {
    for (let end = size; end > 0 && found.length < count; ) {
      const from = Math.max(0, end - window);
      // past `end` by a needle less one byte: a match across two windows is found once, in the earlier one
      const buf = await readAt(fh, from, Math.min(size, end + NEEDLE.length - 1));
      for (let i = buf.lastIndexOf(NEEDLE); i >= 0 && found.length < count; i = i > 0 ? buf.lastIndexOf(NEEDLE, i - 1) : -1) {
        const line = await compactionLine(fh, from + i, size);
        if (line !== undefined && !found.includes(line)) found.push(line);
      }
      end = from;
    }
  } finally {
    await fh.close();
  }
  return found;
}

export interface TrimResult {
  /** The file's size before and after. */
  from: number;
  to: number;
  /** The cut file's sha256, hex. */
  sha256: string;
  /** Where the whole transcript is kept. */
  whole: string;
}

/** The whole transcripts in `dir` older than WHOLE_DAYS go. */
async function pruneWhole(dir: string, now: number) {
  for (const n of await fs.promises.readdir(dir)) {
    const at = WHOLE.test(n) ? Number(n.split('.').at(-3)) : NaN;
    if (now - at > WHOLE_DAYS * 86_400_000) await fs.promises.rm(path.join(dir, n), { force: true });
  }
}

/**
 * Cuts `file` (whose first `size` bytes the caller has just checked, and which no process writes) to what follows its
 * second-last compaction. `seal` puts the cut file's seal on disk and resolves once it is there. A string says why the file
 * stays as it is; so does a throw, unless the file is already the cut one, and `seal`'s `was` covers both.
 */
export async function trimTranscript(
  file: string,
  size: number,
  seal: (size: number, sha256: string) => Promise<void>,
  o: { gone?: () => boolean; now?: () => number; window?: number } = {},
): Promise<TrimResult | string> {
  const cut = (await lastCompactions(file, size, 2, o.window))[1];
  if (cut === undefined) return 'it has fewer than two compactions';
  if (cut === 0) return 'nothing lies before its second-last compaction';
  const now = (o.now ?? Date.now)();
  const tmp = `${file}.${now}.cut.tmp`;
  const whole = `${file}.${now}.whole.log`;
  let done = false;
  try {
    const hash = crypto.createHash('sha256');
    const src = await fs.promises.open(file, 'r');
    try {
      const { mode } = await src.stat();
      const out = await fs.promises.open(tmp, 'wx', mode & 0o777);
      try {
        for (let at = cut; at < size; ) {
          const buf = await readAt(src, at, Math.min(size, at + WINDOW));
          if (!buf.length) return 'it shrank while it was read';
          hash.update(buf);
          await out.writeFile(buf);
          at += buf.length;
        }
        await out.sync();
      } finally {
        await out.close();
      }
    } finally {
      await src.close();
    }
    if (o.gone?.()) return 'the launch was given up';
    const sha256 = hash.digest('hex');
    // the whole file keeps its bytes under a second name: no copy, and the conversation's name never points at nothing
    await fs.promises.link(file, whole);
    await seal(size - cut, sha256);
    if ((await fs.promises.stat(file)).size !== size) return 'it grew while it was cut';
    await fs.promises.rename(tmp, file);
    done = true;
    await pruneWhole(path.dirname(file), now).catch(() => {});
    return { from: size, to: size - cut, sha256, whole };
  } finally {
    if (!done) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      await fs.promises.rm(whole, { force: true }).catch(() => {});
    }
  }
}
