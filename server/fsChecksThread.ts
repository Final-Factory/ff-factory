// The daemon's file-check thread (w10397): the same synchronous checks as before (fsLink.ts isLink, ownFolderUnder and
// openRegular, and the callers built on them), run on a thread of their own. On Windows isLink asks where a path really is
// (two realpaths), and on LothDesktop one such ask held the daemon's event loop for up to 61.5 s (daemon.log stall profiles,
// 2026-12-22 and 2026-12-23), during which it answered nothing. The checks themselves are unchanged: only where they run is.
import { readHookEnv, readRunnerEnv } from '../machine/hookRestart.ts';
import { queueTickets } from '../machine/benchQueue.ts';
import { readSetAsides } from '../machine/ffuSlotPlaces.ts';
import { keepSlotWord, slotsBase } from '../machine/ffuSlots.ts';
import { readClaims, writeClaim } from '../machine/memClaims.ts';
import { ensureOwnDir } from '../machine/ownDir.ts';
import { DAEMON_LOCK_WAIT_MS, portRegistry } from '../machine/compileCachePorts.ts';
import { readDaemonState, removeDaemonState, writeDaemonState, writeOwnFile } from '../machine/daemonState.ts';
import { slotPortsText } from '../machine/compileCache.ts';
import { pidAlive } from '../machine/pids.ts';
import { maintainLogs } from '../machine/logRetention.ts';
import { writeInPlace } from '../machine/readFence.ts';
import { renewNote, type Note } from '../machine/sandboxWorkers.ts';
import { serveChecks } from './checkLane.ts';
import type { CleanupFacts } from './cleanupFolders.ts';
import { fenceThread } from './fenceGuard.ts';
import { isLink, ownFolderUnder, readRegularText } from './fsLink.ts';
import { makeSessionGit } from './sessionGit.ts';
import type { UsageSample } from '../shared/usageHistory.ts';
import { appendUsageSample } from './usageHistoryStore.ts';

const CHECKS = {
  areLinks: (paths: string[]) => paths.map((p) => isLink(p)),
  readRegularText: (file: string) => readRegularText(file),
  ownFolder: (root: string, folder: string, opts?: { make?: boolean }) => void ownFolderUnder(root, folder, opts),
  readRunnerEnv: (file: string) => readRunnerEnv(file),
  readHookEnv: (root: string) => readHookEnv(root),
  writeInPlace: (file: string, data: string) => writeInPlace(file, data),
  writeDaemonState: (root: string, name: string, text: string) => writeDaemonState(root, name, text),
  writeOwnFile: (root: string, file: string, text: string) => writeOwnFile(root, file, text),
  /** `lines`: what it would have logged. */
  readDaemonState: (root: string, name: string) => {
    const lines: string[] = [];
    return { ...readDaemonState(root, name, (l) => lines.push(l)), lines };
  },
  removeDaemonState: (root: string, name: string) => removeDaemonState(root, name),
  registryPort: (file: string, key: string) => portRegistry(file, { lockWaitMs: DAEMON_LOCK_WAIT_MS }).port(key),
  ensureOwnDir: (dir: string) => ensureOwnDir(dir),
  makeSessionGit: (root: string, git: string, session: string) => makeSessionGit(root, git, session),
  slotPorts: (file: string, root: string, ids: number[]) => slotPortsText(root, ids, portRegistry(file, { lockWaitMs: DAEMON_LOCK_WAIT_MS })),
  // `boot` is the daemon's own (bootFor): this thread never learned the boot anchor
  queueTickets: (lock: string, boot: number | undefined) => queueTickets(lock, pidAlive, boot),
  keepSlotWord: (root: string, by: string, owners: NonNullable<CleanupFacts['owners']>, now: number, linked: boolean) => keepSlotWord(root, by, owners, now, linked),
  slotSetAside: (root: string, now: number) => Object.keys(readSetAsides(slotsBase(root), now)).length > 0,
  /** w11778: a running worker's note and the usage sample, both written on a timer. */
  renewNote: (dir: string, worker: string, note: Note) => renewNote(dir, worker, note),
  usageSample: (dir: string, sample: UsageSample) => appendUsageSample(dir, sample),
  maintainLogs: (dir: string) => maintainLogs(dir, { only: 'rest' }),
  writeClaim: (root: string, pid: number, leftGB: number, now: number) => writeClaim(root, pid, leftGB, now),
  readClaims: (root: string, now: number, own: number, peers?: number[]) => readClaims(root, { now, own, alive: pidAlive, peers }),
  readClaimsWithPids: (root: string, now: number, own: number, peers?: number[]) => {
    const pids = new Set<number>();
    const c = readClaims(root, { now, own, alive: pidAlive, pids, peers });
    return { ...c, pids: [...pids] };
  },
};

export type Checks = typeof CHECKS;

serveChecks(CHECKS, fenceThread);
