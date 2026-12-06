/**
 * w8544 (part of w8522): sweep an ffu slot's cargo target when the slot changes hands, before the new holder builds in it.
 *
 * Why: the clean-up pass's slot sweep (server/installLeftovers.ts ffuSlotTargets) skips a slot while a build or a program
 * runs from it, and keeps every unit built within ffuSlotKeepHours (48 h) of the newest one on a pass under the cap. m3's
 * slots are almost always busy, so its 02:49Z pass on 2026-12-06 planned nothing while about 10 GB of units under older
 * hashes sat in them (w8541 took them by hand). Each holder builds with its own CARGO_HOME, whose path is part of cargo's
 * metadata hash, so a new holder rebuilds every unit under new hashes and the last holder's graph is dead weight.
 *
 * When: on `ffu-slot take`, right after the slot is claimed (takeSlot) and before the taker gets its environment. Every reuse
 * passes through a take: after a release, after the daemon's auto sweep frees a stale slot (machine/ffuSlotAutoSweep.ts), and
 * a take that frees a stale holder itself. The claim already keeps every other take off the slot, and the taker has not
 * built yet, so nothing writes the target while it is swept. A take of a slot this session already held sweeps nothing.
 *
 * What: planCargoSweep (server/cargoGraphSweep.ts) with the released window (ffuSlotReleasedKeepHours, 1 h: units the last
 * holder built within 1 h of its newest stay), sparing anything written within the settle time, and the slot's
 * debug/incremental once nothing wrote it for the settle time (the w5499 trim). Kept whole when a build runs in it or a
 * program runs from it (cargoTargetBusy, runsFromDir), as the clean-up pass keeps it.
 *
 * Mode, the environment variable FF_FFU_TAKE_SWEEP (daemon.json "ffuTakeSweepMode" sets it for the daemon, its brokered takes
 * and its agents; a take where it is unset, run by hand or by a test, sweeps nothing, realFfuSlotDeps): off, warn (the
 * daemon's default: plan and log, delete nothing), on (delete). The live mode is the file the daemon writes at start
 * (<root>/ffu-take-sweep.json, ffuSlots.ts liveTakeSweepMode), read on every take before the environment: agents' hosts
 * outlive a daemon restart, so a flip back to off reaches them. Where this process sees only part of the machine's processes
 * (partialView: Windows below Medium integrity, a Low agent's own take without the lease; Linux in a writeLock Landlock
 * domain), mode on only plans; a take the daemon brokers (ffuSlotLease) runs outside the fence and sweeps. One line per take (with the last holder and whether the cargo home changed), in
 * <root>/ffu-sandboxes/take-sweep.log and to the taker: the bytes it would take or took, the entries, and the plan and
 * delete times. It runs as its own process with a time limit (TAKE_SWEEP_TIMEOUT_MS in on, TAKE_SWEEP_WARN_TIMEOUT_MS in warn), so a slow disk delays a take by at
 * most that and never fails it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { planCargoSweep } from '../server/cargoGraphSweep.ts';
import { cargoTargetBusy, cargoTargetRunners, newestTopWrite, runsFromDir, type ProcLite } from '../server/installLeftovers.ts';
import { procPlaces, type ProcPlace } from '../server/procPlaces.ts';
import { realDeps, type UnityPlatform } from './unity.ts';
import { sizeOf, within } from '../server/cleanup.ts';
import { isMainModule } from './isMain.ts';
import { appendTakeSweepLog, liveTakeSweepMode, takeSweepFile, takeSweepModeText, TAKE_SWEEP_LOG_FILE, type TakeSweepFrom } from './ffuSlots.ts';
import { integrityOf } from './agentIntegrity.ts';
import { writeFresh } from '../server/fsLink.ts';
import { execFile, spawnSync } from 'node:child_process';

export const TAKE_SWEEP_VAR = 'FF_FFU_TAKE_SWEEP';
export type TakeSweepMode = 'off' | 'warn' | 'on';
/** ffuSlotReleasedKeepHours' default (server/installLeftovers.ts): a released slot's sweep window. */
export const TAKE_SWEEP_KEEP_HOURS = 1;
/** lowCacheSettleMinutes' default: nothing written within this long goes. */
export const TAKE_SWEEP_SETTLE_MS = 15 * 60_000;
/** The whole sweep's limit, plan and delete; the take goes on without it past this. */
export const TAKE_SWEEP_TIMEOUT_MS = 120_000;
/** In warn (the default everywhere): a take runs inside an agent's 2 min tool call, so a measurement may not hold it long. */
export const TAKE_SWEEP_WARN_TIMEOUT_MS = 45_000;
export const TAKE_SWEEP_LOG = TAKE_SWEEP_LOG_FILE;
const GB = 1024 ** 3;

export function takeSweepMode(env: NodeJS.ProcessEnv = process.env): TakeSweepMode {
  return takeSweepModeText(env[TAKE_SWEEP_VAR]);
}

/** The daemon, at start: the mode where every take reads it first (ffuSlots.ts liveTakeSweepMode), so a flip reaches running agents. */
export function writeTakeSweepFile(root: string, mode: TakeSweepMode): void {
  writeFresh(takeSweepFile(root), `${JSON.stringify({ mode })}\n`, true);
}

/** daemon.json `ffuTakeSweepMode`: on, warn or off; anything else (unset included) is warn. */
export function takeSweepModeOf(cfg: { ffuTakeSweepMode?: unknown }): TakeSweepMode {
  return takeSweepModeText(cfg.ffuTakeSweepMode);
}

/** The daemon's start line, so a person sees the switch took. */
export function takeSweepModeLine(cfg: { ffuTakeSweepMode?: unknown }): string {
  const v = cfg.ffuTakeSweepMode;
  const mode = takeSweepModeOf(cfg);
  const said = v === undefined ? ' (the default)' : typeof v === 'string' && v.trim().toLowerCase() === mode ? ' (daemon.json ffuTakeSweepMode)' : ` (daemon.json ffuTakeSweepMode ${JSON.stringify(v)} is not "on", "warn" or "off")`;
  return `ffu slots' stale units swept when a slot changes hands: ${mode}${said} (w8544)`;
}

export interface TakeSweepOptions {
  /** The worker install folder (FF_WORKER_ROOT). */
  root: string;
  /** The slot id, slot<N>. */
  slot: string;
  mode: TakeSweepMode;
  /** Who had the slot and whether the cargo home changed, for the line. */
  from?: TakeSweepFrom;
  /**
   * Why this process sees only part of the machine's processes, or undefined when it sees them all; mode on only plans when
   * it does not. Windows below Medium integrity: Win32_Process lists no Medium process (the daemon, a Medium agent's build, a
   * person's shell). Linux in a Landlock domain (writeLock's ff-landlock.py): /proc/<pid>/cwd and exe of a process outside it
   * answer EACCES, so a test runner working in the slot that names no target is not seen. Absent: measured (partialView).
   */
  partialView?: () => string | undefined;
  now?: number;
  procs?: () => Promise<ProcLite[] | undefined>;
  places?: () => Promise<ProcPlace[] | undefined>;
  remove?: (p: string) => void;
  clock?: () => number;
}

export interface TakeSweepResult {
  /** The log line. */
  line: string;
  bytes: number;
  entries: number;
  deleted: boolean;
}

const gbs = (b: number) => `${(b / GB).toFixed(2)} GB`;

/** Plan (and in mode on, delete) a slot's stale cargo units; returns the line it logged. */
export async function takeSweep(o: TakeSweepOptions): Promise<TakeSweepResult> {
  const clock = o.clock ?? Date.now;
  const now = o.now ?? clock();
  const slotDir = path.join(o.root, 'ffu-sandboxes', o.slot);
  const target = path.join(slotDir, 'target');
  const stamp = new Date(now).toISOString();
  const whose = o.from ? ` (from ${o.from.holder ?? 'nobody'}, cargo home ${o.from.homeChanged ? 'changed' : 'same'})` : '';
  const say = (text: string, bytes = 0, entries = 0, deleted = false): TakeSweepResult => {
    const line = `${stamp} ffu-slot take sweep (w8544): ${o.slot} [${o.mode}] ${text}${whose}`;
    appendTakeSweepLog(o.root, line);
    return { line, bytes, entries, deleted };
  };
  if (!fs.existsSync(target)) return say('no target yet, nothing to sweep');
  const readProcs = o.procs ?? listAllProcs;
  const readPlaces = o.places ?? (() => procPlaces().catch(() => undefined));
  const keptWhy = async () => {
    const procs = await readProcs();
    const runners = cargoTargetRunners(target, procs);
    return (await cargoTargetBusy(target, path.join(slotDir, 'ffu'), procs, Infinity, now, runners)) ?? runsFromDir(target, slotDir, procs, await readPlaces());
  };
  // w8651: with no process list at all, warn still plans (it deletes nothing), so its line carries the bytes on would weigh;
  // on keeps the slot whole, as before.
  const blind = o.mode !== 'on' && !(await readProcs());
  const kept = blind ? undefined : await keptWhy();
  if (kept) return say(`kept whole: ${kept}`);
  const blindNote = blind ? `; view partial: ${BLIND}, so on would keep it whole` : '';
  // Programs started from the target since (a test binary) pin their units, as the clean-up pass's sweep pins them.
  const pinned = blind ? [] : cargoTargetRunners(target, await readProcs()).map((p) => p.cmd);
  const t0 = clock();
  const plan = await planCargoSweep(target, { keepHours: TAKE_SWEEP_KEEP_HOURS, settleMs: TAKE_SWEEP_SETTLE_MS, now, pinned });
  const incremental = path.join(target, 'debug', 'incremental');
  // Only entries inside this target (the plan's own are; a link or a stray path never leads the delete outside it).
  let paths = plan.paths.filter((p) => within(p, target) && path.resolve(p) !== path.resolve(target));
  let bytes = plan.bytes;
  let incText = '';
  if (fs.existsSync(incremental) && (await newestTopWrite(incremental)) <= now - TAKE_SWEEP_SETTLE_MS) {
    const inc = await sizeOf(incremental);
    paths = [...paths.filter((p) => !within(p, incremental)), incremental];
    const inDebugIncremental = plan.paths.filter((p) => within(p, incremental));
    bytes = bytes - (await sizesOf(inDebugIncremental)) + inc;
    incText = `, debug/incremental ${gbs(inc)}`;
  }
  const planMs = clock() - t0;
  const what = `${plan.units - plan.live} stale unit(s) of ${plan.units}, ${plan.objects} superseded object file(s)${incText}: ${paths.length} entr${paths.length === 1 ? 'y' : 'ies'}, ${gbs(bytes)}; plan ${planMs} ms`;
  if (!paths.length) return say(`nothing stale (${what})${blindNote}`);
  if (o.mode !== 'on') return say(`would take ${what}${blindNote}`, bytes, paths.length);
  const partial = (o.partialView ?? partialView)();
  if (partial) return say(`would take ${what}; not deleted: ${partial}`, bytes, paths.length);
  // Looked at again right before the delete: a program started from the slot meanwhile keeps it.
  const late = await keptWhy();
  if (late) return say(`planned ${what}, then kept whole: ${late}`, 0, 0);
  const t1 = clock();
  const remove = o.remove ?? ((p: string) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 2 }));
  let failed = 0;
  for (const p of paths) {
    try {
      remove(p);
    } catch {
      failed++;
    }
  }
  return say(`took ${what}; delete ${clock() - t1} ms${failed ? `, ${failed} entr${failed === 1 ? 'y' : 'ies'} could not be deleted` : ''}`, bytes, paths.length, true);
}

async function sizesOf(paths: string[]): Promise<number> {
  let n = 0;
  for (const p of paths) n += await sizeOf(p);
  return n;
}

/**
 * Every process with its command line, on every OS (machine/unity.ts realDeps: Win32_Process on Windows, ps on macOS and
 * Linux; server/reaper.ts listProcs lists nothing off Windows). A list that fails or comes back empty is undefined, which
 * keeps the slot whole (cargoTargetBusy, runsFromDir): this process itself is always in a real list.
 */
async function listAllProcs(): Promise<ProcLite[] | undefined> {
  try {
    const list = await realDeps(process.platform as UnityPlatform).procs();
    if (list.length) return list;
  } catch {
    // below: macOS's fenced agents
  }
  return process.platform === 'darwin' ? macProcsWithoutPs() : undefined;
}

const BLIND = 'the process list could not be read';

/**
 * macOS's process list without ps (w8651): inside the worker fence `ps` is refused ("operation not permitted", w8585 on
 * m3, 2026-12-06), so every agent's take kept its slot whole. `pgrep -alf .` (each process's pid and command line, through
 * sysctl like ps) and `lsof -R -d cwd` (each of this user's processes with its parent pid) still answer there: 412
 * processes in 0.23 s on m3. A process lsof gives no parent for (another user's, or a setuid one such as login) gets ppid 0: it is in no worker's tree.
 * pgrep runs with -a: without it pgrep leaves out itself and all its ancestors (the take, the agent's shell, its host).
 * Either tool failing (killed at the timeout, over maxBuffer, or any exit but lsof's 1, which it gives when some process
 * could not be read), or an empty answer, is undefined (kept whole). A command line with a newline in it loses what follows
 * the newline; cargo, rustc and the linker write none, and a shell working in the slot is seen by its working folder.
 */
async function macProcsWithoutPs(): Promise<ProcLite[] | undefined> {
  const run = (cmd: string, args: string[], okCodes: number[]) =>
    new Promise<string | undefined>((res) =>
      execFile(cmd, args, { timeout: 15_000, maxBuffer: 32 * 1024 * 1024 }, (e, out) => {
        const code = (e as { code?: unknown } | null)?.code;
        res(!e || (typeof code === 'number' && okCodes.includes(code) && !(e as { killed?: boolean }).killed) ? `${out}` : undefined);
      }),
    );
  const [pg, ls] = await Promise.all([run('/usr/bin/pgrep', ['-alf', '.'], []), run('/usr/sbin/lsof', ['-nP', '-w', '-R', '-d', 'cwd', '-FpR'], [1])]);
  if (!pg || !ls) return undefined;
  const list = pgrepLsofProcs(pg, ls);
  return list.length ? list : undefined;
}

/** `pgrep -alf` lines (`<pid> <command line>`) joined with `lsof -FpR` records (`p<pid>` then `R<ppid>`). Exported for tests. */
export function pgrepLsofProcs(pgrep: string, lsof: string): ProcLite[] {
  const parent = new Map<number, number>();
  let pid = 0;
  for (const l of lsof.split('\n')) {
    if (l.startsWith('p')) pid = Number(l.slice(1));
    else if (l.startsWith('R') && pid) parent.set(pid, Number(l.slice(1)));
  }
  const out: ProcLite[] = [];
  for (const l of pgrep.split('\n')) {
    const m = /^(\d+) (.*)$/.exec(l);
    if (m) out.push({ pid: Number(m[1]), ppid: parent.get(Number(m[1])) ?? 0, cmd: m[2] });
  }
  return out;
}

/** Why this process's view of the machine's processes is partial on this OS, or undefined when it is whole. */
export function partialView(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === 'win32') {
    // integrityOf reads the English label only: a localised Windows reads as unread, and only plans (fails safe).
    const level = windowsIntegrity();
    return level === 'medium' || level === 'high' || level === 'system' ? undefined : `at ${level ?? 'an unread'} integrity the process list is partial (w8544)`;
  }
  if (platform === 'linux') return linuxPartialWhy(linuxOwnLinks());
  return undefined; // macOS: Seatbelt is (allow default) and lsof lists this user's processes
}

/** Each of this user's processes and the error code reading its working folder gave (undefined: read). */
function linuxOwnLinks(): { pid: number; code?: string }[] {
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  let names: string[] = [];
  try {
    names = fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n));
  } catch {
    return [{ pid: 0, code: 'NOPROC' }];
  }
  const out: { pid: number; code?: string }[] = [];
  for (const n of names) {
    try {
      if (uid !== undefined && fs.statSync(`/proc/${n}`).uid !== uid) continue; // another user's: never readable, not ours to judge
      fs.readlinkSync(`/proc/${n}/cwd`);
      out.push({ pid: Number(n) });
    } catch (e) {
      out.push({ pid: Number(n), code: (e as NodeJS.ErrnoException).code });
    }
  }
  return out;
}

/** A Landlock domain shows as EACCES or EPERM on a same-user process's cwd; one that ended meanwhile (ENOENT) says nothing. */
export function linuxPartialWhy(links: { pid: number; code?: string }[]): string | undefined {
  if (links.some((l) => l.code === 'NOPROC')) return 'no /proc to read: the process list is partial (w8544)';
  const refused = links.filter((l) => l.code === 'EACCES' || l.code === 'EPERM');
  return refused.length ? `${refused.length} of this user's processes refuse a read of their working folder (pid ${refused[0].pid}; a Landlock fence): the process list is partial (w8544)` : undefined;
}

/** This process's integrity level from `whoami /groups` (machine/agentIntegrity.ts), or undefined when it cannot be read. */
function windowsIntegrity(): string | undefined {
  const whoami = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe');
  const r = spawnSync(whoami, ['/groups'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return r.status === 0 ? integrityOf(r.stdout ?? '') : undefined;
}

if (isMainModule(import.meta.filename)) {
  void (async () => {
    const [root, slot, holder, home] = process.argv.slice(2);
    if (!root || !slot || !/^slot\d+$/.test(slot)) {
      process.stderr.write('usage: ffuSlotTakeSweep.ts <worker root> <slot id>\n');
      process.exit(2);
    }
    try {
      const from = home === 'changed' || home === 'same' ? { holder: holder || undefined, homeChanged: home === 'changed' } : undefined;
      const r = await takeSweep({ root, slot, mode: liveTakeSweepMode(root), ...(from ? { from } : {}) });
      process.stderr.write(`${r.line}\n`, () => process.exit(0));
    } catch (e) {
      process.stderr.write(`ffu-slot take sweep (w8544): ${slot}: failed: ${(e as Error).message}\n`, () => process.exit(1));
    }
  })();
}
