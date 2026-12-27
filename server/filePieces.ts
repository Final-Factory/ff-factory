// A big file read a piece at a time (w11540). A transcript can hold hundreds of MB of text; read, unzipped and decoded
// whole, one 500 MB file took over 1 GB of memory beside the portal's own, and a project's portal with a 3 GB limit was
// killed for it at every start. Everything here holds a few MB, whatever the file's size.
import fs from 'node:fs';
import { pipeline } from 'node:stream';
import zlib from 'node:zlib';

export const PIECE_BYTES = 1 << 20;

/**
 * The bytes of `file` (unzipped when `gz`) in pieces of at most PIECE_BYTES. `start` and `end` (exclusive) are offsets in
 * the file on disk, so `start` is for a plain file only. Stopping early closes the file.
 */
export async function* filePieces(file: string, o: { gz?: boolean; start?: number; end?: number } = {}): AsyncGenerator<Buffer> {
  const start = o.start ?? 0;
  if (o.end !== undefined && o.end <= start) return;
  const src = fs.createReadStream(file, {
    highWaterMark: PIECE_BYTES,
    start,
    ...(o.end !== undefined ? { end: o.end - 1 } : {}),
  });
  if (!o.gz) {
    yield* src as AsyncIterable<Buffer>;
    return;
  }
  // The pipeline hands a read error on to the reader of `out`, and ends the file's stream when the reader stops early.
  const out = zlib.createGunzip({ chunkSize: PIECE_BYTES });
  pipeline(src, out, () => {});
  yield* out as AsyncIterable<Buffer>;
}

/**
 * `pieces` joined and cut again at line ends: each block is cut at the first line end that makes it `min` bytes or more, so
 * a longer line is a block of its own. The last block may be shorter and may lack its line end.
 */
export async function* lineBlocks(pieces: AsyncIterable<Buffer>, min = PIECE_BYTES): AsyncGenerator<Buffer> {
  let held: Buffer[] = [];
  let bytes = 0;
  for await (let p of pieces) {
    while (p.length) {
      const nl = p.indexOf(0x0a, Math.max(0, min - 1 - bytes));
      if (nl < 0) {
        held.push(p);
        bytes += p.length;
        break;
      }
      held.push(p.subarray(0, nl + 1));
      p = p.subarray(nl + 1);
      yield held.length === 1 ? held[0] : Buffer.concat(held);
      held = [];
      bytes = 0;
    }
  }
  if (bytes) yield held.length === 1 ? held[0] : Buffer.concat(held);
}
