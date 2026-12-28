// The masking of one file in place (w1688), apart from cliScrub.ts so that its thread (server/scrubInPlaceThread.ts, w10825)
// loads this and nothing of the portal.
import fs from 'node:fs';

/** w3855: 1 MB, about 15 ms of scanning on the portal VM (a guess from its 2026-11-09 15:11 stall profile), not 8 MB. */
const CHUNK = 1024 * 1024;

/** The same-length mask (ASCII, JSON-safe): "[redacted******]", or stars when the match is shorter than 10 bytes. */
export const inPlaceMask = (n: number) => Buffer.from(n >= 10 ? `[redacted${'*'.repeat(n - 10)}]` : '*'.repeat(n), 'latin1');

/**
 * Overwrite every match of `m` in `file` from byte `from` on (a little before it, so a value cut by the last scan's end is
 * found), in place: same length, nothing else touched. How many it found (on a dry run: would mask), and the size it read to.
 */
/** w6479: which file this is under its name: its inode (Windows' file index) and its birth time, as ext4 reuses inodes. */
export const fileId = (st: fs.Stats) => `${st.ino}:${st.birthtimeMs}`;

export async function scrubInPlace(file: string, m: { re: RegExp; maxLen: number }, from = 0, o: { dryRun?: boolean } = {}): Promise<{ count: number; size: number; id: string; mtimeMs: number }> {
  // w3855: read by the thread pool, CHUNK at a time, so a chunk's scan is the event loop's only long piece (it was 8 MB read here)
  const fh = await fs.promises.open(file, 'r');
  // Opened for writing at the first match only. A project's run can put another file or a link at the name in between, and this
  // second open is then made inside its fence (w11555, server/fenceGuard.ts): a file that is not the one read is not written.
  let out: fs.promises.FileHandle | undefined;
  try {
    const st = await fh.stat();
    const size = st.size;
    const id = fileId(st);
    const overlap = m.maxLen - 1;
    let pos = Math.max(0, Math.min(from, size) - overlap);
    let count = 0;
    const buf = Buffer.alloc(CHUNK + overlap);
    while (pos < size) {
      const { bytesRead: n } = await fh.read(buf, 0, Math.min(buf.length, size - pos), pos);
      if (n <= 0) break;
      const last = pos + n >= size;
      // a match starting in the overlap at the end is found by the next chunk, which starts there
      const upTo = last ? n : n - overlap;
      const s = buf.toString('latin1', 0, n);
      const re = new RegExp(m.re.source, 'g');
      for (let hit = re.exec(s); hit && hit.index < upTo; hit = re.exec(s)) {
        count++;
        if (!o.dryRun) {
          const mask = inPlaceMask(hit[0].length);
          if (!out) {
            out = await fs.promises.open(file, 'r+');
            if (fileId(await out.stat()) !== id) throw Object.assign(new Error(`${file} is another file by now`), { code: 'ESTALE' });
          }
          await out.write(mask, 0, mask.length, pos + hit.index);
        }
      }
      if (last) break;
      pos += upTo;
      await new Promise((r) => setImmediate(r));
    }
    return { count, size, id, mtimeMs: st.mtimeMs };
  } finally {
    try {
      await out?.close();
    } finally {
      await fh.close();
    }
  }
}
