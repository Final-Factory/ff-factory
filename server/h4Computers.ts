/**
 * The computers of the H4 migration (w11545): Final Factory's move into its own portal on 2026-12-25 said nothing of them, so
 * none was connected and its work stood still. The split now has to be told what happens to each computer the project had, and
 * the migration says which of them reached the project's portal.
 *
 *   node server/h4Computers.ts check HUB_ROOT [VALUE]     lists them; exits 1 when VALUE does not name each one
 *   node server/h4Computers.ts now HUB_ROOT CELL_ROOT     JSON: how many are connected, and why the others are not
 *
 * VALUE: `beast=12/6,lothlaptop=out` (agents at most / agents kept for it), or `none` (every one stays with the main portal).
 */
import fs from 'node:fs';
import path from 'node:path';
import { HUB_PROJECT } from './auth.ts';
import { MACHINE_ID } from './machineTokens.ts';

export type QueuedShare = { cap: number; reserve: number; profile: 'full'; pendingAssign: true };

export interface H4Computers {
  /** Written to the hub's project record: each is connected by the running hub at its next hello (index.ts attachQueued). */
  machines: Record<string, QueuedShare>;
  /** Left with the main portal, on purpose. */
  out: string[];
}

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`${file} cannot be read: ${(e as Error).message}`);
  }
}

const recordsOf = (root: string): { id: string; online?: boolean }[] => {
  const list = readJson(path.join(root, 'data', 'state.json'))?.machines;
  return Array.isArray(list) ? list.filter((m) => typeof m?.id === 'string') : [];
};

/** Every computer the main portal has: before the split each of them is Final Factory's too. */
export const projectComputers = (hubRoot: string): string[] => recordsOf(hubRoot).map((m) => m.id).sort();

/** What VALUE says of each computer in `had`; throws unless it names every one of them, once. */
export function planComputers(had: readonly string[], value: string | undefined): H4Computers {
  const form = `--computers "${had.map((id) => `${id}=AGENTS/KEPT`).join(',') || 'none'}" (or ID=out to leave one with the main portal), or --computers none`;
  if (value === undefined || value === '') {
    if (!had.length) return { machines: {}, out: [] };
    throw new Error(`say what happens to each computer Final Factory has (${had.join(', ')}): ${form}`);
  }
  if (value === 'none') return { machines: {}, out: [...had] };
  const machines: Record<string, QueuedShare> = {};
  const out: string[] = [];
  const named = new Set<string>();
  for (const part of value.split(',')) {
    const m = /^([a-z0-9-]+)=(?:(out)|(\d{1,2})\/(\d{1,2}))$/.exec(part);
    if (!m || !MACHINE_ID.test(m[1])) throw new Error(`"${part.slice(0, 60)}" is not ID=AGENTS/KEPT or ID=out: ${form}`);
    const [, id, left, cap, reserve] = m;
    if (!had.includes(id)) throw new Error(`the main portal has no computer "${id}" (it has ${had.join(', ') || 'none'})`);
    if (named.has(id)) throw new Error(`"${id}" is named twice`);
    named.add(id);
    if (left) out.push(id);
    else if (Number(cap) < 1 || Number(reserve) > Number(cap)) throw new Error(`${id}: at least 1 agent, and no more kept for it than it may run (${cap}/${reserve})`);
    else machines[id] = { cap: Number(cap), reserve: Number(reserve), profile: 'full', pendingAssign: true };
  }
  const forgotten = had.filter((id) => !named.has(id));
  if (forgotten.length) throw new Error(`--computers does not name ${forgotten.join(', ')}: ${form}`);
  return { machines, out };
}

export interface ComputersNow {
  given: number;
  connected: string[];
  waiting: { id: string; why: string }[];
}

/** Which of the computers given to the project have reached its portal, from both portals' files. */
export function computersNow(hubRoot: string, cellRoot: string): ComputersNow {
  const projects = readJson(path.join(hubRoot, 'data', 'projects.json'))?.projects;
  const shares = (Array.isArray(projects) ? projects.find((p) => p?.id === HUB_PROJECT)?.machines : undefined) ?? {};
  const online = new Set(recordsOf(cellRoot).filter((m) => m.online === true).map((m) => m.id));
  const r: ComputersNow = { given: 0, connected: [], waiting: [] };
  for (const [id, m] of Object.entries<any>(shares)) {
    r.given++;
    if (m?.lapsed) r.waiting.push({ id, why: 'its link to the project ended: an admin assigns it again on the Projects page' });
    else if (m?.leaving) r.waiting.push({ id, why: 'being disconnected' });
    else if (m?.pendingAssign) r.waiting.push({ id, why: 'queued: the main portal connects it when it next says hello on a version that can' });
    else if (online.has(id)) r.connected.push(id);
    else r.waiting.push({ id, why: "assigned, but not online in the project's portal" });
  }
  return r;
}

function main([cmd, hub, arg]: string[]): void {
  if (cmd === 'check' && hub) {
    const had = projectComputers(path.resolve(hub));
    const plan = planComputers(had, arg);
    const given = Object.entries(plan.machines).map(([id, m]) => `${id} (at most ${m.cap} agents, ${m.reserve} kept)`);
    console.log(`computers: it had ${had.join(', ') || 'none'}; connected after the split: ${given.join(', ') || 'none'}; left with the main portal: ${plan.out.join(', ') || 'none'}`);
  } else if (cmd === 'now' && hub && arg) console.log(JSON.stringify(computersNow(path.resolve(hub), path.resolve(arg))));
  else throw new Error('usage: node server/h4Computers.ts check HUB_ROOT [VALUE] | now HUB_ROOT CELL_ROOT');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
