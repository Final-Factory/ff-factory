// Machine baseline (w6603, lothsahn: "every windows box should be the same, etc aside from sizing"): what a daemon reports
// of its tools and features, and where machines of one OS disagree. Warn only: the portal shows the differences
// (list_machines, the daemon's hello in its journal) and changes nothing.
//
// A difference is one of three kinds: sizing (agents, editors, sandboxes, RAM/CPU/disk thresholds: allowed and never
// reported here), an OS difference (allowed: machines are only compared with machines of their own OS) or drift (any
// other key on which two machines of one OS disagree).

import type { MachinePlatform } from './types.ts';
import { comparedOn, effectiveFlag } from './machineStandard.ts';

/** What one daemon reports (its hello's info.baseline). Values are short strings; "unset" where a key has no value. */
export interface MachineBaseline {
  /** Tool versions as the tool itself prints them (`git --version`, ...), or "missing" / "failed: <why>". */
  tools: Record<string, string>;
  /** The daemon's feature keys (FEATURE_KEYS), each as normalised JSON; paths under its root read <root>. */
  flags: Record<string, string>;
}

/**
 * w11762: the switches of what the computer's main (parent) daemon does for the whole computer, which it writes `off` into a project
 * daemon's file (machine/childDaemons.ts MACHINE_WIDE_OFF; a test keeps the two alike). A project daemon's own value of
 * one says nothing of the computer: what is in force is the main daemon's.
 */
export const PARENT_RUN_KEYS = ['winCiFirst', 'runnerPriority', 'runnerFirstMode', 'ffuFirstSweepMode', 'slotGrowthStopMode', 'slotGrowthHandMode', 'deadSlotCacheMode', 'idleSlotCacheFloorMode', 'runnerTargetMode', 'playerCacheMode', 'smallLeavingsMode', 'benchQuiet', 'ciHookRefresh', 'ciHookInstall', 'ciHookRestart', 'runnerCpuEqual', 'licenseClientHeal', 'runnerEnvHeal', 'runnerListenerHeal', 'runnerPlace', 'runnerStart', 'liveRunGuard', 'helperHeal'] as const;

/** w11762: a project daemon's reported baseline without the main daemon's switches: they are no drift of the computer. */
export function withoutParentRun<T extends { flags: Record<string, string> }>(b: T): T {
  return { ...b, flags: Object.fromEntries(Object.entries(b.flags).filter(([k]) => !(PARENT_RUN_KEYS as readonly string[]).includes(k))) };
}

/**
 * The daemon.json keys that turn features, fences and hardening on or off: the ones every machine of an OS should agree
 * on. Every other DaemonConfig key is in NON_FEATURE_KEYS (a test keeps the two lists covering it exactly).
 */
export const FEATURE_KEYS = [
  'workerFence',
  'workerPrefFence',
  'workerCaps',
  'workerIntegrity',
  'mediumAgentFolders',
  'mediumAgentCaches',
  'sessionGitBash',
  'workerIntegrityAllow',
  'workerIntegrityLockGameData',
  'workerTranscriptLabels',
  'editorFence',
  'agentHosts',
  'tray',
  'foregroundLockGuard',
  'leftovers',
  'openConsoleMode',
  'terminalWindowsMode',
  'writeLock',
  'writeLockExtra',
  'transcriptLock',
  'editorTmpdir',
  'uvWarmGuard',
  'daemonTmpdir',
  'toolsDiskLock',
  'winCiFirst',
  'runnerPriority',
  'runnerOwnership',
  'runnerFirstMode',
  'ffuFirstSweepMode',
  'ffuSlotLowMode',
  'ffuFloorMode',
  'slotGrowthStopMode',
  'slotGrowthHandMode',
  'ffuTakeSweepMode',
  'deadSlotCacheMode',
  'pausedClonesMode',
  'closedCloneRescueMode',
  'testReposAsideMode',
  'childFenceMode',
  'childGithubMode',
  'childProgram',
  'childRuleModes',
  'projectsWithoutSocketFence',
  'projectsWithoutWorkerFence',
  'closedCloneRepos',
  'closedTempPackMode',
  'unusedSeedMode',
  'idleSlotCacheFloorMode',
  'slotCacheLinks',
  'ffuTakeAdmissionMode',
  'runnerTargetMode',
  'deadLeftoversMode',
  'ffuNestedTargetMode',
  'ffuUntaggedTargetMode',
  'runnerTempMode',
  'oldToolsMode',
  'playerCacheMode',
  'smallLeavingsMode',
  'benchQuiet',
  'ciHookRefresh',
  'ciHookInstall',
  'ciHookRestart',
  'runnerCpuEqual',
  'licenseClientHeal',
  'runnerEnvHeal',
  'runnerListenerHeal',
  'workerSsh',
  'runnerPlace',
  'runnerStart',
  'pathFence',
  'storeLock',
  'updateLock',
  'sharedLock',
  'hostRestage',
  'liveRunGuard',
  'workerIsolation',
  'readLog',
  'slotFence',
  'ownTemp',
  'sandboxRootLock',
  'ffuSlotsLock',
  'slotClaudeHome',
  'ffuSlotLease',
  'ffuCacheShare',
  'machineStandard',
  'helperHeal',
  'machineConfig',
  'machineConfigWriters',
  'editorGitPackages',
  'longRuns',
  'evalRuns',
  'sandboxCacheTrim',
  'freezeWatch',
  'unityMcpScopedHome',
  'pinnedPortalHosts',
  'pinnedClaude',
] as const;

/**
 * The DaemonConfig keys left out of the baseline, on purpose. Identity and folders: env, extraRoots, portalUrl, id, token,
 * tokenFile, root, repoPath, claude, appDir, unityEditorRoot, unityPath, tempDir, maxEventsFile, unityMcpServer,
 * previousPortalUrl, relocatedAt, configFile, unitySlotsDir, slotQueueDir. Sizing and timing: maxSessions, sandboxes,
 * sandboxIdleStopMinutes, sessionSweep, cleanup, rustBuildJobs (w5768: the machine's cap on parallel rustc and linker jobs, set for the
 * machine its hardware limits, unset on the rest). One machine's own: hostGuard (the portal host's guard), voice (a GPU
 * machine's), ownRunners (its own CI runner folders, w6853), compileCache (its LAN cache server and disk size, w7864), updateOrigin (tests only).
 * A child daemon's (w8913 S3 / w10802): project, parentAdmission, parentRoot and parentAppDir, written by its parent (machine/childDaemons.ts childConfig).
 */
export const NON_FEATURE_KEYS = [
  'env', 'extraRoots', 'portalUrl', 'id', 'token', 'tokenFile', 'root', 'repoPath', 'claude', 'appDir', 'unityEditorRoot',
  'unityPath', 'tempDir', 'maxEventsFile', 'unityMcpServer', 'previousPortalUrl', 'relocatedAt', 'configFile',
  'unitySlotsDir', 'machineStandardKeep', 'slotQueueDir', 'maxSessions', 'sandboxes', 'rustBuildJobs', 'memGate', 'hangWatch', 'sandboxIdleStopMinutes', 'sessionSweep', 'cleanup',
  'hostGuard', 'voice', 'ownRunners', 'compileCache', 'updateOrigin', 'project', 'parentAdmission', 'parentRoot', 'parentAppDir', 'rpcKeyFile', 'sharedRoot', 'fullProfile',
] as const;

/** Feature keys whose value is sizing (sandboxCacheTrim's kept builds and GB): compared only as on, off or unset. */
const ON_OFF_KEYS: ReadonlySet<string> = new Set(['sandboxCacheTrim']);

/** The tools a daemon reports, in the order list_machines shows them. */
export const BASELINE_TOOLS = ['daemonNode', 'agentNode', 'claude', 'git', 'bash', 'gh', 'agy', 'shellcheck', 'gitleaks', 'python', 'agentPython', 'uv', 'rustc', 'cargo'] as const;

const MAX_VALUE = 160;
/** w8275: install.promptRules carries up to 12 rules (machine/helperBaseline.ts promptRulesValue), so it keeps more. */
export const PROMPT_RULES_MAX = 1600;

/** A value as one comparable string: JSON with sorted keys, the root and home written as <root> and <home>. */
export function flagValue(v: unknown, o: { root?: string; home?: string } = {}): string {
  if (v === undefined) return 'unset';
  let s = JSON.stringify(sortKeys(v)) ?? 'unset';
  for (const [dir, name] of [[o.root, '<root>'], [o.home, '<home>']] as const) {
    if (!dir) continue;
    for (const form of new Set([dir, dir.replace(/\\/g, '/'), JSON.stringify(dir).slice(1, -1)])) s = s.split(form).join(name);
  }
  return s.length > MAX_VALUE ? `${s.slice(0, MAX_VALUE - 1)}…` : s;
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  return v;
}

/** The daemon's feature flags from its config, normalised (FEATURE_KEYS). */
export function featureFlags(cfg: Record<string, unknown>, o: { root?: string; home?: string } = {}): Record<string, string> {
  return Object.fromEntries(FEATURE_KEYS.map((k) => [k, ON_OFF_KEYS.has(k) && cfg[k] !== undefined ? (cfg[k] === false ? 'off' : 'on') : flagValue(cfg[k], o)]));
}

/** The version in a tool's first output line ("git version 2.56.1.windows.1" -> "2.56.1.windows.1"), else the line. */
export function versionOf(out: string): string {
  // w8987: shellcheck's first line is its name; its version is on a `version: 0.11.0` line of its own.
  const named = out.split(/\r?\n/).find((l) => /^version:\s*\d/i.test(l.trim()));
  const line = named?.trim().replace(/^version:\s*/i, '') ?? out.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !/ExperimentalWarning|--trace-warnings/.test(l)) ?? '';
  const m = /v?(\d+\.\d+(?:\.\d+)?(?:[.\-+][0-9A-Za-z.]+)?)/.exec(line);
  return (m ? m[1] : line).slice(0, 60) || 'unknown';
}

export interface BaselineMachine {
  id: string;
  platform?: MachinePlatform;
  baseline?: MachineBaseline;
  /** The portal's own non-sizing sandbox settings for it (belowNormal, slotRepos, Library seed, commit check). */
  portal?: Record<string, string>;
}

/** One key on which machines of one OS disagree: each value and the machines that have it. */
export interface Drift {
  key: string;
  values: { value: string; machines: string[] }[];
}

/** What a tool reads as when its version check had no answer in time: nothing is known of it, least of all that it is broken (w11567). */
export const TOOL_UNREAD = 'not read (no answer in 15 s)';

/**
 * Where machines of one OS disagree, key by key (tools as tool.<name>, flags as flag.<name>, the portal's as
 * portal.<name>). Machines without a report are left out; a key only one machine reports is no drift.
 */
export function baselineDrift(machines: BaselineMachine[]): Map<MachinePlatform, Drift[]> {
  const out = new Map<MachinePlatform, Drift[]>();
  const byOs = new Map<MachinePlatform, BaselineMachine[]>();
  for (const m of machines) {
    if (!m.platform || (!m.baseline && !m.portal)) continue;
    byOs.set(m.platform, [...(byOs.get(m.platform) ?? []), m]);
  }
  for (const [os, ms] of byOs) {
    const keys = new Map<string, Map<string, string[]>>();
    const add = (key: string, value: string, id: string) => {
      const vals = keys.get(key) ?? new Map<string, string[]>();
      vals.set(value, [...(vals.get(value) ?? []), id]);
      keys.set(key, vals);
    };
    for (const m of ms) {
      for (const [k, v] of Object.entries(m.baseline?.tools ?? {})) if (v !== TOOL_UNREAD) add(`tool.${k}`, v, m.id);
      // A heal's declined date (w6913) is a machine's own history, not a setting: never compared across machines.
      // w7745: a key is compared by the value the daemon runs by (unset counts as its default), never on an OS it does
      // not act on or where it follows the machine's role, and a helper not read yet is no value.
      // w8275: a machine's Windows-prompt rules are its own list, never a setting to compare. w11595: nor is a project's tools state.
      for (const [k, v] of Object.entries(m.baseline?.flags ?? {})) if (k !== 'install.healDeclined' && k !== 'install.promptRules' && k !== PROJECT_TOOLS_FLAG && comparedOn(os, k, v)) add(`flag.${k}`, effectiveFlag(os, k, v, m.id), m.id);
      for (const [k, v] of Object.entries(m.portal ?? {})) add(`portal.${k}`, v, m.id);
    }
    const drifts: Drift[] = [];
    for (const [key, vals] of [...keys].sort(([a], [b]) => a.localeCompare(b))) {
      const reported = [...vals.values()].reduce((n, ids) => n + ids.length, 0);
      if (vals.size < 2 || reported < 2) continue;
      drifts.push({ key, values: [...vals].map(([value, ids]) => ({ value, machines: ids.sort() })).sort((a, b) => b.machines.length - a.machines.length || a.value.localeCompare(b.value)) });
    }
    if (drifts.length) out.set(os, drifts);
  }
  return out;
}

/**
 * The version each OS's tools are pinned to in this repo, which the installer and every update place in the root (w7004;
 * lothsahn, 2026-11-29: "Dependencies that the workers use like python and UV and such should be installed and updated
 * by the installer"): the daemon's and the agents' node (`AGENT_NODE`, server/agentNode.ts; FF_NODE_VERSION in
 * scripts/worker/tools.sh), the daemon's python (`DAEMON_PYTHON`, server/daemonPythonPin.ts; FF_PYTHON_VERSION) and the agents' (`agentPython`, the same
 * version, server/agentPython.ts, w7004 step 6), the
 * agents' git on Windows (`AGENT_GIT`, server/agentGit.ts), gh, uv and the Antigravity CLI agy (`PINNED_GH`, `PINNED_UV`, `PINNED_AGY` (w8014), `PINNED_SHELLCHECK` and `PINNED_GITLEAKS` (w8987), server/uvGhPin.ts, which the installer and the daemon place), and rustc and cargo
 * (the toolchain `PINNED_RUST`, server/rustPin.ts, which the installer's pinned rustup installs). Tests keep
 * each equal to its source. Claude Code (`claude`) is NOT pinned here (w10137: it tracks `@anthropic-ai/claude-agent-sdk`
 * automatically via `ClaudeSdkUpdater` and stays in `ROOT_TOOLS` so every machine still runs it from `ffw`, compared with
 * peers via `baselineDrift`). A tool with no pin here (claude, and git and bash on a Mac or Linux) is compared with its
 * peers only (`baselineDrift`).
 */
const UNIX_PINS = { daemonNode: '24.22.1', agentNode: '24.22.1', python: '3.13.17', agentPython: '3.13.17', gh: '2.106.0', agy: '1.5.30', shellcheck: '0.11.0', gitleaks: '8.30.1', uv: '0.13.10', rustc: '1.94.0', cargo: '1.94.0' };
export const PINNED_TOOLS: Record<MachinePlatform, Record<string, string>> = {
  win32: { ...UNIX_PINS, git: '2.56.1.windows.1' },
  darwin: UNIX_PINS,
  linux: UNIX_PINS,
};

/**
 * The tools each OS's agents and daemon are to run from the root (w7004), each reported with its `<tool>.from`
 * (`toolSource`): every baseline tool, except git and bash on a Mac or Linux, which have no portable build and come from
 * the system.
 */
export const ROOT_TOOLS: Record<MachinePlatform, readonly string[]> = {
  win32: ['daemonNode', 'agentNode', 'claude', 'git', 'bash', 'gh', 'agy', 'shellcheck', 'gitleaks', 'python', 'agentPython', 'uv', 'rustc', 'cargo'],
  darwin: ['daemonNode', 'agentNode', 'claude', 'gh', 'agy', 'shellcheck', 'gitleaks', 'python', 'agentPython', 'uv', 'rustc', 'cargo'],
  linux: ['daemonNode', 'agentNode', 'claude', 'gh', 'agy', 'shellcheck', 'gitleaks', 'python', 'agentPython', 'uv', 'rustc', 'cargo'],
};

/**
 * The oldest version of a system tool each OS's workers may run (w7004; lothsahn, 2026-11-30: "Keep the system's git and
 * have the drift check warn when a machine is below a minimum"): git on a Mac or Linux, which has no portable build to pin.
 * 2.39.0: what Apple's Command Line Tools and Debian 12 ship (2.39.5); FF Factory's own git calls need 2.30 (`git
 * maintenance`). Warn only (pinnedToolsLine).
 */
export const MIN_TOOLS: Record<MachinePlatform, Record<string, string>> = {
  win32: {},
  darwin: { git: '2.39.0' },
  linux: { git: '2.39.0' },
};

/** Whether version `v` is below `min`, by their first three numbers; undefined when `v` has none (missing, failed). */
export function belowMin(v: string, min: string): boolean | undefined {
  const nums = (s: string) => /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(s)?.slice(1, 4).map((n) => Number(n ?? 0));
  const a = nums(v);
  const b = nums(min)!;
  if (!a) return undefined;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

/** Where a tool's executable is (w7004): in the root or the daemon's folder, the user's profile, or elsewhere. */
export type ToolSource = 'ffw' | 'profile' | 'system';

/** The node each OS's daemon is to run on (w6603): its PINNED_TOOLS daemonNode. */
export const PINNED_DAEMON_NODE: Record<MachinePlatform, string> = {
  win32: PINNED_TOOLS.win32.daemonNode!,
  darwin: PINNED_TOOLS.darwin.daemonNode!,
  linux: PINNED_TOOLS.linux.daemonNode!,
};

/**
 * Warn only (w6603): "daemon node 22.17.0, not the pinned 24.22.1" when a daemon reports another node than its OS's pin,
 * else undefined. Nothing acts on it: the installer moves the daemon onto the pinned node.
 */
export function daemonNodePinLine(platform: MachinePlatform | undefined, baseline: MachineBaseline | undefined): string | undefined {
  const pin = platform ? PINNED_DAEMON_NODE[platform] : undefined;
  const own = baseline?.tools?.daemonNode;
  return pin && own && own !== pin ? `daemon node ${own}, not the pinned ${pin}` : undefined;
}

/**
 * Warn only (w7004): each tool off its OS's pin or not run from the root, in a line ("off the pins: claude 2.1.312, not
 * the pinned 2.1.323, from profile; uv from profile"), else undefined. A tool not reported, or reported missing with no
 * pin, is left out; a daemon before w7004 reports no `.from` and is checked on versions only. A system tool below its
 * MIN_TOOLS minimum is named too ("git 2.34.1, below the minimum 2.39.0"). Nothing acts on it.
 */
export function pinnedToolsLine(platform: MachinePlatform | undefined, baseline: MachineBaseline | undefined): string | undefined {
  if (!platform || !baseline?.tools) return undefined;
  const tools = baseline.tools;
  const pins = PINNED_TOOLS[platform];
  const names = [...new Set([...Object.keys(pins), ...ROOT_TOOLS[platform]])];
  const parts = names.flatMap((k) => {
    const v = tools[k];
    if (!v || v === TOOL_UNREAD) return [];
    const off = pins[k] && v !== pins[k] ? `, not the pinned ${pins[k]}` : '';
    const from = tools[`${k}.from`];
    const away = from && from !== 'ffw' && ROOT_TOOLS[platform].includes(k) ? ` from ${from}` : '';
    if (!off && !away) return [];
    return [off ? `${k} ${v}${off}${away ? `,${away}` : ''}` : `${k}${away}`];
  });
  const mins = MIN_TOOLS[platform];
  for (const k of Object.keys(mins)) {
    const v = tools[k];
    if (v && belowMin(v, mins[k]!)) parts.push(`${k} ${v}, below the minimum ${mins[k]}`);
  }
  return parts.length ? `off the pins: ${parts.join('; ')}` : undefined;
}

/** w11595: the flag a project's daemon on a shared computer reports on the main install's tools its workers run. */
export const PROJECT_TOOLS_FLAG = 'install.projectTools';
export const PROJECT_TOOLS_READY = 'ok';

/** w11595: "NOT READY for this project's work: ..." when a project's daemon reports a tool its workers need as missing, else undefined. */
export function projectToolsLine(flags: Record<string, string> | undefined): string | undefined {
  const v = flags?.[PROJECT_TOOLS_FLAG];
  if (!v || v === PROJECT_TOOLS_READY) return undefined;
  return `NOT READY for this project's work: its workers' tools are ${v} (w11595: they run the main install's; an update of the main install places them, and its daemon.log line "project tools" says why)`;
}

/** One machine's drift in a line ("tool.python 3.10.11 (beast: 3.12.10 lothdesktop)"), or undefined when none. */
export function driftLine(id: string, drifts: Drift[] | undefined): string | undefined {
  const mine = (drifts ?? []).filter((d) => d.values.some((v) => v.machines.includes(id)));
  if (!mine.length) return undefined;
  return mine
    .map((d) => {
      const own = d.values.find((v) => v.machines.includes(id))!.value;
      const others = d.values.filter((v) => !v.machines.includes(id)).map((v) => `${v.value} on ${v.machines.join(', ')}`);
      return `${d.key} ${own} (${others.join('; ')})`;
    })
    .join('; ');
}

/**
 * A daemon's reported baseline, kept only as short strings (at most 96 keys a side, 160 characters a value, PROMPT_RULES_MAX
 * for install.promptRules), else undefined. 96: a Windows daemon sends 57 feature keys and 8 install keys (w8275 made it 64
 * with install.promptRules, and then install.healDeclined was the 65th, dropped at 64).
 */
export function sanitizeBaseline(v: unknown): MachineBaseline | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const side = (x: unknown) =>
    Object.fromEntries(
      Object.entries(x && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : {})
        .filter(([k, val]) => /^[A-Za-z0-9_.-]{1,40}$/.test(k) && typeof val === 'string')
        .slice(0, 96)
        .map(([k, val]) => [k, (val as string).slice(0, k === 'install.promptRules' ? PROMPT_RULES_MAX : MAX_VALUE)]),
    );
  const b = v as Record<string, unknown>;
  return { tools: side(b.tools), flags: side(b.flags) };
}

/** The portal's own non-sizing sandbox settings of a machine, as BaselineMachine.portal compares them. */
export function portalSettings(p: { librarySeed?: string; belowNormal?: boolean; slotRepos?: string; commitCheck?: string } | null): Record<string, string> | undefined {
  if (!p) return undefined;
  return { librarySeed: p.librarySeed ? 'set' : 'unset', belowNormal: p.belowNormal ? 'on' : 'off', slotRepos: p.slotRepos ?? 'unset', commitCheck: p.commitCheck ?? 'on' };
}
