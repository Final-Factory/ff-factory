// The machine standard (w7745, lothsahn: "Is Beast Maine get folder different than the other workers? How do we
// standardize the workers if there's a difference?"): one target value for each daemon feature switch and each portal
// non-sizing setting, per OS. Warn only: list_machines and every install, update or tools run say where a machine is off
// it, and nothing is changed. docs/machine-config.md "The standard (w7745)".
//
// Three rules decide what a machine may differ in:
// - Sizing (agents, editors, sandboxes, disk thresholds, a cache trim's kept builds): never compared (w6603).
// - OS capability: a switch that acts on one OS only (OS_KEYS) is compared only on that OS.
// - A machine's role (ROLE_KEYS): winCiFirst is controlled per Windows machine by daemon.json `winCiFirst` (w11403) and runnerPriority never enforces on
//   BEAST (runnerPriority.ts), so the value is left to the machine. ffuCacheShare is a prototype on LothDesktop alone
//   (w8814) until lothsahn decides its rollout.
// Everything else is drift: two machines of one OS on different values, or one machine off the standard.
//
// The standard value is the furthest stage that already runs on some machine of that OS, plus the end state the w7745
// brief named (slot repos on every machine, the machine config enforced). A switch nobody turned on stays at its
// default. A move to a stronger stage (on, enforce, move, refuse, a fence or an isolation) on a machine that never ran it
// needs lothsahn's go under his lockout rule (warn first, a tested way back, an independent review): it is reported as
// "needs a go" and is never made by an update.

import type { MachinePlatform } from './types.ts';

type Os = MachinePlatform;
const ALL: readonly Os[] = ['win32', 'darwin', 'linux'];

/**
 * What the daemon runs by when the key is unset, as `flagValue` writes it (JSON), so "unset" and its default compare equal.
 * Each was checked against the code that reads it by the independent review of PR #1866 (w7755); a per-OS object where
 * it differs. editorFence has none: unset is on for Windows, warn on macOS and off on Linux, with no value that writes warn.
 */
export const FLAG_DEFAULTS: Record<string, string | Partial<Record<Os, string>>> = {
  workerPrefFence: 'false',
  workerCaps: '"warn"',
  mediumAgentFolders: '"on"',
  mediumAgentCaches: '"warn"',
  sessionGitBash: '"on"',
  workerIntegrityLockGameData: 'false',
  workerTranscriptLabels: 'false',
  agentHosts: 'true',
  tray: 'true',
  foregroundLockGuard: 'true',
  leftovers: 'true',
  writeLock: 'false',
  transcriptLock: '"off"',
  editorTmpdir: '"off"',
  daemonTmpdir: '"on"',
  toolsDiskLock: '"warn"',
  winCiFirst: '"warn"',
  runnerOwnership: '"enforce"',
  runnerFirstMode: '"on"',
  ciHookRefresh: '"enforce"',
  ciHookInstall: '"enforce"',
  ciHookRestart: '"enforce"',
  runnerCpuEqual: '"enforce"',
  licenseClientHeal: '"enforce"',
  runnerEnvHeal: '"warn"',
  runnerListenerHeal: '"warn"',
  workerSsh: '"off"',
  runnerPlace: '"warn"',
  runnerStart: '"enforce"',
  pathFence: { win32: '"off"', darwin: '"on"', linux: '"on"' },
  storeLock: '"off"',
  updateLock: '"warn"',
  sharedLock: '"off"',
  hostRestage: '"warn"',
  liveRunGuard: '"warn"',
  workerIsolation: '"off"',
  readLog: '"warn"',
  slotFence: '"off"',
  ownTemp: '"off"',
  sandboxRootLock: '"warn"',
  ffuSlotsLock: '"warn"',
  slotClaudeHome: '"off"',
  helperHeal: '"on"',
  machineConfig: '"warn"',
  machineConfigWriters: '"warn"',
  editorGitPackages: '"warn"',
  longRuns: '"warn"',
  evalRuns: '"on"', // w8920: ff-eval, on unless daemon.json says off
  sandboxCacheTrim: 'on',
  unityMcpScopedHome: 'true',
  pinnedClaude: '"on"',
  ffuSlotLease: '"off"',
  // w8814: off everywhere; a prototype on LothDesktop only, set by hand (--ffu-cache-share on). No STANDARD or HEAL entry: nothing raises it.
  ffuCacheShare: '"off"',
  ffuTakeSweepMode: '"on"',
  ffuFirstSweepMode: '"on"',
  // w8942: unset reads trim (released ffu slot targets trimmed to the cap above the critical line, not deleted whole).
  ffuSlotLowMode: '"trim"',
  // w10337: unset reads on (server/installLeftovers.ts runnerFirstSettings).
  ffuFloorMode: '"on"',
  // w10337: unset reads on (machine/slotGrowthStop.ts).
  slotGrowthStopMode: '"on"',
  // w11819: unset reads warn (machine/slotGrowthHand.ts).
  slotGrowthHandMode: '"warn"',
  deadSlotCacheMode: '"on"',
  // w10379: unset reads warn (machine/slotCaches.ts idleSlotCacheFloorMode).
  idleSlotCacheFloorMode: '"warn"',
  // w10363: unset reads on (machine/ffuSlotAdmission.ts admissionModeOf).
  ffuTakeAdmissionMode: '"on"',
  runnerTargetMode: '"on"',
  deadLeftoversMode: '"on"',
  // w10356: unset reads on (runnerFirstSettings, server/installLeftovers.ts).
  ffuNestedTargetMode: '"on"',
  ffuUntaggedTargetMode: '"on"',
  // w10361: unset reads on (runnerFirstSettings, server/installLeftovers.ts).
  runnerTempMode: '"on"',
  oldToolsMode: '"on"',
  // w11366: unset reads on (runnerFirstSettings, server/installLeftovers.ts), except on m5 (MACHINE_FLAG_DEFAULTS).
  playerCacheMode: '"on"',
  smallLeavingsMode: '"on"',
  // w11317: unset reads end (reap proven orphaned OpenConsole.exe -Embedding, machine/leftovers.ts).
  openConsoleMode: '"end"',
  // w11484: unset reads log (say which windows a runner left open, close none, machine/terminalWindows.ts).
  terminalWindowsMode: '"log"',
  machineStandard: '"heal"',
};

/**
 * w11780: the defaults one machine runs by instead of FLAG_DEFAULTS, by machine id in lower case. The daemon decides them
 * by its own id (runnerFirstSettings, server/installLeftovers.ts); a test there compares both tables with it.
 */
export const MACHINE_FLAG_DEFAULTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // w11366: Ben's hold.
  m5: { playerCacheMode: '"warn"', smallLeavingsMode: '"warn"' },
};

/** Switches that act on some OSes only: not compared, and no standard, elsewhere. */
export const OS_KEYS: Record<string, readonly Os[]> = {
  workerFence: ['darwin'],
  workerPrefFence: ['darwin'],
  workerIntegrity: ['win32'],
  workerIntegrityAllow: ['win32'],
  workerIntegrityLockGameData: ['win32'],
  workerTranscriptLabels: ['win32'],
  tray: ['win32'],
  foregroundLockGuard: ['win32'],
  toolsDiskLock: ['win32'],
  winCiFirst: ['win32'],
  runnerPriority: ['win32'],
  openConsoleMode: ['win32'],
  terminalWindowsMode: ['win32'],
  // helperHeal and longRuns act on every OS (the portal's ssh key on a Mac or Linux; longRuns off refuses everywhere).
  unityMcpScopedHome: ['win32'],
  writeLock: ['linux'],
  writeLockExtra: ['linux'],
  transcriptLock: ['linux'],
  editorTmpdir: ['darwin', 'linux'],
  ciHookRestart: ['darwin', 'linux'],
  runnerCpuEqual: ['linux'],
  // macOS only logs a stale licensing client; Linux ends it (licenseHeal.ts).
  licenseClientHeal: ['linux'],
  pathFence: ['darwin', 'linux'],
  slotFence: ['darwin', 'linux'],
};

/** Switches whose value follows the machine's role, not its OS: never compared (see the header). */
export const ROLE_KEYS: ReadonlySet<string> = new Set(['winCiFirst', 'runnerPriority', 'ffuCacheShare']);

/** A probe's answer, not a setting: a helper the daemon has not read yet is never drift. */
const UNREAD = new Set(['unread', 'pending']);

/**
 * The standard, where it is not the default: daemon keys as `flagValue` JSON, portal keys (`portal.<name>`) as
 * `portalSettings` writes them. A key missing here is standard at its default (FLAG_DEFAULTS).
 */
export const STANDARD: Record<string, string | Partial<Record<Os, string>>> = {
  // The fences each OS runs its workers in (w5333, w5377): never moved by the machine config (FENCE_DAEMON_KEYS).
  workerFence: { darwin: '"seatbelt"' },
  workerIntegrity: { win32: '"low"' },
  writeLock: { linux: 'true' },
  // What m5 (macOS) and biscuit (Linux) run today (the ops worker's read for w7745, 2026-12-02; m3 was unreachable).
  workerPrefFence: { darwin: 'true' },
  editorFence: { darwin: 'true' },
  // w11505: lothsahn asked for enforcement on every computer.
  slotFence: { darwin: '"on"', linux: '"on"' },
  transcriptLock: { linux: '"on"' },
  editorTmpdir: '"on"',
  ownTemp: '"warn"',
  // On or enforce on some machine already (the same read): BEAST, LothDesktop, biscuit and m5.
  runnerEnvHeal: '"enforce"',
  updateLock: '"enforce"',
  slotClaudeHome: '"on"',
  sharedLock: '"on"',
  hostRestage: '"on"',
  workerIsolation: '"home+path"',
  // refuse on all four machines read (w7761 review: without it the line told them to drop the protection).
  workerSsh: '"refuse"',
  workerIntegrityLockGameData: { win32: 'true' },
  // On BEAST only today (storeLock waits for slot repos on every sandbox of a machine, w5614).
  runnerPlace: '"move"',
  storeLock: '"on"',
  workerTranscriptLabels: { win32: 'true' },
  // The w7745 brief's end state: an update heals a machine to its config, and every sandbox is a slot repo.
  machineConfig: '"enforce"',
  'portal.slotRepos': 'all',
  // w10397 (lothsahn, 2026-12-26: "run unity at normal priority.  These are build machines--if we want to use them we'll pause
  // the worker."): editors and builds run at Normal on every computer.
  'portal.belowNormal': 'off',
  // w8630 (lothsahn on w8507, 2026-12-06: "Yes, turn on the fixed cargo home per slot."): each ffu slot builds with its own
  // cargo home, so a slot taken by a worker of another sandbox keeps its dependencies built (docs/ffu-sandboxes.md "The lease").
  ffuSlotLease: '"on"',
};

/** Moves an update may make without a go: the w7745 brief asked for slot repos on every machine (idle sandboxes only). */
const NO_GO: ReadonlySet<string> = new Set(['portal.slotRepos']);

/** lothsahn's go of 2026-12-02 (the heal, below): the switches an install or update now raises by itself. */
function approved(key: string): boolean {
  return key in HEAL || key in PORTAL_HEAL_KEYS || key === 'machineConfig' || key === 'machineStandard';
}

/** Values that are a weaker stage: a move to one of them never needs a go. */
const WEAK = new Set(['unset', 'off', '"off"', '"warn"', 'false']);

function forOs(v: string | Partial<Record<Os, string>> | undefined, os: Os): string | undefined {
  return typeof v === 'string' || v === undefined ? v : v[os];
}

function applies(key: string, os: Os): boolean {
  return !ROLE_KEYS.has(key) && (OS_KEYS[key] ?? ALL).includes(os);
}

/** What the daemon of this machine runs by when the key is unset. */
function defaultOf(os: Os, key: string, id: string | undefined): string | undefined {
  return MACHINE_FLAG_DEFAULTS[id?.trim().toLowerCase() ?? '']?.[key] ?? forOs(FLAG_DEFAULTS[key], os);
}

/** The value a daemon runs by: its own, else its machine's default (so "unset" and the default are one value). */
export function effectiveFlag(os: Os | undefined, key: string, value: string, id: string | undefined): string {
  if (value !== 'unset' || !os) return value;
  return defaultOf(os, key, id) ?? value;
}

/** Whether a reported key takes part in the cross-machine comparison (w6603) on this OS. */
export function comparedOn(os: Os | undefined, key: string, value: string): boolean {
  if (UNREAD.has(value)) return false;
  if (!os) return true;
  const bare = key.replace(/^flag\./, '');
  return !(ROLE_KEYS.has(bare) || (OS_KEYS[bare] && !OS_KEYS[bare].includes(os)));
}

/** The standard value of a key on an OS (on machine `id`, where its default is its own), or undefined where the key does not apply there. */
export function standardOf(os: Os, key: string, id?: string): string | undefined {
  const bare = key.replace(/^portal\./, '');
  if (key.startsWith('portal.')) return forOs(STANDARD[key], os);
  if (!applies(bare, os)) return undefined;
  return forOs(STANDARD[key], os) ?? defaultOf(os, key, id);
}

export interface StandardGap {
  key: string;
  value: string;
  standard: string;
  /** A move to a stronger stage this machine never ran: lothsahn's go first (lockout rule). */
  needsGo: boolean;
}

/**
 * Where one machine is off its OS's standard: its daemon flags (`featureFlags`, as reported) and the portal's settings
 * (`portalSettings`). A key the daemon does not report (an older daemon) is left out, never guessed.
 */
export function standardGaps(os: Os | undefined, flags: Record<string, string> | undefined, portal?: Record<string, string>, id?: string): StandardGap[] {
  if (!os) return [];
  const out: StandardGap[] = [];
  const check = (key: string, raw: string | undefined) => {
    if (raw === undefined || UNREAD.has(raw)) return;
    const std = standardOf(os, key, id);
    if (std === undefined) return;
    const value = key.startsWith('portal.') ? raw : effectiveFlag(os, key, raw, id);
    if (value === std) return;
    out.push({ key, value, standard: std, needsGo: !NO_GO.has(key) && !approved(key) && !WEAK.has(std) });
  };
  for (const [k, v] of Object.entries(flags ?? {})) if (!k.startsWith('install.')) check(k, v);
  for (const [k, v] of Object.entries(portal ?? {})) check(`portal.${k}`, v);
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

/** "storeLock "off" (standard "on", needs a go); portal.slotRepos unset (standard all)", or undefined when on it. */
export function standardLine(gaps: StandardGap[]): string | undefined {
  if (!gaps.length) return undefined;
  return gaps.map((g) => `${g.key} ${g.value} (standard ${g.standard}${g.needsGo ? ', needs a go' : ''})`).join('; ');
}

// ---------------------------------------------------------------------------------------------------------------------
// The heal (w7745, lothsahn's go of 2026-12-02 on his go-list card). He said: "When you bring LothLaptop up to the other
// machine protections make sure it's done via the installer. We need the installer to handle all of this so that we can
// just install and every machine updates. No manual or ops worker changes for standard upgrade paths. The ops worker
// should only be used to resolve problems". So every install and update raises a machine to the switches below wherever
// it runs a weaker stage, and never lowers one. His answers to that card:
// - "Yes, enforce it on every machine, LothDesktop first after its stale file is refreshed." (machineConfig)
// - "Yes, turn the shared-folders lock on at BEAST and LothLaptop." (sharedLock)
// - "Yes, turn both on at each machine once its sandboxes are converted." (storeLock, runnerPlace)
// - "Yes, bring LothLaptop up to the other Windows machines on all of them." (updateLock, runnerEnvHeal, workerIsolation,
//   slotClaudeHome, workerSsh, workerIntegrityLockGameData)
// His answers on his second card (w7745, 2026-12-03):
// - "Yes, turn hostRestage on everywhere through the installer." (hostRestage)
// - "Yes, turn both on everywhere through the installer." (workerTranscriptLabels, and portal.belowNormal through the
//   machine config file's portal section: PORTAL_HEAL, which the portal takes from the file under enforce)
//   w10397 (his answer of 2026-12-26) turned portal.belowNormal's standard around: off on every machine.
// portal.slotRepos (the brief's own end state, no go needed: NO_GO) is raised the same way, through the file's portal
// section; the daemon then converts each sandbox only while it is idle or at a placement (machines.md "Slot repos (w5614)"),
// and storeLock and runnerPlace follow once no worktree is left.
// Not healed, so only reported: the fences (FENCE_DAEMON_KEYS and the macOS and Linux ones: never asked).
// The way back: `--machine-standard warn` on an install or update (daemon.json `machineStandard: "warn"`, carried by every
// update and kept in the machine config file), then the switch's own flag; an update's own flag always wins over the heal.

export type MachineStandardMode = 'warn' | 'heal';

/** daemon.json `machineStandard`: "warn" reports only; anything else (unset included) heals. */
export function machineStandardMode(v: unknown): MachineStandardMode {
  return v === 'warn' ? 'warn' : 'heal';
}

interface Heal {
  /** The value written, as daemon.json holds it. */
  to: unknown;
  /** The weaker stages it raises from (undefined: unset). Any other value is left alone, never guessed at. */
  from: readonly unknown[];
  /** The OSes it acts on (default every one). */
  os?: readonly Os[];
  /** Waits for slot repos: raised only once the main clone has no worktrees left (lothsahn: "once its sandboxes are converted"). */
  slotRepos?: true;
}

export const HEAL: Readonly<Record<string, Heal>> = {
  sharedLock: { to: 'on', from: [undefined, 'off', 'warn'] },
  storeLock: { to: 'on', from: [undefined, 'off', 'warn'], slotRepos: true },
  runnerPlace: { to: 'move', from: [undefined, 'off', 'warn'], slotRepos: true },
  updateLock: { to: 'enforce', from: [undefined, 'warn'] },
  runnerEnvHeal: { to: 'enforce', from: [undefined, 'off', 'warn'] },
  workerIsolation: { to: 'home+path', from: [undefined, 'off', 'configs', 'home', 'path', 'configs+path'] },
  slotClaudeHome: { to: 'on', from: [undefined, 'off', 'warn'] },
  workerSsh: { to: 'refuse', from: [undefined, 'off'] },
  workerIntegrityLockGameData: { to: true, from: [undefined, false], os: ['win32'] },
  hostRestage: { to: 'on', from: [undefined, 'warn'] },
  workerTranscriptLabels: { to: true, from: [undefined, false], os: ['win32'] },
  // w8630 (lothsahn, 2026-12-06: "Yes, turn on the fixed cargo home per slot."). The way back: --ffu-slot-lease off.
  ffuSlotLease: { to: 'on', from: [undefined, 'off'] },
  // w9594 (lothsahn, 2026-12-17: standing bounded build output on every machine): raise proven cleanup switches to "on" everywhere.
  ffuTakeSweepMode: { to: 'on', from: [undefined, 'off', 'warn'] },
  ffuFirstSweepMode: { to: 'on', from: [undefined, 'off', 'warn'] },
  deadSlotCacheMode: { to: 'on', from: [undefined, 'off', 'warn'] },
  runnerTargetMode: { to: 'on', from: [undefined, 'off', 'warn'] },
  // w10363 (lothsahn, 2026-12-23: "Yes, make it wait on every computer, as the m3 already does."). The way back: --ffu-take-admission warn.
  ffuTakeAdmissionMode: { to: 'on', from: [undefined, 'off', 'warn'] },
};

/**
 * The portal settings the heal raises (lothsahn, 2026-12-03: "Yes, turn both on everywhere through the installer."): written
 * into the machine config file's portal section by the install's or update's final write (machineConfigWrite), where the
 * portal takes a value that differs from its own (portalConfigSync). A value the portal itself holds (a person's
 * add_machine slot_repos off) is theirs: it wins over a healed one and goes back into the file. The key as the file holds it, and the list_machines
 * standard key it answers.
 */
export const PORTAL_HEAL: Readonly<Record<string, Heal & { standard: string }>> = {
  // w10397: false everywhere (true before, w7745). A file still holding the old standard's true is healed too; the portal's own
  // value wins over a healed one, so a person's add_machine unity_below_normal true stands (portalConfigSync).
  unityBelowNormal: { to: false, from: [undefined, true], standard: 'portal.belowNormal' },
  // w7745's brief: "slot repos everywhere". Only from unset: a person's 'new' or 'off' stays.
  slotRepos: { to: 'all', from: [undefined], standard: 'portal.slotRepos' },
};

const PORTAL_HEAL_KEYS: Readonly<Record<string, true>> = Object.fromEntries(Object.values(PORTAL_HEAL).map((h) => [h.standard, true]));

/**
 * The machine config file's portal section after the heal: each PORTAL_HEAL key still unset there set to the standard, on
 * the OSes it applies to. `heal` false (machineStandard warn, or a test install) changes nothing. What was raised, said.
 */
export function healPortalToStandard(os: Os, portal: Record<string, unknown> | undefined, o: { heal: boolean }): { portal: Record<string, unknown> | undefined; raised: string[] } {
  if (!o.heal) return { portal, raised: [] };
  const raised: string[] = [];
  const next = { ...(portal ?? {}) };
  for (const [k, h] of Object.entries(PORTAL_HEAL)) {
    if ((h.os && !h.os.includes(os)) || !h.from.includes(next[k])) continue;
    raised.push(`${k}: ${said(next[k])} -> ${said(h.to)}`);
    next[k] = h.to;
  }
  return { portal: raised.length ? next : portal, raised };
}

export interface HealResult {
  /** daemon.json after the heal. */
  daemon: Record<string, unknown>;
  /** What was raised: "sharedLock: off -> on". */
  raised: string[];
  /** What waits for slot repos: "storeLock (2 worktrees of the main clone left)". */
  waiting: string[];
  /** What an explicit flag holds below the standard (machineStandardKeep): "sharedLock \"off\"". */
  kept: string[];
}

const said = (v: unknown) => (v === undefined ? 'unset' : JSON.stringify(v));

/** daemon.json's `machineStandardKeep`: the switches an explicit flag lowered, which the heal leaves alone (w7780 review F1). */
export const KEEP_KEY = 'machineStandardKeep';

/** The keep list a daemon.json holds: HEAL keys and machineConfig only, anything else dropped. */
export function keptOf(daemon: Record<string, unknown>): string[] {
  const v = daemon[KEEP_KEY];
  return Array.isArray(v) ? [...new Set(v.filter((k): k is string => typeof k === 'string' && (k in HEAL || k === 'machineConfig')))].sort() : [];
}

/** The healed switches whose update flag has another name than their daemon.json key. */
const HEAL_FLAG_NAMES: Readonly<Record<string, string>> = {
  ffuTakeSweepMode: 'ffuTakeSweep',
  ffuFirstSweepMode: 'ffuFirstSweep',
  deadSlotCacheMode: 'deadSlotCache',
  runnerTargetMode: 'runnerTargetCap',
  ffuTakeAdmissionMode: 'ffuTakeAdmission',
};

/** What this run's own flags set a healed switch to, or undefined when they leave it alone. */
export function healFlag(flags: object, key: string): unknown {
  return (flags as Record<string, unknown>)[HEAL_FLAG_NAMES[key] ?? key];
}

/**
 * The keep list after this run's own flags (w7780 review F1: a switch turned off by its own flag stays off). A flag that sets
 * a healed switch to anything but its standard keeps it there; a flag that sets the standard gives it back to the heal.
 * `--machine-config warn` keeps the machine config off enforce the same way, `--machine-config enforce` gives it back.
 */
export function healKeep(daemon: Record<string, unknown>, flags: Record<string, unknown>): string[] {
  const keep = new Set(keptOf(daemon));
  for (const [k, h] of Object.entries(HEAL)) {
    const given = healFlag(flags, k);
    if (given === undefined) continue;
    if (given === h.to) keep.delete(k);
    else keep.add(k);
  }
  if (flags.machineConfig === 'warn') keep.add('machineConfig');
  else if (flags.machineConfig === 'enforce') keep.delete('machineConfig');
  return [...keep].sort();
}

/** daemon.json with its keep list set (the key dropped when empty). */
export function withKeep(daemon: Record<string, unknown>, keep: readonly string[]): Record<string, unknown> {
  const next = { ...daemon };
  if (keep.length) next[KEEP_KEY] = [...keep];
  else delete next[KEEP_KEY];
  return next;
}

/**
 * The heal an install or update makes to daemon.json (after the machine config's converge, before the run's own flags,
 * which win): each HEAL key on a weaker stage is raised to the standard. `heal` false (machineStandard warn, or a test
 * install) changes nothing. `worktrees`: the main clone's worktrees still there (storeLock's blockers).
 * `explicit`: the keys this run's own flags set, left to them. A key in daemon.json's keep list (healKeep) is left too.
 */
export function healToStandard(os: Os, daemon: Record<string, unknown>, o: { heal: boolean; worktrees: number; explicit?: readonly string[] }): HealResult {
  const out: HealResult = { daemon, raised: [], waiting: [], kept: [] };
  if (!o.heal) return out;
  const keep = keptOf(daemon);
  const next = { ...daemon };
  for (const [k, h] of Object.entries(HEAL)) {
    if ((h.os && !h.os.includes(os)) || o.explicit?.includes(k) || !h.from.includes(daemon[k])) continue;
    if (keep.includes(k)) {
      out.kept.push(`${k} ${said(daemon[k])}`);
      continue;
    }
    if (h.slotRepos && o.worktrees > 0) {
      out.waiting.push(`${k} (${o.worktrees} worktree${o.worktrees === 1 ? '' : 's'} of the main clone left)`);
      continue;
    }
    out.raised.push(`${k}: ${said(daemon[k])} -> ${said(h.to)}`);
    next[k] = h.to;
  }
  out.daemon = out.raised.length ? next : daemon;
  return out;
}

/** Whether the heal turns the machine config to enforce: heal on, the run sets no --machine-config, it is not on yet, and no flag kept it off. */
export function healTurnsConfigOn(daemon: Record<string, unknown>, o: { heal: boolean; flag?: string }): boolean {
  return o.heal && o.flag === undefined && daemon.machineConfig !== 'enforce' && !keptOf(daemon).includes('machineConfig');
}
