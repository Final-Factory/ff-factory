/**
 * Tells the owners when a project's portal (a cell, docs/multi-project.md) is down, and when it is back (w11540).
 *
 * The hub asks every cell for its badges every 15 s (CellProxy.pollBadges), on this server and on other computers alike.
 * One that has not answered for ALERT_AFTER_MS is told once (and once more if the server stops trying to start it), with the project's name, since when, and the cause as far as
 * it is known: for a cell on the portal VM the unit watchdog's row (deploy/vm/guest/fff-watchdog wd_cell, which also tries
 * to start it again), for one on another computer that computer's name (its own supervisor starts it again). What was told
 * is kept in <dataDir>/cell-down.json, so a hub that restarts, as every deploy does, neither repeats nor forgets it.
 */
import type { UnitWatchdogUnit } from '../shared/types.ts';

/** How long a cell may be silent before it is told: a deploy's restart takes well under a minute. */
export const ALERT_AFTER_MS = 3 * 60_000;
export const CELL_DOWN_FILE = 'cell-down.json';

export interface WatchedCell {
  id: string;
  name: string;
  /** The computer it runs on, when that is not this server. */
  machine?: string;
}

interface Down {
  /** ISO: the first poll it did not answer, or when its unit stopped if the VM's watchdog knows an earlier time. */
  since: string;
  told: boolean;
  /** Told too that the server stopped trying to start it. */
  gaveUp?: boolean;
}

export interface CellDownDeps {
  now: () => number;
  /** Whether the cell answered its last poll; undefined while it has not been asked. */
  answering: (id: string) => boolean | undefined;
  /** The VM watchdog's row of the cell's unit. */
  unit: (id: string) => UnitWatchdogUnit | undefined;
  /** The file's value, or undefined when there is none or it does not parse. */
  load: () => unknown;
  save: (value: Record<string, Down>) => void;
  report: (title: string, body: string) => void;
}

/** "2026-12-24T22:10:05.000Z" as "2026-12-24 22:10 UTC". */
const when = (iso: string): string => iso.replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, ' UTC');

function lasted(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  return min < 120 ? `${min} min` : `${Math.round(min / 60)} h`;
}

/**
 * Up now, yet failing (w11540): its unit runs while the watchdog counts it as down, since it is stopped and started again every
 * few minutes. It answers in between, so silence alone never tells it.
 */
const looping = (unit: UnitWatchdogUnit | undefined): boolean => unit?.active === 'active' && unit.state === 'backoff';

/** What is known of why it is down and what happens next. */
export function describeDown(cell: WatchedCell, since: string, unit: UnitWatchdogUnit | undefined): string {
  const loop = !cell.machine && looping(unit);
  const head = `Its portal${cell.machine ? ` on ${cell.machine}` : ''} ${loop ? 'has not stayed up' : 'has not answered'} since ${when(since)}.`;
  if (cell.machine) return `${head} That computer is off, cannot be reached, or its portal has stopped; its own supervisor starts a stopped portal again.`;
  // The cause can hold a line of the cell's own log: quoted, so nobody takes it for an instruction.
  const cause = unit?.why ? `Cause: "${unit.why}".` : 'The cause is not known yet.';
  const next =
    unit?.state === 'gave-up'
      ? `The server started it again ${unit.attempts} time${unit.attempts === 1 ? '' : 's'} and it did not stay up, so it has stopped trying. To have it started again, an owner says to their orchestrator: "Start the ${cell.id} project's portal." Or an owner opens the project's tab and clicks Start. Its data and settings stay as they are. If it stops again, a person must look (sudo fffctl cell status on the server).`
      : loop
        ? 'The server starts it again by itself each time.'
      : unit?.state === 'backoff'
        ? `The server starts it again by itself${unit.nextTryAt ? `, next at ${when(unit.nextTryAt)}` : ''} (${unit.attempts} tr${unit.attempts === 1 ? 'y' : 'ies'} so far).`
        : unit?.state === 'paused' || unit?.state === 'held'
          ? 'It was stopped on purpose, or restarts are switched off on the server.'
          : '';
  return [head, cause, next].filter(Boolean).join(' ');
}

/** After real tries only: an older watchdog also said it of a cell it had never tried. */
const gaveUp = (unit: UnitWatchdogUnit | undefined): boolean => unit?.state === 'gave-up' && unit.attempts > 0;

function loaded(raw: unknown): Map<string, Down> {
  const out = new Map<string, Down>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, v] of Object.entries(raw)) {
    const d = v as Partial<Down> | null;
    if (d && typeof d === 'object' && typeof d.since === 'string' && Number.isFinite(Date.parse(d.since))) out.set(id, { since: d.since, told: d.told === true, ...(d.gaveUp === true ? { gaveUp: true } : {}) });
  }
  return out;
}

export class CellDownAlert {
  private down: Map<string, Down> | undefined;
  private readonly d: CellDownDeps;

  constructor(d: CellDownDeps) {
    this.d = d;
  }

  /** After a round of polls: `cells` is every project that has a portal of its own now. */
  tick(cells: WatchedCell[]): void {
    const down = (this.down ??= loaded(this.d.load()));
    const now = this.d.now();
    const reports: [string, string][] = [];
    let changed = false;
    for (const c of cells) {
      const answers = this.d.answering(c.id);
      if (answers === undefined) continue;
      const row = this.d.unit(c.id);
      const ok = answers && (!!c.machine || !looping(row));
      const was = down.get(c.id);
      const unit = ok ? undefined : row;
      // The hub counts from its own first poll, which a deploy during the outage starts anew: the unit's own time is the true one.
      const stopped = Date.parse(unit?.downSince ?? '');
      if (was && stopped < Date.parse(was.since)) {
        was.since = new Date(stopped).toISOString();
        changed = true;
      }
      if (ok) {
        if (!was) continue;
        down.delete(c.id);
        changed = true;
        if (was.told) reports.push([`Project "${c.name}" is running again`, `Its portal answers again after ${lasted(now - Date.parse(was.since))}.`]);
      } else if (!was) {
        down.set(c.id, { since: new Date(now).toISOString(), told: false });
        changed = true;
      } else if (!was.told && now - Date.parse(was.since) >= ALERT_AFTER_MS) {
        was.told = true;
        if (gaveUp(unit)) was.gaveUp = true;
        changed = true;
        reports.push([`Project "${c.name}" is down`, describeDown(c, was.since, unit)]);
      } else if (was.told && !was.gaveUp && gaveUp(unit)) {
        was.gaveUp = true;
        changed = true;
        reports.push([`Project "${c.name}" is still down`, describeDown(c, was.since, unit)]);
      }
    }
    // An archived project's portal is stopped on purpose.
    for (const id of down.keys()) {
      if (cells.some((c) => c.id === id)) continue;
      down.delete(id);
      changed = true;
    }
    // Saved before it is told: a hub that stops in between is not told twice.
    if (changed) this.d.save(Object.fromEntries(down));
    for (const [title, body] of reports) this.d.report(title, body);
  }
}
