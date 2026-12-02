// The machine standard (w7745, lothsahn: "Is Beast Maine get folder different than the other workers? How do we
// standardize the workers if there's a difference?"): one target value for each daemon feature switch and each portal
// non-sizing setting, per OS. Warn only: list_machines and every install, update or tools run say where a machine is off
// it, and nothing is changed. docs/machine-config.md "The standard (w7745)".
//
// Three rules decide what a machine may differ in:
// - Sizing (agents, editors, sandboxes, disk thresholds, a cache trim's kept builds): never compared (w6603).
// - OS capability: a switch that acts on one OS only (OS_KEYS) is compared only on that OS.
// - A machine's role (ROLE_KEYS): winCiFirst acts on LothDesktop only (WIN_CI_FIRST) and runnerPriority never enforces on
//   BEAST (runnerPriority.ts), so the value is left to the machine.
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
  licenseClientHeal: '"enforce"',
  runnerEnvHeal: '"warn"',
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
  slotClaudeHome: '"off"',
  helperHeal: '"on"',
  machineConfig: '"warn"',
  machineConfigWriters: '"warn"',
  editorGitPackages: '"warn"',
  longRuns: '"warn"',
  sandboxCacheTrim: 'on',
  unityMcpScopedHome: 'true',
  pinnedClaude: '"on"',
  ffuSlotLease: '"off"',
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
  // helperHeal and longRuns act on every OS (the portal's ssh key on a Mac or Linux; longRuns off refuses everywhere).
  unityMcpScopedHome: ['win32'],
  writeLock: ['linux'],
  writeLockExtra: ['linux'],
  transcriptLock: ['linux'],
  editorTmpdir: ['darwin', 'linux'],
  ciHookRestart: ['darwin', 'linux'],
  // macOS only logs a stale licensing client; Linux ends it (licenseHeal.ts).
  licenseClientHeal: ['linux'],
  pathFence: ['darwin', 'linux'],
  slotFence: ['darwin', 'linux'],
};

/** Switches whose value follows the machine's role, not its OS: never compared (see the header). */
export const ROLE_KEYS: ReadonlySet<string> = new Set(['winCiFirst', 'runnerPriority']);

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
  slotFence: { darwin: '"warn"', linux: '"warn"' },
  transcriptLock: { linux: '"on"' },
  editorTmpdir: { linux: '"on"' },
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
  'portal.belowNormal': { win32: 'on' },
};

/** Moves an update may make without a go: the w7745 brief asked for slot repos on every machine (idle sandboxes only). */
const NO_GO: ReadonlySet<string> = new Set(['portal.slotRepos']);

/** Values that are a weaker stage: a move to one of them never needs a go. */
const WEAK = new Set(['unset', 'off', '"off"', '"warn"', 'false']);

function forOs(v: string | Partial<Record<Os, string>> | undefined, os: Os): string | undefined {
  return typeof v === 'string' || v === undefined ? v : v[os];
}

function applies(key: string, os: Os): boolean {
  return !ROLE_KEYS.has(key) && (OS_KEYS[key] ?? ALL).includes(os);
}

/** The value a daemon runs by: its own, else the default (so "unset" and the default are one value). */
export function effectiveFlag(os: Os | undefined, key: string, value: string): string {
  if (value !== 'unset' || !os) return value;
  return forOs(FLAG_DEFAULTS[key], os) ?? value;
}

/** Whether a reported key takes part in the cross-machine comparison (w6603) on this OS. */
export function comparedOn(os: Os | undefined, key: string, value: string): boolean {
  if (UNREAD.has(value)) return false;
  if (!os) return true;
  const bare = key.replace(/^flag\./, '');
  return !(ROLE_KEYS.has(bare) || (OS_KEYS[bare] && !OS_KEYS[bare].includes(os)));
}

/** The standard value of a key on an OS, or undefined where the key does not apply there. */
export function standardOf(os: Os, key: string): string | undefined {
  const bare = key.replace(/^portal\./, '');
  if (key.startsWith('portal.')) return forOs(STANDARD[key], os);
  if (!applies(bare, os)) return undefined;
  return forOs(STANDARD[key], os) ?? forOs(FLAG_DEFAULTS[key], os);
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
export function standardGaps(os: Os | undefined, flags: Record<string, string> | undefined, portal?: Record<string, string>): StandardGap[] {
  if (!os) return [];
  const out: StandardGap[] = [];
  const check = (key: string, raw: string | undefined) => {
    if (raw === undefined || UNREAD.has(raw)) return;
    const std = standardOf(os, key);
    if (std === undefined) return;
    const value = key.startsWith('portal.') ? raw : effectiveFlag(os, key, raw);
    if (value === std) return;
    out.push({ key, value, standard: std, needsGo: !NO_GO.has(key) && !WEAK.has(std) });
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
