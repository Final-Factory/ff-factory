// A timed run on a play-only machine (w1946; lothsahn, 2026-10-23: "Can the portal do builds on one machine and then use
// this other with an exclusive lock for benchmarks?", then "File it: play-only timing machine, builds elsewhere,
// exclusive lock there"). A worker builds two (to four) players where it is; `timed_run` ships them to a play-only
// computer, which runs the game repo's interleaved A/B (scripts/bench/probe_ab_win.sh) under its own exclusive bench
// ticket and sends the logs back. Within lothsahn's rule ("I don't want a unilateral way into machines... just build
// scoped commands for the functionality needed"), the run is data, never a command: the player is the build's own
// finalfactory.exe, started from the machine's player slot with the fixed arguments below; a variant adds only -ff
// switches. This file is what the portal, the worker's daemon and the timing machine's daemon share.
import type { WorkPriority } from './types.ts';

/** One stretch of one file inside a piece. */
export interface PiecePart {
  /** The file's path inside the build folder, with forward slashes. */
  path: string;
  offset: number;
  length: number;
}

/**
 * What travels: a piece is the bytes of its parts one after another, at most PIECE_MAX_BYTES, named by its SHA-256. A big
 * file is cut into pieces of its own; small files are grouped. The same bytes are one piece wherever they come from, so a
 * second variant or a later run sends only what changed (the two big .resS files were the same in four of five BEAST
 * builds of 2026-10-23: 1.19 GB of a 1.86 GB player, measured).
 */
export interface Piece {
  sha256: string;
  size: number;
  parts: PiecePart[];
}

/** A player to time, as the timing machine rebuilds it. */
export interface TimedVariant {
  name: string;
  /** Its own -ff switches and -force-device-index N (timedArgsProblem), after the fixed arguments. */
  args: string[];
  /** Every file of the folder, for the check that nothing is missing after the pieces are laid out. */
  files: { path: string; size: number }[];
  pieces: Piece[];
}

/** The run's settings: those of probe_ab_win.sh, bounded. */
export interface TimedSettings {
  rounds: number;
  sampleS: number;
  settleS: number;
  dwellS: number;
  res: (typeof TIMED_RESOLUTIONS)[number];
}

/** What the portal sends the timing machine's daemon (`timed_run`). */
export interface TimedRunOrder {
  id: string;
  /** "w1891 RoundRobin belt output (worker 3f2a1b0c)": its bench ticket's `what`. */
  what: string;
  requests: string[];
  session: string;
  variants: TimedVariant[];
  /** The save every leg loads, an attachment the portal lets this machine fetch. */
  save: { id: string; name: string; size: number; sha256: string };
  /** Each piece's attachment id, by SHA-256. */
  pieceIds: Record<string, string>;
  settings: TimedSettings;
  /**
   * w4620: its request's priority when the portal sent it (frantic, urgent, high, normal, low). The daemon's queue starts the
   * highest first, oldest first within one; none (an older portal) counts as low. A raise later is the portal's step-back.
   */
  priority?: WorkPriority;
}

/** What the timing machine's daemon tells the portal of a run (protocol FromDaemon). */
export type TimedRunReport =
  | { type: 'timed_run_status'; id: string; state: 'queued' | 'fetching' | 'waiting' | 'running' | 'uploading'; line: string }
  | { type: 'timed_run_done'; id: string; ok: boolean; error?: string; summary: string; legs: LegSummary[]; result?: { name: string; size: number; sha256: string } }
  | { type: 'timed_run_result'; id: string; attachmentId?: string; error?: string };

/** One leg's numbers, from its player.log's last PerfSummary line (PerfProbe.cs). */
export interface LegSummary {
  variant: string;
  round: number;
  ok: boolean;
  /** Why it has no numbers (did not start, timed out, no PerfSummary), or what disturbed it. */
  note?: string;
  seconds: number;
  frameAvgMs?: number;
  frameP95Ms?: number;
  frameMaxMs?: number;
  fps?: number;
  ups?: number;
  hb?: number;
  /** The machine's mean CPU load during the leg (all cores), percent. */
  cpuPct?: number;
  /** w7026: the frame rate its player was held to (-ffFeelFps) by the machine's playerMaxFps; unset: not capped. */
  fpsCap?: number;
}

export const PIECE_MAX_BYTES = 64 * 1024 * 1024;
/** A file below this is grouped with others into pieces of up to GROUP_MAX_BYTES. */
export const SMALL_FILE_BYTES = 8 * 1024 * 1024;
export const GROUP_MAX_BYTES = 16 * 1024 * 1024;
export const MAX_VARIANTS = 4;
export const TIMED_RESOLUTIONS = ['1920x1080', '1280x720', '1280x800', '2560x1440'] as const;
/**
 * rounds 2 (w3711): lothsahn, 2026-10-26: "workers should avoid more than 2 tests on each before/after unless there's a
 * strong reason to suspect it's wrong". It was 4, twice that.
 */
export const TIMED_DEFAULTS: TimedSettings = { rounds: 2, sampleS: 20, settleS: 25, dwellS: 5, res: '1920x1080' };
/** Where a play-only machine keeps its players: the install's player slots, which its firewall step already allows (w576). */
export const TIMED_SLOTS = ['slot1-0', 'slot1-1'] as const;

/** Debug files a run needs no copy of: Burst's debug information folder and the .pdb files (63 MB for lib_burst_generated alone). */
export function skippedInBuild(rel: string): boolean {
  return rel.split('/').some((seg) => /_DoNotShip$/i.test(seg)) || /\.pdb$/i.test(rel);
}

/**
 * The pieces of a build folder's files (path order): each file of SMALL_FILE_BYTES or more is cut into pieces of its own,
 * the rest are packed in order into groups of up to GROUP_MAX_BYTES. Without hashes: the daemon fills them in as it reads.
 */
export function planPieces(files: { path: string; size: number }[]): Omit<Piece, 'sha256'>[] {
  const out: Omit<Piece, 'sha256'>[] = [];
  let group: PiecePart[] = [];
  let groupSize = 0;
  const flush = () => {
    if (group.length) out.push({ size: groupSize, parts: group });
    group = [];
    groupSize = 0;
  };
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    if (f.size >= SMALL_FILE_BYTES) {
      for (let off = 0; off < f.size; off += PIECE_MAX_BYTES) {
        const length = Math.min(PIECE_MAX_BYTES, f.size - off);
        out.push({ size: length, parts: [{ path: f.path, offset: off, length }] });
      }
      continue;
    }
    if (groupSize + f.size > GROUP_MAX_BYTES) flush();
    group.push({ path: f.path, offset: 0, length: f.size });
    groupSize += f.size;
  }
  flush();
  return out;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$/;
const SWITCH = /^-ff[A-Za-z][A-Za-z0-9]{0,63}$/;
const VALUE = /^[A-Za-z0-9_.:+-]{1,64}$/;
/** Switches the run sets itself: a variant may not move the save, the commands, the log or the quit. */
const OWN_SWITCH = /^-ff(Automation|SoloQuit|Solo|LoadSave|Bench)/i;
/** Bench switches that only place the player and move none of those (w2230: -ffBenchStartTile -1,-228, the Mall spot). */
const PLACEMENT_SWITCH = /^-ffBenchStartTile$/i;
/** A number or a comma list of them, negatives included (a tile "-1,-228"), as the value after a switch. */
const NUMBERS = /^-?\d+(\.\d+)?(,-?\d+(\.\d+)?){0,3}$/;
/**
 * w4740: a file of the build folder, by its path from that folder (`tour.json`, `tours/a.json`): the player starts in its
 * own folder on the timing machine (timedRunner.ts, spawn's cwd), so only such a path reaches the same file there.
 */
const RELATIVE_PATH = /^(?![\\/])(?![A-Za-z]:)[A-Za-z0-9_.+-]+([\\/][A-Za-z0-9_.+-]+){0,7}$/;
/** w4740: a path that names a file outside the build folder: absolute, a drive, or a `..` step. */
const OUTSIDE_PATH = /^([\\/]|[A-Za-z]:)|(^|[\\/])\.\.([\\/]|$)/;
const valueOk = (v: string) => !OUTSIDE_PATH.test(v) && ((VALUE.test(v) && !v.startsWith('-')) || NUMBERS.test(v) || RELATIVE_PATH.test(v));
const PATH_HELP = 'a timed run plays a copy of the build folder on the timing machine, from that folder: put the file in the build folder and pass its path from there (e.g. -ffDeckTour tour.json)';
/**
 * Unity's own player switches a variant may pass, each with the value it takes (w2456): -force-device-index picks the GPU
 * (Unity's adapter index, 0 = the first; w2320 times LothLaptop's integrated Radeon, Steam Deck class, beside its RTX 4070).
 */
const UNITY_SWITCHES: Record<string, RegExp> = { '-force-device-index': /^\d{1,2}$/ };

/**
 * Why a variant's own arguments are refused, or undefined: -ff switches, each optionally followed by one plain value (or
 * joined to it by `=`), a value being a word, a number or a path inside the build folder, and the Unity switches of
 * UNITY_SWITCHES with their value.
 */
export function timedArgsProblem(args: unknown): string | undefined {
  if (args === undefined) return undefined;
  if (!Array.isArray(args) || args.length > 8) return 'args: at most 8 strings';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (typeof a !== 'string') return 'args: strings only';
    const unity = Object.hasOwn(UNITY_SWITCHES, a) ? UNITY_SWITCHES[a] : undefined;
    if (unity) {
      const v = args[i + 1];
      if (typeof v !== 'string' || !unity.test(v)) return `args: ${a} takes a number after it (e.g. ${a} 1)`;
      i++;
      continue;
    }
    // w4740 (w4591): -ffFeatures=station-multiselect, the switch and its value in one argument, as the game also reads it.
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (SWITCH.test(name)) {
      if (OWN_SWITCH.test(name) && !PLACEMENT_SWITCH.test(name)) return `args: ${name} is set by the run itself (the save, the commands, the quit); only other -ff switches`;
      if (eq > 0) {
        const v = a.slice(eq + 1);
        if (OUTSIDE_PATH.test(v)) return `args: "${a.slice(0, 40)}" names a file outside the build folder; ${PATH_HELP}`;
        if (!valueOk(v)) return `args: "${a.slice(0, 40)}": its value is not a plain value, a number or a path in the build folder`;
      }
      continue;
    }
    const after = i > 0 && SWITCH.test(String(args[i - 1]));
    if (after && valueOk(a)) continue;
    if (after && OUTSIDE_PATH.test(a)) return `args: "${a.slice(0, 40)}" names a file outside the build folder; ${PATH_HELP}`;
    return `args: "${a.slice(0, 40)}" is not a -ff switch or a plain value after one (a timed run takes the game's own -ff switches, w1946, and -force-device-index N, w2456)`;
  }
  return undefined;
}

/** The settings from a tool call, within bounds, or why not. */
export function timedSettingsOf(a: Record<string, unknown>): TimedSettings | string {
  const n = (k: string, d: number, lo: number, hi: number) => {
    const v = a[k] === undefined ? d : Number(a[k]);
    return Number.isInteger(v) && v >= lo && v <= hi ? v : `${k}: a whole number from ${lo} to ${hi}`;
  };
  const rounds = n('rounds', TIMED_DEFAULTS.rounds, 1, 20);
  const sampleS = n('sample_s', TIMED_DEFAULTS.sampleS, 5, 300);
  const settleS = n('settle_s', TIMED_DEFAULTS.settleS, 5, 300);
  for (const v of [rounds, sampleS, settleS]) if (typeof v === 'string') return v;
  const res = a.res === undefined ? TIMED_DEFAULTS.res : String(a.res);
  if (!(TIMED_RESOLUTIONS as readonly string[]).includes(res)) return `res: one of ${TIMED_RESOLUTIONS.join(', ')}`;
  return { rounds: rounds as number, sampleS: sampleS as number, settleS: settleS as number, dwellS: TIMED_DEFAULTS.dwellS, res: res as TimedSettings['res'] };
}

/** A variant name, or why not. */
export function variantNameProblem(name: unknown): string | undefined {
  return typeof name === 'string' && NAME.test(name) ? undefined : `name "${String(name).slice(0, 30)}": 1-24 letters, digits, - or _`;
}

/** A leg's longest life: settle, the sample and its wait, the dwell, and 4 minutes to boot and load the save. */
export const legTimeoutS = (s: TimedSettings) => 240 + s.settleS + 2 * s.sampleS + 10 + s.dwellS;

/** A whole run's longest life, for the worker's check-in: every leg at its bound and 20 minutes for the pieces. */
export const runBoundMinutes = (s: TimedSettings, variants: number) => Math.ceil((s.rounds * variants * legTimeoutS(s)) / 60) + 20;

/**
 * The part of the bench queue's 30-minute exclusive turn (the game repo's bench_queue.py MAX_HOLD_MIN, w1832) a timed run on
 * a worker computer plans its legs into: no leg starts that would end past it, by the longest leg so far. The queue warns
 * at 25 minutes, so the run gives the ticket back before any warning and queues again for the rest (w1996). The longest
 * leg the settings allow (legTimeoutS at their maxima) fits in it, so the queue never takes a turn back mid-leg (w3398).
 */
export const TURN_PLAN_MS = 24 * 60_000;

/**
 * What a leg is planned at (w3711), not its kill timeout: the player's launch and the save's load (LEG_LAUNCH_PLAN_S), the
 * settle, the sample with its 10 s tail, the dwell. The probe samples while the run's own wait runs, so the sample counts
 * once: tr_eed9317cab's legs at sample 180 and settle 25 took 233 s each on lothlaptop (measured), where legTimeoutS is 640.
 */
export const LEG_LAUNCH_PLAN_S = 90;
export const legPlanS = (s: TimedSettings) => LEG_LAUNCH_PLAN_S + s.settleS + s.sampleS + 10 + s.dwellS;
/** lothsahn, 2026-10-26: "each test should be short: 5-10 minutes at most"; 2026-11-08 (w3711): "10 minute samples". */
export const LEG_PLAN_MAX_S = 10 * 60;
/** More rounds than this needs a stated reason (w3711; lothsahn: "unless there's a strong reason to suspect it's wrong"). */
export const ROUNDS_WITHOUT_REASON = 2;
/** The one exclusive lock a run may plan into without a reason (w1832: "at most 30 minutes"), as the runner plans a turn. */
export const RUN_PLAN_MAX_MS = TURN_PLAN_MS;
/** A whole run's planned play, every leg at legPlanS, in minutes (what a worker should quote, not runBoundMinutes). */
export const runPlanMinutes = (s: TimedSettings, variants: number) => Math.ceil((legOrder(Array.from({ length: variants }, (_, i) => `v${i}`), s.rounds).length * legPlanS(s)) / 60);

/**
 * Why the portal refuses a run's plan, or undefined (w3711). lothsahn, 2026-11-08: "106 minutes is super long. It should do
 * 10 minute samples and run no longer than 30m per lock." A leg planned past 10 minutes is refused; more than 2 rounds, or
 * a run planned past one exclusive lock, needs `reason` (then its legs play in turns, each queued again at the back).
 * Only the portal checks this: a daemon plays the order it was given.
 */
export function timedPlanProblem(s: TimedSettings, variants: number, reason?: unknown): string | undefined {
  const leg = legPlanS(s);
  if (leg > LEG_PLAN_MAX_S) return `a leg is planned at ${leg} s (${LEG_LAUNCH_PLAN_S} s launch and load + settle_s ${s.settleS} + sample_s ${s.sampleS} + 15 s), past the ${LEG_PLAN_MAX_S / 60}-minute cap on one sample (lothsahn: "10 minute samples"); shorten sample_s or settle_s`;
  const why = typeof reason === 'string' ? reason.trim() : '';
  if (why.length >= 20) return undefined;
  const legs = legOrder(Array.from({ length: variants }, (_, i) => `v${i}`), s.rounds).length;
  if (s.rounds > ROUNDS_WITHOUT_REASON) return `rounds ${s.rounds}: at most ${ROUNDS_WITHOUT_REASON} samples per side of a before/after unless you have a strong reason to suspect a result (lothsahn); run rounds ${ROUNDS_WITHOUT_REASON}, or say why in reason (a sentence)`;
  const planMs = legs * leg * 1000;
  if (planMs > RUN_PLAN_MAX_MS) {
    const fit = Math.max(1, Math.floor(RUN_PLAN_MAX_MS / (leg * 1000)));
    return `${legs} legs of about ${leg} s each (launch and load included) plan ${Math.ceil(planMs / 60_000)} minutes, past what one exclusive lock plays (${RUN_PLAN_MAX_MS / 60_000} minutes of its 30, before the 25-minute warning; lothsahn: "run no longer than 30m per lock"); ${fit} legs fit in one. Time fewer builds or rounds, or shorter samples, now; if you still need more, ask again afterwards with a new timed_run (it queues at the back), or say in reason why one run must hold all of them (its legs then play in turns of at most 30 minutes)`;
  }
  return undefined;
}

/**
 * How many exclusive turns a worker computer plays a run's legs in at most (w3398): every leg at its bound, as many whole
 * legs as fit in TURN_PLAN_MS per turn, at least one. Each turn after the first queues again at the back, so a run of
 * more than one turn can take longer than runBoundMinutes on a busy computer.
 */
export function runTurns(s: TimedSettings, variants: number): number {
  const perTurn = Math.max(1, Math.floor(TURN_PLAN_MS / (legTimeoutS(s) * 1000)));
  return Math.ceil(legOrder(Array.from({ length: variants }, (_, i) => `v${i}`), s.rounds).length / perTurn);
}

/**
 * The player's arguments for one leg: probe_ab_win.sh's (w565, w1628), so its tables read the logs as they are
 * (scripts/bench/probe_table.py, ab_stop.py): solo, the save, the perf probe after the settle, quit after the dwell.
 * Vsync and the frame cap are held off through FeelProbe as probe_ab_win.sh does by default (w6744; its CAPPED=1 note:
 * a capped leg reads the display's refresh, 16.7 ms on a 60 Hz screen, and hides any saving). The game takes the last
 * -ffFeelVsync/-ffFeelFps it is given (FeelProbe.cs), so a variant's own `-ffFeelVsync 1` still measures capped.
 * w7026: a machine's `playerMaxFps` ends the arguments with its own `-ffFeelFps <cap>` (a variant's lower fps kept).
 */
export function legArgs(s: TimedSettings, variant: Pick<TimedVariant, 'name' | 'args'>, round: number, saveName: string, logFile: string, playerMaxFps?: number): string[] {
  const [w, h] = s.res.split('x');
  return [
    '-screen-fullscreen', '0', '-screen-width', w, '-screen-height', h, '-ffNoBackgroundFpsCap',
    '-ffFeelProbe', '-ffFeelVsync', '0', '-ffFeelFps', '-1',
    '-ffAutomationRole', 'solo', '-ffAutomationSave', saveName, '-ffAutomationWriteReport', 'true', '-ffAutomationLabel', `probe-${variant.name}-${round}`,
    '-ffAutomationPostReadyCommand', `ffauto:wait|${s.settleS};ffauto:perf.sample|${s.sampleS}|20;ffauto:wait|${s.sampleS + 10}`,
    '-ffAutomationPostConnectDelayMs', String(s.dwellS * 1000), '-ffAutomationAutoQuit', 'true',
    '-logFile', logFile,
    ...variant.args,
    // w7026: after the variant's own, so the machine's cap is the last the game reads.
    ...(playerMaxFps !== undefined ? ['-ffFeelFps', String(legFpsCap(variant.args, playerMaxFps))] : []),
  ];
}

/** The frame rate the last `-ffFeelFps <n>` of `args` asks for if it is a positive number (-1 and 0 mean uncapped), else undefined. */
export function askedFps(args: readonly string[]): number | undefined {
  const i = args.lastIndexOf('-ffFeelFps');
  const n = i >= 0 && i + 1 < args.length ? Number(args[i + 1]) : NaN;
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * w7026: the frame rate a leg's player is held to when its machine caps players at `cap`: the cap, or the variant's own
 * when that is lower (a variant asking for -1, nothing or more does not beat the machine's cap).
 */
export function legFpsCap(variantArgs: readonly string[], cap: number): number {
  const asked = askedFps(variantArgs);
  return asked !== undefined && asked < cap ? asked : cap;
}

/**
 * w7026: the first of a machine's refused launch flags (Machine.playerRefusedArgs) that `args` holds as a token, compared
 * case-insensitively and whole (`-force-device-index` matches the token, not `-force-device-index=1`), or undefined.
 */
export function refusedArgIn(refused: readonly string[] | undefined, args: readonly string[] | undefined): string | undefined {
  if (!refused?.length || !args?.length) return undefined;
  const held = new Set(args.map((a) => String(a).toLowerCase()));
  return refused.find((r) => held.has(r.toLowerCase()));
}

/** w7026: why a run (or leg) with `flag` in a variant's arguments does not play on \`machine\`; the portal's refusal and the daemon's say it alike. */
export const refusedArgText = (machine: string, flag: string, variant?: string) =>
  `w7026: ${machine} never starts a player with ${flag}${variant ? ` (variant ${variant})` : ''}: its playerRefusedArgs lists it (a leg started with it powered the computer off); place the run on another computer, or take ${flag} out of the variant's args`;

/** w7026: the line the run's summary and each leg's launch.txt carry where a machine's playerMaxFps held the players' frame rate. */
export const fpsCapLine = (fps: number) => `frame rate capped at ${fps} by this machine's playerMaxFps (w7026)`;

/** Each round runs every variant once, the order reversed on even rounds (probe_ab_win.sh: drift falls on both arms). */
export function legOrder(names: string[], rounds: number): { variant: string; round: number }[] {
  const out: { variant: string; round: number }[] = [];
  for (let r = 1; r <= rounds; r++) for (const v of r % 2 === 0 ? [...names].reverse() : names) out.push({ variant: v, round: r });
  return out;
}

/** The numbers of a player.log's last PerfSummary line (PerfProbe.cs; probe_table.py reads the same), or undefined. */
export function perfSummaryOf(log: string): Pick<LegSummary, 'frameAvgMs' | 'frameP95Ms' | 'frameMaxMs' | 'fps' | 'ups' | 'hb'> | undefined {
  const line = log.split(/\r?\n/).filter((l) => l.includes('PerfSummary')).pop();
  if (!line) return undefined;
  const kv = Object.fromEntries([...line.matchAll(/([\w:.]+)=([\d.]+)/g)].map((m) => [m[1], Number(m[2])]));
  if (!Number.isFinite(kv.frameAvgMs)) return undefined;
  const pick = (k: string) => (Number.isFinite(kv[k]) ? kv[k] : undefined);
  return { frameAvgMs: kv.frameAvgMs, frameP95Ms: pick('frameP95Ms'), frameMaxMs: pick('frameMaxMs'), fps: pick('fps'), ups: pick('ups'), hb: pick('hb') };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs: number[]) => (xs.length > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean(xs)) ** 2, 0) / (xs.length - 1)) : 0);

/** The run's table: one line a leg, then each variant's mean ± SD of frameAvgMs and its spread as a share of the mean. */
export function summaryTable(legs: LegSummary[]): string {
  const f = (v: number | undefined, d = 2) => (v === undefined ? '-' : v.toFixed(d));
  const lines = ['variant\tround\tok\tframeAvgMs\tframeP95Ms\tfps\tups\tcpuPct\tseconds\tnote'];
  for (const l of legs) lines.push([l.variant, l.round, l.ok ? 'yes' : 'no', f(l.frameAvgMs), f(l.frameP95Ms), f(l.fps, 1), f(l.ups), f(l.cpuPct, 0), l.seconds, l.note ?? ''].join('\t'));
  lines.push('');
  for (const v of [...new Set(legs.map((l) => l.variant))]) {
    const xs = legs.filter((l) => l.variant === v && l.ok && l.frameAvgMs !== undefined).map((l) => l.frameAvgMs as number);
    lines.push(xs.length ? `${v}: n=${xs.length} frameAvgMs ${mean(xs).toFixed(3)} ± ${sd(xs).toFixed(3)} (SD ${((100 * sd(xs)) / mean(xs)).toFixed(2)}% of the mean)` : `${v}: no leg with numbers`);
  }
  // w7026: a machine's playerMaxFps held the players' frame rate: the table says so, as the legs' frame times depend on it.
  const caps = [...new Set(legs.map((l) => l.fpsCap).filter((c): c is number => c !== undefined))].sort((a, b) => a - b);
  if (caps.length) lines.push('', caps.map(fpsCapLine).join('; '));
  return lines.join('\n');
}
