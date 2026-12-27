/**
 * The parent daemon's list of the projects assigned to its computer (children.json). On its own (w11573) because the installer
 * reads it (machine/handoverCode.ts, from scripts/worker/worker.ts), and that runs before any npm package is there: this
 * module and what it imports must need none (scripts/worker/reinstallPosix.test.ts, "the installer needs no npm package").
 */
import fs from 'node:fs';
import path from 'node:path';

/** A project's id as the hub names it (server/projects.ts). Final Factory's own is never a child. */
export const CHILD_PROJECT = /^[a-z0-9][a-z0-9-]{1,31}$/;
export const HUB_PROJECT = 'final-factory';

/** One assignment, as children.json keeps it (no secret: the credential is in the child's own secrets folder). */
export interface ChildRecord {
  project: string;
  cap: number;
  reserve: number;
  profile?: 'light' | 'full';
  assignedAt: string;
  /** w11545, full profile: the parent's game sandboxes are this child's (its sandboxes.json is the one in force). Absent: it waits for them. */
  handedOver?: true;
  /** w11545, full profile, while it waits for them: who held one when the wait began ("<session> <sandbox>"). Nobody else counts as holding one. */
  holders?: string[];
  /** w11545, full profile: unassigned; it lets its workers' turns end and gives the sandboxes back, then it is gone. */
  leaving?: true;
  leavingSince?: string;
  /** w11573: an admin asked for it without waiting: its daemon stops and the workers still running here are ended. No file is deleted. */
  forced?: true;
  /** w11567: its work runs inside the main daemon: no daemon of its own is started (childInside.ts). Nothing writes it yet. */
  inside?: unknown;
}

/** The parent's list of its children: `<parent appDir>/children.json`. */
export const childrenFile = (appDir: string) => path.join(appDir, 'children.json');

/** A second copy of the list, written first: read when the list itself is damaged (a power cut can leave it empty). */
export const childrenCopy = (file: string) => `${file}.last`;

/**
 * w11545: none when there is no file. A list that is there but cannot be read (nor its copy) throws: taken as "no children",
 * the parent would work in the game sandboxes that are a child's.
 */
export function readChildren(file: string): ChildRecord[] {
  let why: Error | undefined;
  for (const f of [file, childrenCopy(file)]) {
    try {
      return parseChildren(fs.readFileSync(f, 'utf8'));
    } catch (e) {
      if (f === file && (e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      why ??= e as Error;
    }
  }
  throw new Error(`the list of the projects assigned here cannot be read (${file}): ${why!.message}`);
}

function parseChildren(text: string): ChildRecord[] {
  const list = JSON.parse(text) as unknown;
  if (!Array.isArray(list)) throw new Error('it is not a list');
  return list.filter((r): r is ChildRecord => {
    if (!r || typeof r.project !== 'string' || !CHILD_PROJECT.test(r.project)) return false;
    if (r.project === HUB_PROJECT && r.profile !== 'full') return false;
    return Number.isInteger(r.cap) && Number.isInteger(r.reserve);
  });
}
