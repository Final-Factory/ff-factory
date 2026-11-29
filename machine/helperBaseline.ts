// The helper baseline (w6913; lothsahn: "THere should be one installer that does all the things and it just works"): what
// the worker installer's elevated step puts on a Windows computer outside its root, read as it is on the machine, not as
// root.json remembers it. A join that declined or skipped the prompt, an update that ran with nobody to answer it, a root
// move or a hand-made rule all leave root.json and the machine apart; this reads the machine. Read only and unelevated
// (Medium integrity reads Windows Firewall; a Low-integrity worker sees no rules, w6665), so the daemon's hello
// (machine/baseline.ts) and every update and tools run (scripts/worker/worker.ts) can say where a machine is off it.
// Warn only: nothing here changes a rule, a file or a key. The heal, one elevated prompt, is a later stage (helperHeal on).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentNodeExe, firewallCheckScript, parseFirewallCheck } from '../server/agentNode.ts';
import { ffuServerExes } from './ffuSlots.ts';

/** daemon.json `helperHeal` (`machine_update helper_heal`): off says nothing, warn (unset) reports, on is the heal (not built yet: runs as warn). */
export type HelperHealSetting = 'off' | 'warn' | 'on';

/** daemon.json `helperHeal` as a setting: "off" and "on" are kept; anything else (unset included) is "warn". */
export function helperHealSetting(v: unknown): HelperHealSetting {
  return v === 'off' || v === 'on' ? v : 'warn';
}

/** Windows' slot config (firewall.ps1 `$Config`), which player_slots.py and the game read for the slot root. */
export function winSlotConfig(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(env.ProgramData || 'C:\\ProgramData', 'FinalFactory', 'player-slots.json');
}

/** The programs the install's firewall rules name, as firewall.ps1 makes them (firewallArgs in worker.ts). */
export interface HelperPrograms {
  slots: string[];
  node: string;
  ffu: string[];
  unity: string[];
}

/** The install's programs: both players of each slot pair, the agents' node, ffu-server in each ffu slot and each Unity editor. */
export function helperPrograms(root: string, pairs: number, unity: string[]): HelperPrograms {
  const players = path.join(root, 'players');
  const slots = Array.from({ length: pairs }, (_, i) => [0, 1].map((p) => path.join(players, `slot${i + 1}-${p}`, 'player', 'finalfactory.exe'))).flat();
  return { slots, node: agentNodeExe(root), ffu: ffuServerExes(root), unity };
}

/**
 * The PowerShell that reads the helper baseline with no administrator rights: "sshd <status>" or "sshd none" (whether an
 * OpenSSH Server is installed; the portal's key is placed only where one is), then firewallCheckScript's lines for every
 * program, with the agents' node and ffu-server checked for tailnet only (w5581), and the player slots and the Unity
 * editors for the tailnet and the home network (w6948).
 */
export function helperBaselineScript(p: HelperPrograms, tmp: string): string {
  const sshd = `try { $s = Get-Service -Name sshd -ErrorAction Stop; "sshd $($s.Status)" } catch { 'sshd none' }\n`;
  return sshd + firewallCheckScript([...p.slots, p.node, ...p.ffu, ...p.unity], tmp, [p.node, ...p.ffu], [...p.slots, ...p.unity]);
}

/** What helperBaselineScript read, or undefined when its output could not be read. */
export interface HelperRead {
  sshd: boolean | undefined;
  /** Programs read with an allow rule ("ok <path>"). A program on neither list was not read, and is never taken as ok. */
  ok: string[];
  missing: string[];
  wide: string[];
  /** The address-checked programs (tailnet only, or tailnet and home network) whose rule addresses were read ("from <path> <addresses>", not "from <path> unread: ..."). */
  addressesRead: string[];
  /** The "from <path> unread: ..." lines: an address read that failed. */
  addressesFailed: string[];
  stale: number;
}

export function parseHelperBaseline(out: string): HelperRead | undefined {
  const seen = parseFirewallCheck(out);
  if (!seen) return undefined;
  const lines = out.replace(/\r/g, '').split('\n').map((l) => l.trim());
  const s = /^sshd (\S+)/m.exec(lines.join('\n'));
  const ok = lines.filter((l) => l.startsWith('ok ')).map((l) => l.slice(3));
  return { sshd: s ? s[1] !== 'none' : undefined, ok, missing: seen.missing, wide: seen.wide, addressesRead: seen.from.filter((f) => !/ unread: /.test(f)), addressesFailed: seen.from.filter((f) => / unread: /.test(f)), stale: seen.stale };
}

/** The slot config as the machine has it: ok when it points at this root's players folder with this many pairs. */
export function slotFileState(file: string, root: string, pairs: number, read: (f: string) => string = (f) => fs.readFileSync(f, 'utf8')): 'ok' | 'missing' | 'stale' {
  let j: { root?: unknown; count?: unknown };
  try {
    j = JSON.parse(read(file).replace(/^\uFEFF/, '')) as typeof j;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'stale';
  }
  if (!j || typeof j !== 'object') return 'stale';
  const want = path.win32.resolve(path.join(root, 'players')).toLowerCase();
  const have = typeof j.root === 'string' ? path.win32.resolve(j.root).toLowerCase() : '';
  return have === want && Number(j.count) === pairs ? 'ok' : 'stale';
}

/**
 * The machine baseline's install.* flags (w6603's baselineDrift compares them across the machines of one OS, and
 * helperDrift reads them against the baseline): "ok" when the machine has what the installer gives every Windows worker,
 * else what is off. `read` undefined: the firewall could not be read. `key`: root.json records the portal's key (the
 * administrators' key file is unreadable unelevated). `slotFile` undefined: not checked (a test install's suffixed groups
 * write no slot config).
 */
export function helperFlags(p: HelperPrograms, read: HelperRead | undefined, key: boolean, slotFile: 'ok' | 'missing' | 'stale' | undefined): Record<string, string> {
  const has = (list: string[], e: string) => list.some((m) => m.toLowerCase() === e.toLowerCase());
  // An address-checked program is narrow only when its rule's addresses were read and none is outside what it may take:
  // the tailnet for the node and ffu-server (w5581), the tailnet and LocalSubnet for the slots and editors (w6948).
  const narrowRead = (e: string) => !!read && read.addressesRead.some((f) => f.toLowerCase().startsWith(`${e.toLowerCase()} `));
  // An address read that failed prints "wide" then "from <path> unread: ..." (firewallCheckScript's catch): unread, not open.
  const addrFailed = (e: string) => !!read && read.addressesFailed.some((f) => f.toLowerCase().startsWith(`${e.toLowerCase()} `));
  const of = (list: string[], narrow = false) => {
    if (!read) return 'unread';
    const off = list.filter((e) => has(read.missing, e)).length;
    if (off) return `missing ${off} of ${list.length}`;
    const wide = narrow ? list.filter((e) => has(read.wide, e) && !addrFailed(e)).length : 0;
    if (wide) return `any address ${wide} of ${list.length}`;
    const unread = list.filter((e) => !has(read.ok, e) || (narrow && !narrowRead(e))).length;
    return unread ? `unread ${unread} of ${list.length}` : 'ok';
  };
  const node = !read ? 'unread' : has(read.missing, p.node) ? 'missing' : addrFailed(p.node) ? 'unread' : has(read.wide, p.node) ? 'any address' : has(read.ok, p.node) && narrowRead(p.node) ? 'tailnet' : 'unread';
  return {
    'install.nodeRule': node,
    'install.slotRules': of(p.slots, true),
    'install.ffuRules': of(p.ffu, true),
    'install.unityRules': of(p.unity, true),
    ...(slotFile ? { 'install.slotFile': slotFile } : {}),
    // The administrators' key file is unreadable unelevated, so a placed key is root.json's record of it, said so.
    'install.portalSsh': key ? 'ok (recorded in root.json)' : read?.sshd === undefined ? 'unread' : read.sshd ? 'missing (sshd runs, no key)' : 'ok (no sshd)',
  };
}

/** The flags helperFlags writes (an older daemon's install.firewallGroups and yes/no portalSsh are not read as drift). */
export const HELPER_KEYS = ['install.nodeRule', 'install.slotRules', 'install.ffuRules', 'install.unityRules', 'install.slotFile', 'install.portalSsh'];

/**
 * w6948's warn stage: a player-slot or Unity-editor rule open wider than the tailnet and the home network. firewall.ps1
 * still makes those rules from any address, so making the helpers again cannot fix it: it is said (homeRuleWarnings) but
 * kept out of helperDrift, which the heal acts on, until the enforce stage narrows the rules firewall.ps1 makes.
 */
const warnOnly = (k: string, v: string) => (k === 'install.slotRules' || k === 'install.unityRules') && v.startsWith('any address');

/** The install.* flags off the baseline: each "<flag> <value>" whose value is not ok (tailnet for the node rule). */
export function helperDrift(flags: Record<string, string>): string[] {
  return Object.entries(flags)
    .filter(([k, v]) => HELPER_KEYS.includes(k) && !warnOnly(k, v) && !(v === 'ok' || v.startsWith('ok ') || (k === 'install.nodeRule' && v === 'tailnet')))
    .map(([k, v]) => `${k.slice('install.'.length)} ${v}`);
}

/** w6948 (warn only): "slotRules any address 6 of 6", "unityRules any address 1 of 1": rules wider than tailnet+LocalSubnet. */
export function homeRuleWarnings(flags: Record<string, string>): string[] {
  return Object.entries(flags)
    .filter(([k, v]) => warnOnly(k, v))
    .map(([k, v]) => `${k.slice('install.'.length)} ${v}`);
}

/**
 * The update's and tools run's line (warn stage): undefined when nothing is off or helperHeal is off. Says what the heal
 * would do, so a person reading the log knows nothing was changed.
 */
export function helperDriftLine(drift: string[], heal: HelperHealSetting): string | undefined {
  if (heal === 'off' || !drift.length) return undefined;
  const on = heal === 'on' ? 'helper_heal on asked, but the heal is not built yet, so this runs as warn; ' : '';
  const what = drift.every((d) => / unread/.test(d)) ? 'could not read what the installer gives every Windows worker' : 'this machine is off what the installer gives every Windows worker';
  return `WARNING: helper baseline (w6913, warn only): ${what}: ${drift.join(', ')}. ${on}Nothing was changed; the heal (one elevated prompt) is a later stage. Silence: machine_update helper_heal off.`;
}

/** The list_machines line (w6913): "helpers off the baseline: nodeRule any address, ..." for a Windows machine, else undefined. */
export function helperBaselineLine(platform: string | undefined, flags: Record<string, string> | undefined): string | undefined {
  // Only a daemon that reads the machine (install.nodeRule) is judged: an older one's root.json counts say nothing of it.
  if (platform !== 'win32') return undefined;
  // A hello whose read had not finished says so, never nothing (nothing reads as "all ok").
  if (flags?.['install.helpers'] === 'pending') return 'helpers not read yet (w6913): the firewall read outlasted the hello; the next hello brings it';
  if (!flags?.['install.nodeRule']) return undefined;
  const drift = [...helperDrift(flags), ...homeRuleWarnings(flags)];
  return drift.length ? `helpers off the baseline (w6913, warn only): ${drift.join(', ')}` : undefined;
}

/**
 * The Unity editors on this computer (the Hub's lists, its default and chosen install folders), whose play mode needs an
 * allow rule (firewall.ps1 -UnityExe). Moved here from worker.ts so the daemon reads the same list (w6913).
 */
export function unityEditors(home = os.homedir(), platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const isWin = platform === 'win32';
  const out = new Set<string>();
  const hub = isWin ? path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), 'UnityHub') : path.join(home, 'Library', 'Application Support', 'UnityHub');
  for (const f of ['editors-v2.json', 'editors.json']) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(hub, f), 'utf8')) as { data?: { location?: string[] | string }[] } | Record<string, { location?: string[] | string }>;
      const list = Array.isArray((j as { data?: unknown }).data) ? (j as { data: { location?: string[] | string }[] }).data : Object.values(j);
      for (const e of list) for (const loc of [e?.location ?? []].flat()) if (loc && fs.existsSync(loc)) out.add(loc);
    } catch {
      // no such list
    }
  }
  const roots = isWin ? [path.join(env.ProgramFiles ?? 'C:\\Program Files', 'Unity', 'Hub', 'Editor')] : ['/Applications/Unity/Hub/Editor'];
  // The install location chosen in the Hub (LothDesktop: C:\Program Files\Unity\Editor), as machine/unity.ts editorBinary reads it.
  try {
    const chosen = JSON.parse(fs.readFileSync(path.join(hub, 'secondaryInstallPath.json'), 'utf8')) as unknown;
    if (typeof chosen === 'string' && chosen.trim()) roots.push(chosen.trim());
  } catch {
    // no choice made
  }
  for (const r of roots) {
    try {
      for (const v of fs.readdirSync(r)) {
        const exe = isWin ? path.join(r, v, 'Editor', 'Unity.exe') : path.join(r, v, 'Unity.app');
        if (fs.existsSync(exe)) out.add(exe);
      }
    } catch {
      // no Hub folder
    }
  }
  return [...out].filter((p) => (isWin ? /unity\.exe$/i.test(p) : true));
}

/**
 * Reads this Windows computer's helper baseline: the install.* flags (helperFlags). `ps` runs a PowerShell script and
 * answers its output (throws when it fails). Off Windows: {} (Mac and Linux have no helpers outside the root to read; the
 * slot config and supervisor are rewritten by every install, w6913's audit).
 */
export async function readHelperBaseline(o: { root: string; pairs: number; key: boolean; ps: (script: string) => Promise<string>; platform?: NodeJS.Platform; suffix?: string; unity?: string[]; env?: NodeJS.ProcessEnv; read?: (f: string) => string }): Promise<Record<string, string>> {
  if ((o.platform ?? process.platform) !== 'win32') return {};
  const p = helperPrograms(o.root, o.pairs, o.unity ?? unityEditors(undefined, 'win32', o.env));
  const out = await o.ps(helperBaselineScript(p, path.join(o.root, 'tmp'))).catch(() => '');
  return helperFlags(p, parseHelperBaseline(out), o.key, o.suffix ? undefined : slotFileState(winSlotConfig(o.env), o.root, o.pairs, o.read));
}
