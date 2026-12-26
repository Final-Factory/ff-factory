// w11584: bench.queue/priorities.json is one file for the computer, and two daemons on one worker root (machine/sharedRoot.ts)
// each wrote it whole from their own portal's marks. The last one to write took the other's sessions out, which then waited as
// `low` for a Unity slot or a bench ticket, and put its own computer settings over the other's. So each says its part in its
// shared-root facts, and both write the same file made of the two.
import type { BenchPriority, NoTimedRuns, TimedAskMark } from '../shared/types.ts';
import type { ShellBars } from '../shared/workSettings.ts';

/** What a portal's bench_priorities message says of the computer, beside its sessions. */
export interface BenchSent {
  singleWorker?: boolean;
  noTimedRuns?: NoTimedRuns;
  timedAsk?: TimedAskMark;
  workBars?: ShellBars;
}

/** One daemon's part of priorities.json. */
export interface BenchWord {
  /** Its workers' sessions and its editors' (machine/benchRaise.ts editorSessions). */
  sessions: Record<string, BenchPriority>;
  /** Session to sandbox. */
  placed: Record<string, string>;
  sent: BenchSent;
}

/**
 * The file's content from the main daemon's part and a project's. A bar that either portal sets holds for the computer, with
 * the main one's words when both do; it hosts a single worker only when neither portal gives it a second one.
 */
export function sharedBench(main: BenchWord | undefined, project: BenchWord | undefined): BenchWord {
  if (!main || !project) return main ?? project ?? { sessions: {}, placed: {}, sent: {} };
  const single = [main.sent.singleWorker, project.sent.singleWorker].filter((x) => x !== undefined);
  const noTimedRuns = main.sent.noTimedRuns ?? project.sent.noTimedRuns;
  const timedAsk = [main.sent.timedAsk, project.sent.timedAsk].find((a) => a?.required) ?? main.sent.timedAsk ?? project.sent.timedAsk;
  const workBars = { ...project.sent.workBars, ...main.sent.workBars };
  return {
    sessions: { ...project.sessions, ...main.sessions },
    placed: { ...project.placed, ...main.placed },
    sent: {
      ...(single.length ? { singleWorker: single.every(Boolean) } : {}),
      ...(noTimedRuns ? { noTimedRuns } : {}),
      ...(timedAsk ? { timedAsk } : {}),
      ...(Object.keys(workBars).length ? { workBars } : {}),
    },
  };
}
