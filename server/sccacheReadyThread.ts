// The sccache check's thread (w9764): pinnedSccacheReady (agentSccache.ts) lstats, realpaths and hashes the copy under
// `<root>/tools`, and on BEAST's F: Dev Drive one realpath in it (isLink, ownFolderUnder) held the daemon's event loop for
// 20-95 s at a time (daemon.log stall profiles, 2026-12-18 07:53-08:35Z), during which the daemon answered nothing. Here
// the same synchronous check runs on a thread of its own, so a slow drive slows only this thread. Its memo (w8106) lives
// here too: the thread is kept for the daemon's life (server/sccacheReadyClient.ts).
import { parentPort } from 'node:worker_threads';
import { pinnedSccacheReady } from './agentSccache.ts';

export interface SccacheReadyAsk {
  id: number;
  root: string;
  platform: NodeJS.Platform;
  arch: string;
}

const port = parentPort!;
port.on('message', (m: SccacheReadyAsk) => {
  // never throws (pinnedSccacheReady's own contract), so every ask is answered
  port.postMessage({ id: m.id, ok: pinnedSccacheReady(m.root, m.platform, m.arch) });
});
