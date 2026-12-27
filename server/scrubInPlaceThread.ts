// The thread a back-scan of Claude Code's transcripts runs on (w10825, server/scrubInPlaceClient.ts). It gets the values as the
// matcher's source by message, within the process, and answers counts; it keeps, logs and writes no value anywhere.
import { parentPort } from 'node:worker_threads';
import { scrubInPlace } from './scrubInPlace.ts';

export interface ScrubAsk {
  id: number;
  file: string;
  source: string;
  maxLen: number;
  from: number;
}
export interface ScrubAnswer {
  id: number;
  ok?: Awaited<ReturnType<typeof scrubInPlace>>;
  /** The file's own failure (ENOENT, EACCES, ...): the caller handles it as it would one of its own. */
  code?: string;
}

parentPort!.on('message', (m: ScrubAsk) => {
  scrubInPlace(m.file, { re: new RegExp(m.source, 'g'), maxLen: m.maxLen }, m.from).then(
    (ok) => parentPort!.postMessage({ id: m.id, ok } satisfies ScrubAnswer),
    (e: NodeJS.ErrnoException) => parentPort!.postMessage({ id: m.id, code: e.code ?? e.name } satisfies ScrubAnswer),
  );
});
