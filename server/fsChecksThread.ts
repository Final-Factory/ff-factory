// The daemon's file-check thread (w10397): the same synchronous checks as before (fsLink.ts isLink, ownFolderUnder and
// openRegular, and the callers built on them), run on a thread of their own. On Windows isLink asks where a path really is
// (two realpaths), and on LothDesktop one such ask held the daemon's event loop for up to 61.5 s (daemon.log stall profiles,
// 2026-12-22 and 2026-12-23), during which it answered nothing. The checks themselves are unchanged: only where they run is.
import { parentPort } from 'node:worker_threads';
import { readHookEnv, readRunnerEnv } from '../machine/hookRestart.ts';
import { ensureOwnDir } from '../machine/ownDir.ts';
import { DAEMON_LOCK_WAIT_MS, portRegistry } from '../machine/compileCachePorts.ts';
import { removeDaemonState, writeDaemonState } from '../machine/daemonState.ts';
import { slotPortsText } from '../machine/compileCache.ts';
import { writeInPlace } from '../machine/readFence.ts';
import { isLink, ownFolderUnder, readRegularText } from './fsLink.ts';
import { makeSessionGit } from './sessionGit.ts';

const CHECKS = {
  areLinks: (paths: string[]) => paths.map((p) => isLink(p)),
  readRegularText: (file: string) => readRegularText(file),
  ownFolder: (root: string, folder: string) => void ownFolderUnder(root, folder),
  readRunnerEnv: (file: string) => readRunnerEnv(file),
  readHookEnv: (root: string) => readHookEnv(root),
  writeInPlace: (file: string, data: string) => writeInPlace(file, data),
  writeDaemonState: (root: string, name: string, text: string) => writeDaemonState(root, name, text),
  removeDaemonState: (root: string, name: string) => removeDaemonState(root, name),
  registryPort: (file: string, key: string) => portRegistry(file, { lockWaitMs: DAEMON_LOCK_WAIT_MS }).port(key),
  ensureOwnDir: (dir: string) => ensureOwnDir(dir),
  makeSessionGit: (root: string, git: string, session: string) => makeSessionGit(root, git, session),
  slotPorts: (file: string, root: string, ids: number[]) => slotPortsText(root, ids, portRegistry(file, { lockWaitMs: DAEMON_LOCK_WAIT_MS })),
};

export type Checks = typeof CHECKS;
export interface CheckAsk {
  id: number;
  op: keyof Checks;
  args: unknown[];
}
/** A thrown error keeps its message and its system code (callers tell ENOENT from the rest). */
export type CheckAnswer = { id: number; value: unknown } | { id: number; error: string; code?: string };

parentPort?.on('message', (m: CheckAsk) => {
  let answer: CheckAnswer;
  try {
    answer = { id: m.id, value: (CHECKS[m.op] as (...a: unknown[]) => unknown)(...m.args) };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    answer = { id: m.id, error: (e as Error).message, ...(typeof code === 'string' ? { code } : {}) };
  }
  parentPort!.postMessage(answer);
});
