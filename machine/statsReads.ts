// What each stats report (every 15 s) reads of the machine's bench queue, player cache and nights, as one step each on the
// small-file thread (server/startChecks.ts, lane `notes`; w11807): the daemon passes what it holds in memory and gets the answers.
import fs from 'node:fs';
import path from 'node:path';
import { benchLockDir, readBenchLock } from './benchLock.ts';
import { readBenchState } from './benchState.ts';
import { benchQueueDir, type QueueTicket } from './benchQueue.ts';
import { pidAlive } from './pids.ts';
import { readPlayerCache } from './playerCache.ts';
import { runningNights, type NightReads, type NightState } from './switchHolds.ts';
import { isAlive } from './unitySlots.ts';

/** Each granted ticket's limit.json, as text (benchWarnings.ts). */
function limits(root: string, tickets: QueueTicket[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of tickets) {
    if (!t.granted || t.revoked || !t.session) continue;
    try {
      out[t.ticket] = fs.readFileSync(path.join(benchQueueDir(benchLockDir(root)), t.ticket, 'limit.json'), 'utf8');
    } catch {
      // no limit yet
    }
  }
  return out;
}

export function statsReads(o: { root?: string; now: number; tickets?: QueueTicket[]; playersAsked: number; players?: string }) {
  return {
    benchLock: readBenchLock(o.root, o.now, pidAlive, o.tickets),
    bench: readBenchState(o.root, o.now, pidAlive, o.playersAsked, o.tickets),
    limits: o.root ? limits(o.root, o.tickets ?? []) : {},
    playerCache: readPlayerCache(o.players),
  };
}

export type NightsAsk = Omit<NightReads, 'alive' | 'seen' | 'problem'> & { seen: Map<string, NightState> };
export interface NightsLook {
  nights: ReturnType<typeof runningNights>;
  seen: Map<string, NightState>;
  /** What could not be read, as NightReads.problem is told it. */
  problems: { what: string; unknown: boolean }[];
}

/** runningNights with what it notes on the way, for a caller on another thread. */
export function nightsLook(o: NightsAsk): NightsLook {
  const problems: NightsLook['problems'] = [];
  const seen = new Map(o.seen);
  const nights = runningNights({ ...o, seen, alive: isAlive, problem: (what, unknown) => void problems.push({ what, unknown }) });
  return { nights, seen, problems };
}
