// A computer's agents and FFU build slots for the page's overview (w10894, lothsahn: "Make sure the overview pane in the portal
// is updated to show the number of used and available agents per machine", "Show FFU build slots in the overview pane"). Read
// from the row placement itself decides on (Agents.places), so the page can never show another count or limit than it uses.
import { isFfuDiskWhy } from '../shared/capacity.ts';
import { agentBusyReasons, type Computer } from './placement.ts';
import type { ComputerCapacity } from '../shared/types.ts';

/** Why no new worker starts there though its counts show room, in a few words; `hold`: its placement hold, when it has one. */
function barOf(p: Computer, hold: string | undefined): string | undefined {
  if (hold) return 'on hold';
  if (p.fenceFailed) return 'worker fence failed';
  if (p.noBuildWork) return 'takes no build work'; // w8420: placement picks it for no work at all
  if (p.midTurn >= p.maxAgents) return undefined;
  const why = agentBusyReasons(p)[0];
  if (!why) return undefined;
  return why.startsWith('RAM') ? 'low memory' : why.startsWith('CPU') ? 'CPU busy' : why;
}

/** Why its ffu build slots that nobody holds take no new FFU worker now, in a few words, or undefined. */
function ffuBarOf(p: Computer, bar: string | undefined): string | undefined {
  if (bar) return bar;
  if (p.noNewHeavyWork) return 'no new heavy work'; // w11267
  if (p.midTurn >= p.maxAgents) return 'no agent slot free';
  if (p.cargoShort) return 'low disk';
  if (!p.ffuSlotsFull) return undefined;
  if (isFfuDiskWhy(p.ffuSlotsFull)) return 'low disk';
  // The rest: slots started workers are about to take, or released ones their daemon does not hand out yet (still written to).
  return /hold none yet/.test(p.ffuSlotsFull) ? 'workers already started take them' : 'not ready to take yet';
}

export function capacityOf(p: Computer, hold?: string): ComputerCapacity {
  const bar = barOf(p, hold);
  const ffuBar = ffuBarOf(p, bar);
  return { agents: { used: p.midTurn, limit: p.maxAgents, ...(bar ? { why: bar } : {}) }, ...(ffuBar ? { ffuWhy: ffuBar } : {}), ...(p.ffuSlotsFree !== undefined ? { ffuTake: p.ffuSlotsFree } : {}) };
}
