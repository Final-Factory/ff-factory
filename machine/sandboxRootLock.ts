/**
 * w11589: whether a Windows worker may make things right in the sandboxes root (`<root>\sandboxes`) and in its `agent-work`,
 * beside the other workers' folders (daemon.json `sandboxRootLock`; docs/worker-fence.md "The sandboxes root").
 *
 * Workers run at Low and the root carries `(OI)(CI)low`, which does two things at once: what the daemon makes in it is Low, so
 * its worker can write it, and the root itself is Low, so every worker can also add a name to it, plant a junction where the
 * daemon will look next, or rename a neighbour's folder. "on" keeps the first and drops the second: the label is made
 * inherit-only, so the folder itself counts as Medium while everything the daemon makes in it still inherits Low.
 *
 * "warn", the default, changes no label: the audit below counts what "on" would refuse. "off" puts the old label back.
 * A failure never holds a worker: "on" that does not pass its own check at Low goes back to the old label and says so.
 */
import fs from 'node:fs';
import path from 'node:path';
import { startCheck } from '../server/startChecks.ts';
import { OneLook, type FolderRead } from './auditLooks.ts';
import { LIGHT_DIR } from './lightFolders.ts';
import { labelScript, type Exec } from './lowIntegrity.ts';

export type SandboxRootMode = 'off' | 'warn' | 'on';
export const sandboxRootMode = (v: unknown): SandboxRootMode => (v === 'on' || v === 'off' ? v : 'warn');

/** The label of "on": inherit-only, so it reaches what is made inside and leaves the folder itself Medium. */
export const LOCKED_SDDL = 'S:AI(ML;OICIIO;NW;;;LW)';
/** The label labelLow gives (`(OI)(CI)low`). */
export const OPEN_SDDL = 'S:AI(ML;OICI;NW;;;LW)';

/** Whether icacls says this folder's Low label is inherit-only (`(IO)`). */
export const isLockedLabel = (icaclsOut: string): boolean => /Mandatory Label\\Low Mandatory Level:(?:\([A-Z]+\))*\(IO\)/i.test(icaclsOut);

/** The folders the setting is about: the sandboxes root and the light folders' container in it. */
export const lockedPlaces = (sandboxRoot: string): string[] => [sandboxRoot, path.join(sandboxRoot, LIGHT_DIR)];

/**
 * Sets one folder's own label and touches nothing inside it: SetFileSecurityW does not walk the tree, as icacls and
 * SetNamedSecurityInfoW do (a sandboxes root holds millions of files that running workers have open).
 */
export function oneLabelScript(targets: readonly { path: string; sddl: string }[]): string {
  return labelScript(targets)
    .replace(/\[DllImport\("advapi32\.dll", CharSet = CharSet\.Unicode\)\] public static extern uint SetNamedSecurityInfoW\([^)]*\);/, '[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool SetFileSecurityW(string path, uint info, IntPtr sd);')
    .replace('return SetNamedSecurityInfoW(path, 1, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl);', 'return SetFileSecurityW(path, 0x10, sd) ? 0u : (uint)Marshal.GetLastWin32Error();');
}

async function setLabels(dirs: readonly string[], sddl: string, exec: Exec): Promise<string | undefined> {
  if (!dirs.length) return undefined;
  const r = await exec('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', oneLabelScript(dirs.map((p) => ({ path: p, sddl })))], { timeoutMs: 120_000 });
  const lines = r.stdout.split(/\r?\n/).map((l) => l.trim());
  const bad = dirs.flatMap((d, i) => (lines.includes(`ok ${i}`) ? [] : [`${d}: ${lines.find((l) => l.startsWith(`err ${i} `))?.replace(`err ${i} `, 'Windows error ') ?? `no answer (exit ${r.code}) ${r.stderr.trim().slice(-200)}`}`]));
  return bad.length ? bad.join('; ') : undefined;
}

/** What a Low program must find: refused in each `closed` folder, able to write in each `open` one. */
export type LowReach = (w: { closed: string[]; open: string[] }) => Promise<{ ok: boolean; why?: string }>;

/** A folder the daemon makes in `dir` as it makes a worker's, for a Low program to try; gone again afterwards. */
export async function inMadeFolders<T>(dirs: readonly string[], use: (made: string[]) => Promise<T>): Promise<T> {
  const made: string[] = [];
  try {
    for (const d of dirs) {
      const p = path.join(d, `${PROBE_NAME}${process.pid}`);
      fs.mkdirSync(p, { recursive: true });
      made.push(p);
    }
    return await use(made);
  } finally {
    for (const p of made) fs.rmSync(p, { recursive: true, force: true });
  }
}
export const PROBE_NAME = '.w11589-probe-';

export interface RootLockDeps {
  mode: SandboxRootMode;
  sandboxRoot: string;
  exec: Exec;
  reach: LowReach;
  log: (line: string) => void;
  isLink?: (p: string) => boolean;
  /** w11592: another folder closed the same way (`sandboxRoot` then names it): what the log calls the lock, the folders it closes, and what `on` makes first. */
  name?: string;
  places?: readonly string[];
  make?: () => void;
}

/**
 * Brings the folders' labels in line with the mode. "on" is proven before it stays: a Low program must be refused in each
 * folder and still write in a folder the daemon makes in each; otherwise the old label goes back. Answers whether "on" holds.
 * Never throws.
 */
export async function applySandboxRootLock(d: RootLockDeps): Promise<boolean> {
  const isLink = d.isLink ?? ((p: string) => fs.lstatSync(p).isSymbolicLink());
  const name = d.name ?? 'sandbox root lock';
  try {
    if (!fs.existsSync(d.sandboxRoot)) {
      if (d.mode === 'on') d.log(`${name}: ${d.sandboxRoot} is not there, nothing closed`);
      return false;
    }
    if (d.mode === 'on') (d.make ?? (() => void fs.mkdirSync(path.join(d.sandboxRoot, LIGHT_DIR), { recursive: true })))();
    const there = (d.places ?? lockedPlaces(d.sandboxRoot)).filter((p) => fs.existsSync(p));
    const linked = there.filter(isLink);
    if (linked.length) {
      d.log(`${name}: WARNING: ${linked.join(', ')} is a link, so no label was changed`);
      return false;
    }
    const locked: string[] = [];
    const open: string[] = [];
    for (const p of there) {
      const now = await d.exec('icacls', [p], { timeoutMs: 60_000 });
      if (now.code !== 0) throw new Error(`the label of ${p} could not be read (icacls exit ${now.code})`);
      (isLockedLabel(now.stdout) ? locked : open).push(p);
    }
    if (d.mode !== 'on') {
      const bad = await setLabels(locked, OPEN_SDDL, d.exec);
      if (bad) d.log(`${name}: WARNING: ${d.mode}, but the old label could not be put back: ${bad}`);
      else if (locked.length) d.log(`${name}: ${d.mode}: the old label is back on ${locked.join(', ')}`);
      return false;
    }
    const bad = await setLabels(open, LOCKED_SDDL, d.exec);
    const checked = bad ? { ok: false, why: bad } : await inMadeFolders(there, (made) => d.reach({ closed: there, open: made })).catch((e: Error) => ({ ok: false, why: e.message }));
    if (checked.ok) {
      d.log(`${name}: on: only the daemon makes files and folders in ${there.join(' and ')} (checked at Low)`);
      return true;
    }
    const back = await setLabels(there, OPEN_SDDL, d.exec);
    d.log(`${name}: WARNING: NOT on: ${checked.why ?? 'the check failed'}; ${back ? `and the old label could not be put back: ${back}` : 'the old label is back and workers run as before'}`);
    return false;
  } catch (e) {
    d.log(`${name}: WARNING: not applied: ${(e as Error).message}`);
    return false;
  }
}

export const ROOT_AUDIT_MS = 60_000;
/** An entry goes to the portal this often at most, and at least every ROOT_AUDIT_QUIET_MS, so silence is never read as zero. */
export const ROOT_AUDIT_SEND_MS = 60 * 60_000;
export const ROOT_AUDIT_QUIET_MS = 6 * ROOT_AUDIT_SEND_MS;

export interface RootAuditDeps {
  mode: () => string;
  sandboxRoot: () => string | undefined;
  /** Names the daemon answers for in the sandboxes root (its sandboxes). */
  known: () => Iterable<string>;
  log: (line: string) => void;
  /** One line for the portal's clean-up log (portal_logs source cleanup). */
  send: (text: string) => void;
  now?: () => number;
  /** The folders read off the event loop (tests give their own). */
  read?: (dirs: string[]) => Promise<FolderRead[]>;
}

/** Names the daemons make: light folders and their trash, slots (another project's daemon makes some here too) and their remakes. */
const LIGHT_NAME = /^(agent\d{1,3}|\.trash-agent\d{1,3}-\d+(\.look)?|own-.+|.+\.ffclean-\d+)$/;
const SLOT_NAME = /^slot\d+$/;
/** The daemon's worker notes (sandboxWorkers.ts), what a move to a new root or a dev drive sets aside, a clean-up's aside name. */
export const DAEMON_NAME = /^(\.ff-workers|\.ffw-rehome|.+\.before-dev-drive(-\d+)?|.+\.ffclean-\d+)$/;
/** The end of a long path: its last part is the name the line is about. */
const shown = (n: string): string => JSON.stringify(n.slice(-80));

/**
 * The minute-by-minute look at the two folders: names no daemon makes (what "on" refuses), and looks where the folder
 * changed though its names did not, or a stray name went: something was made and removed between two looks, which Windows
 * still shows in the folder's own modified time. It reads names and times only, and deletes nothing.
 * A check thread reads (w11816), one look at a time: a timer that fires while one waits for the disk starts nothing.
 */
export class SandboxRootAudit {
  private readonly had = new Map<string, { names: Set<string>; mtimeMs: number }>();
  private readonly fresh = new Map<string, number>();
  private brief = 0;
  private looks = 0;
  private failed = 0;
  private started?: number;
  private sent?: number;
  private readonly one = new OneLook((w) => this.d.log(`sandbox root audit (w11589, ${this.d.mode()}): ${w}`));
  private readonly d: RootAuditDeps;
  constructor(d: RootAuditDeps) {
    this.d = d;
  }

  async look(): Promise<void> {
    const root = this.d.sandboxRoot();
    if (!root) return;
    const now = (this.d.now ?? Date.now)();
    if (!this.one.begin(now)) return;
    const dirs = lockedPlaces(root);
    const before = [...this.d.known()];
    let reads: FolderRead[];
    try {
      reads = await (this.d.read ?? ((l) => startCheck('audit', 'auditFolders', l)))(dirs);
    } catch {
      reads = dirs.map(() => 'failed'); // the thread ended: not read, and said as that
      if (this.started === undefined) {
        // Never the first look: what stands there would be named by no line at all.
        this.looks++;
        this.failed += dirs.length;
        return;
      }
    } finally {
      this.one.end();
    }
    // A sandbox made or removed while the disk was read is the daemon's own either way.
    this.judge(root, now, dirs, reads, new Set([...before, ...this.d.known()].map((n) => n.toLowerCase())));
  }

  private judge(root: string, now: number, dirs: string[], reads: FolderRead[], known: Set<string>): void {
    this.looks++;
    const there: string[] = [];
    for (const [i, dir] of dirs.entries()) {
      const light = dir !== root;
      const read = reads[i]!;
      if (typeof read === 'string') {
        if (read === 'failed') this.failed++;
        continue;
      }
      const names = new Set(read.names);
      const { mtimeMs } = read;
      const stray = (n: string) => {
        const l = n.toLowerCase();
        if (l.startsWith(PROBE_NAME)) return false;
        if (light) return !LIGHT_NAME.test(l);
        const id = l.replace(/\.remake$/, '');
        return l !== LIGHT_DIR && !known.has(id) && !SLOT_NAME.test(id) && !DAEMON_NAME.test(l);
      };
      const before = this.had.get(dir);
      this.had.set(dir, { names, mtimeMs });
      const strays = [...names].filter(stray);
      if (!before) {
        there.push(...strays.map((n) => path.join(dir, n)));
        continue;
      }
      for (const n of strays) if (!before.names.has(n)) this.fresh.set(path.join(dir, n), now);
      const same = before.names.size === names.size && [...names].every((n) => before.names.has(n));
      if (same && before.mtimeMs !== mtimeMs) this.brief++;
    }
    if (this.started === undefined) {
      this.started = now;
      this.say(now, `first look at ${root}: ${there.length} name(s) there that no daemon makes${there.length ? ` (${there.slice(0, 8).map(shown).join(', ')})` : ''}`);
      return;
    }
    const news = this.fresh.size + this.brief + this.failed;
    if (now - this.sent! < (news ? ROOT_AUDIT_SEND_MS : ROOT_AUDIT_QUIET_MS)) return;
    const list = [...this.fresh.keys()];
    this.say(now, `${this.looks} looks since ${new Date(this.started).toISOString()}: ${list.length} new name(s) no daemon makes${list.length ? ` (${list.slice(0, 8).map(shown).join(', ')}${list.length > 8 ? `, ${list.length - 8} more` : ''})` : ''}, ${this.brief} made and gone between two looks, ${this.failed} looks failed${this.one.passedOver()}`);
    this.fresh.clear();
    this.brief = this.failed = this.looks = 0;
    this.started = now;
  }

  private say(now: number, what: string): void {
    this.sent = now;
    const text = `sandbox root audit (w11589, ${this.d.mode()}): ${what}`;
    this.d.log(text);
    this.d.send(text);
  }
}
