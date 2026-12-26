// The context meter's tally per conversation, kept on disk (w1484, asked by Lothsahn: "Can we eliminate carried by
// accounting for it properly as each worker goes?"). A conversation outlives its process: a worker's host closes when its
// agent process ends and the next message starts a new one, and the portal's own sessions start again after a restart. The
// meter (shared/spend.ts ContextMeter) lives in the process, so a new one read the whole earlier conversation as one lump of
// `carried`. AgentSession saves the meter's snapshot here after every model call and at the process's end, and a process
// that resumes the conversation (its Claude Code session id) picks it up. One small JSON file per conversation, beside the
// agent hosts on a machine (<appDir>/meters) and in the portal's data folder for its own sessions; files untouched for
// METER_STATE_DAYS go.
import fs from 'node:fs';
import path from 'node:path';
import type { MeterState } from '../shared/spend.ts';
import { fileWrites, readTextLater } from './writeLane.ts';

/** How long a conversation's tally is kept after its last call: a request resumed later than that is carried again. */
export const METER_STATE_DAYS = 14;

export interface MeterStates {
  load(conversation: string): Promise<MeterState | undefined>;
  save(conversation: string, state: MeterState): void;
}

/** A Claude Code session id is a uuid: anything else is no file name of ours. */
const SAFE = /^[A-Za-z0-9_-]{1,80}$/;

export function meterStates(dir: string, now: () => number = Date.now): MeterStates {
  let pruned = false;
  const file = (c: string) => path.join(dir, `${c}.json`);
  const prune = async () => {
    pruned = true;
    const old = now() - METER_STATE_DAYS * 86_400_000;
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return;
    }
    for (const n of names) {
      if (!n.endsWith('.json') && !n.endsWith('.tmp')) continue;
      try {
        const p = path.join(dir, n);
        if ((await fs.promises.stat(p)).mtimeMs < old) await fs.promises.rm(p, { force: true });
      } catch {
        // another process removed or is writing it
      }
    }
  };
  return {
    async load(c) {
      if (!SAFE.test(c)) return undefined;
      try {
        const s = JSON.parse(await readTextLater(file(c))) as MeterState;
        return s && s.v === 1 && typeof s.lastCtx === 'number' ? s : undefined;
      } catch {
        return undefined;
      }
    },
    save(c, state) {
      if (!SAFE.test(c)) return;
      // the meter is an estimate: a failed save only means the next process carries the history
      fileWrites.put(path.dirname(dir), file(c), JSON.stringify(state)).catch(() => {});
      if (!pruned) void prune();
    },
  };
}
