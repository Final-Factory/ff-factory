// The daemon's start-up file work, off its event loop (w11127). On BEAST (2026-12-24) a few realpaths of the first minutes after
// each restart took 43 to 109 s each, and every step that made one held the daemon for as long: the slot homes, the player
// leases, what deleted light folders left, the tool probes of the hello. Each step runs whole on the thread, so what it checks
// and what it does stay together; the checks are unchanged.
//
// Lanes of their own, apart from offLoop's (fsChecks.ts), which agent starts wait on: `soon` for what a person, the portal or an
// agent start waits for, `tools` for the pinned tools' stamp checks (they hash whole folders), `fence` for the Windows labelling
// and its Low copies, `lfs` for a sandbox's LFS objects (a switch waits for it), `sweep` for background steps, which may take
// minutes and hold up nothing else, `audit` for the two Windows audits' looks each minute (w11816), which a long background step
// must not make miss what is made and gone, `notes` for the small files the daemon reads and writes every few seconds (agent heartbeats,
// the bench queue, the checkout pin), whose single stats, reads and renames took 5 to 12 s on BEAST's full disk.
import { checkLane } from './checkLane.ts';
import type { StartChecks } from './startChecksThread.ts';

const file = new URL('./startChecksThread.ts', import.meta.url);
const lanes = {
  soon: checkLane<StartChecks>(file, 'the start-check thread', 'w11127'),
  tools: checkLane<StartChecks>(file, 'the tool-check thread', 'w11127'),
  fence: checkLane<StartChecks>(file, 'the fence-check thread', 'w11127'),
  lfs: checkLane<StartChecks>(file, 'the LFS-check thread', 'w11127'),
  notes: checkLane<StartChecks>(file, 'the small-file thread', 'w11127'),
  audit: checkLane<StartChecks>(file, 'the audit-look thread', 'w11816'),
  sweep: checkLane<StartChecks>(file, 'the background-check thread', 'w11127'),
};
export type StartLane = keyof typeof lanes;

export function startCheck<K extends keyof StartChecks>(lane: StartLane, op: K, ...args: Parameters<StartChecks[K]>): Promise<ReturnType<StartChecks[K]>> {
  return lanes[lane].ask(op, ...args);
}
