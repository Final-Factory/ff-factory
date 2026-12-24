// A computer's agents and FFU build slots for the page's overview (w10894, lothsahn: "Make sure the overview pane in the portal
// is updated to show the number of used and available agents per machine", "Show FFU build slots in the overview pane"). Read
// from the row placement itself decides on (Agents.places), so the page can never show another count or limit than it uses.
import { agentBusyReasons, type Computer } from './placement.ts';
import type { ComputerCapacity } from '../shared/types.ts';

/** Why no new worker starts there though its counts show room, in a few words; `hold`: its placement hold, when it has one. */
function barOf(p: Computer, hold: string | undefined): string | undefined {
  if (hold) return 'on hold';
  if (p.fenceFailed) return 'worker fence failed';
  if (p.midTurn >= p.maxAgents) return undefined;
  const why = agentBusyReasons(p)[0];
  if (!why) return undefined;
  return why.startsWith('RAM') ? 'low memory' : why.startsWith('CPU') ? 'CPU busy' : why;
}

/** Why its ffu build slots that nobody holds take no new FFU worker now, in a few words, or undefined. */
function ffuBarOf(p: Computer, bar: string | undefined): string | undefined {
  if (p.noBuildWork) return 'takes no build work';
  if (bar) return bar;
  if (p.midTurn >= p.maxAgents) return 'no agent slot free';
  if (p.cargoShort) return 'low disk';
  if (!p.ffuSlotsFull) return undefined;
  if (/\bGB\b|disk admission/.test(p.ffuSlotsFull)) return 'low disk';
  return p.ffuPlaced ? 'workers already started take them' : undefined;
}

export function capacityOf(p: Computer, hold?: string): ComputerCapacity {
  const bar = barOf(p, hold);
  const ffuBar = ffuBarOf(p, bar);
  return { agents: { used: p.midTurn, limit: p.maxAgents, ...(bar ? { why: bar } : {}) }, ...(ffuBar ? { ffuWhy: ffuBar } : {}) };
}
