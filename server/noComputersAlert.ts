/**
 * Tells the owners when a project with a portal of its own has no computer connected, and when it has one again (w11545).
 *
 * After Final Factory moved to its own portal (2026-12-25) nobody had connected its computers, and its page showed them only
 * as offline: its work stood still for hours before a person asked. Read from the hub's record of the assignments, so a
 * computer that is merely away is not told here. What was told is kept in <dataDir>/no-computers.json, as every deploy
 * restarts the hub.
 */
import { linkOf } from '../shared/projectLink.ts';
import type { ProjectRecord } from './projects.ts';

/** How long a project may have none before it is told: one new or being changed gets its computers in that time. */
export const NO_COMPUTERS_AFTER_MS = 15 * 60_000;
export const NO_COMPUTERS_FILE = 'no-computers.json';

interface Row {
  since: string;
  told: boolean;
}

export interface NoComputersDeps {
  now: () => number;
  load: () => unknown;
  save: (value: Record<string, Row>) => void;
  report: (project: string, title: string, body: string) => void;
}

export class NoComputersAlert {
  private rows: Map<string, Row> | undefined;
  private readonly d: NoComputersDeps;

  constructor(d: NoComputersDeps) {
    this.d = d;
  }

  /** `projects`: every project that has a portal of its own now, none archived. */
  tick(projects: Pick<ProjectRecord, 'id' | 'name' | 'machines'>[]): void {
    const rows = (this.rows ??= loaded(this.d.load()));
    const now = this.d.now();
    const reports: [string, string, string][] = [];
    let changed = false;
    for (const p of projects) {
      const links = Object.entries(p.machines ?? {}).map(([id, m]) => [id, linkOf(m)] as const);
      const connected = links.filter(([, l]) => l === 'connected').map(([id]) => id);
      const was = rows.get(p.id);
      if (connected.length) {
        if (!was) continue;
        rows.delete(p.id);
        changed = true;
        if (was.told) reports.push([p.id, `Project "${p.name}" has a computer again`, `Connected now: ${connected.join(', ')}.`]);
      } else if (!was) {
        rows.set(p.id, { since: new Date(now).toISOString(), told: false });
        changed = true;
      } else if (!was.told && now - Date.parse(was.since) >= NO_COMPUTERS_AFTER_MS) {
        was.told = true;
        changed = true;
        const queued = links.filter(([, l]) => l === 'queued').map(([id]) => id);
        const next = queued.length ? `Waiting to be connected: ${queued.join(', ')}.` : "An admin connects them on the main portal's Projects page.";
        reports.push([p.id, `Project "${p.name}" has no computers`, `No computer is connected to it, so none of its agents can run on one. ${next}`]);
      }
    }
    for (const id of rows.keys()) {
      if (projects.some((p) => p.id === id)) continue;
      rows.delete(id);
      changed = true;
    }
    // Saved before it is told: a hub that stops in between does not tell it twice.
    if (changed) this.d.save(Object.fromEntries(rows));
    for (const r of reports) this.d.report(...r);
  }
}

function loaded(raw: unknown): Map<string, Row> {
  const out = new Map<string, Row>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, v] of Object.entries(raw)) {
    const r = v as Partial<Row> | null;
    if (r && typeof r === 'object' && typeof r.since === 'string' && Number.isFinite(Date.parse(r.since))) out.set(id, { since: r.since, told: r.told === true });
  }
  return out;
}
