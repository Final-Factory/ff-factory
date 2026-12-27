// What a machine update did to the Dev Drive, read from the machine (w9543, lothsahn: "Please update the grow job so you can
// get positive confirmation in the future").
//
// LothLaptop's update of 2026-12-17 (dev_drive_max_gb 280, from 200) ended with a report of baseline items and "Settings: none
// changed": the installer's `Dev Drive:` lines fell out of the report's last dozen lines, and the daemon's "grown" event went
// only to the dispatcher. So the installer (scripts/worker/worker.ts setupDevDrive) prints one block of `Dev Drive report:`
// lines, measured before and after (the VHDX, its maximum, the volume's total and free GB) with the outcome; the portal keeps
// the block whole in the update's report (server/machineRollout.ts linkReportSummary), puts the daemon's own grow event into
// it (machine/hostGuard.ts growIfIdle: grown, grow pending, grow failed), and sends a follow-up to the requester's orchestrator
// once a grow the update left to the daemon happens (server/opsWorker.ts devDriveHostReport).
//
// Pure, no imports: the installer and the portal share it.

import { withOutsideText } from '../shared/outsideText.ts';

export const DEV_DRIVE_REPORT = 'Dev Drive report:';

/** The drive as read on the machine: its VHDX's maximum and its volume's total and free space, in GB. */
export interface DevDriveReading {
  maxGB: number;
  volumeGB?: number;
  freeGB?: number;
}

/**
 * The installer's outcome: made (a new drive), already (the maximum is what was asked, or more: ReFS never shrinks), pending
 * (the larger maximum is written to devdrive.json and the daemon grows the drive once nothing holds it), refused (a smaller
 * maximum, or more than the host volume holds), admin (the grow task is not installed: its administrator prompt is waited on),
 * failed (with the error). The portal adds grown and deferred from the daemon's events.
 */
export type DevDriveOutcome = 'made' | 'grown' | 'already' | 'pending' | 'deferred' | 'refused' | 'admin' | 'failed';

const WORD: Record<DevDriveOutcome, string> = {
  made: 'made',
  grown: 'grown',
  already: 'already that size',
  pending: 'asked of the daemon',
  deferred: 'deferred',
  refused: 'refused',
  admin: 'waiting on the administrator prompt for the grow task',
  failed: 'failed',
};
const KIND = new Map(Object.entries(WORD).map(([k, v]) => [v, k as DevDriveOutcome]));

const gb = (x: number | undefined) => (x === undefined || !Number.isFinite(x) ? 'unknown' : `${x.toFixed(1)} GB`);

/** "maximum 200 GB; V: 200.0 GB total, 31.2 GB free", or "no drive". */
export function readingText(r: DevDriveReading | undefined, letter?: string): string {
  if (!r || !(r.maxGB > 0)) return 'no drive';
  return `maximum ${r.maxGB} GB; ${letter ? `${letter}:` : 'its volume'} ${gb(r.volumeGB)} total, ${gb(r.freeGB)} free`;
}

/** The installer's block: the VHDX, the reading before and after, the outcome. */
export function devDriveReportLines(o: { vhdx: string; letter?: string; askedGB?: number; before?: DevDriveReading; after?: DevDriveReading; outcome: DevDriveOutcome; detail: string }): string[] {
  return [
    `${DEV_DRIVE_REPORT} VHDX ${o.vhdx || 'unknown'}${o.letter ? ` (${o.letter}:)` : ''}${o.askedGB !== undefined ? `, ${o.askedGB} GB asked` : ''}`,
    `${DEV_DRIVE_REPORT} before: ${readingText(o.before, o.letter)}`,
    `${DEV_DRIVE_REPORT} after: ${readingText(o.after, o.letter)}`,
    `${DEV_DRIVE_REPORT} outcome: ${WORD[o.outcome]}: ${o.detail}`,
  ];
}

/** A larger maximum written for the daemon to grow to, as a `Settings changed` line (`~ key: before -> after`). */
export const devDriveSettingLine = (fromGB: number, toGB: number) => `~ devDriveMaxGB: ${fromGB} -> ${toGB} (devdrive.json: the daemon grows the drive to it)`;

export interface ParsedDevDriveReport {
  /** The block's lines, trimmed, as printed. */
  lines: string[];
  outcome?: DevDriveOutcome;
}

/** The last `Dev Drive report:` block of an installer's output, or undefined when it printed none. */
export function parseDevDriveReport(out: string): ParsedDevDriveReport | undefined {
  const all = out.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => l.startsWith(DEV_DRIVE_REPORT));
  const start = all.map((l, i) => (l.startsWith(`${DEV_DRIVE_REPORT} VHDX `) ? i : -1)).filter((i) => i >= 0).pop();
  if (start === undefined) return undefined;
  const lines = all.slice(start);
  const o = lines.find((l) => l.startsWith(`${DEV_DRIVE_REPORT} outcome: `));
  const word = o?.slice(`${DEV_DRIVE_REPORT} outcome: `.length).split(': ')[0];
  return { lines, outcome: word ? KIND.get(word) : undefined };
}

/** A grow event of the daemon's host guard (machine/hostGuard.ts titles), as the portal receives it in a host_report. */
export interface GrowEvent {
  kind: 'grown' | 'deferred' | 'failed';
  text: string;
  at: number;
}

export function growEventOf(title: string, body: string, at: number): GrowEvent | undefined {
  const kind = title === 'Dev Drive: grown' ? 'grown' : title === 'Dev Drive: grow pending' ? 'deferred' : title === 'Dev Drive: grow failed' ? 'failed' : undefined;
  return kind && { kind, text: body.trim(), at };
}

/** Whether the daemon still has a grow to do after this installer outcome, so the portal waits for its event (w9543). */
export const daemonGrows = (o: DevDriveOutcome | undefined) => o === 'pending' || o === 'admin';

const FOLLOW = 'the portal sends you a follow-up with the measured new size once it grows';

/**
 * The block as the update's report shows it: a grow the installer left to the daemon gets the daemon's own outcome when its
 * event came before the report (grown, deferred with what holds it, failed), else says it has not grown yet; either way a
 * follow-up is promised unless it grew.
 */
export function withDaemonOutcome(p: ParsedDevDriveReport, ev: GrowEvent | undefined): string[] {
  if (!daemonGrows(p.outcome)) return p.lines;
  const at = p.lines.findIndex((l) => l.startsWith(`${DEV_DRIVE_REPORT} outcome: `));
  const head = at < 0 ? p.lines : p.lines.slice(0, at);
  const installer = at < 0 ? [] : [p.lines[at].replace(`${DEV_DRIVE_REPORT} outcome: `, `${DEV_DRIVE_REPORT} installer: `)];
  const daemon =
    ev?.kind === 'grown'
      ? `${DEV_DRIVE_REPORT} outcome: grown (the daemon, after the update): ${ev.text}`
      : ev?.kind === 'deferred'
        ? `${DEV_DRIVE_REPORT} outcome: deferred: ${ev.text}. It grows once that clears (agents and editors in a sandbox, and CI jobs on the drive, are waited for); ${FOLLOW}.`
        : ev?.kind === 'failed'
          ? `${DEV_DRIVE_REPORT} outcome: failed: ${ev.text}. The daemon tries again; ${FOLLOW} (or fails again).`
          : p.outcome === 'admin'
            ? `${DEV_DRIVE_REPORT} outcome: ${WORD.admin}: devdrive.json asks for it, and the daemon grows the drive once the task is installed (an update run at the PC, or the installer); ${FOLLOW}.`
            : `${DEV_DRIVE_REPORT} outcome: ${WORD.pending}: not grown yet when the update ended, and no word from the daemon; ${FOLLOW} (or fails).`;
  return [...head, ...installer, daemon];
}

/** The follow-up to the requester's orchestrator once the daemon grew the drive, or failed to, after the update's report (w9543). */
export function growFollowUp(machine: string, workId: string, ev: GrowEvent): string {
  return ev.kind === 'grown'
    ? withOutsideText(
        `[machine update for ${workId}] ${machine}'s Dev Drive: grown, after its update (read on the machine). Tell the person; nothing else is left of the grow.`,
        { kind: 'computer', id: machine },
        ev.text,
      )
    : withOutsideText(
        `[machine update for ${workId}] ${machine}'s Dev Drive grow FAILED after its update. Tell the person; the daemon tries again, and the portal sends another message when it grows.`,
        { kind: 'computer', id: machine },
        ev.text,
      );
}
