// The helper baseline (w6913; lothsahn: "THere should be one installer that does all the things and it just works"): what
// the worker installer's elevated step puts on a Windows computer outside its root, read as it is on the machine, not as
// root.json remembers it. A join that declined or skipped the prompt, an update that ran with nobody to answer it, a root
// move or a hand-made rule all leave root.json and the machine apart; this reads the machine. Read only and unelevated
// (Medium integrity reads Windows Firewall; a Low-integrity worker sees no rules, w6665), so the daemon's hello
// (machine/baseline.ts) and every update and tools run (scripts/worker/worker.ts) can say where a machine is off it.
// Read only: nothing here changes a rule, a file or a key. The heal (helperHeal on, the default) is the installer's: an
// update that finds drift makes the helpers again in its one elevated prompt (scripts/worker/worker.ts, helperAsks.ts).

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startCheck } from '../server/startChecks.ts';
import { PROMPT_RULES_MAX } from '../shared/machineBaseline.ts';
import { type PromptRule, agentNodeExe, firewallCheckScript, parseFirewallCheck, parsePromptRules } from '../server/agentNode.ts';
import { ffuServerExes } from './ffuSlots.ts';
import { GAME_PORTS_NONE, GAME_PORTS_OK, readGamePorts } from './gamePorts.ts';

/**
 * daemon.json `helperHeal` (`machine_update helper_heal`): on (unset) is the heal, an update that finds the machine off
 * the baseline makes the helpers again in one administrator prompt (lothsahn, w6913: "One admin prompt that fixes
 * everything; if declined, don't ask again until something new is missing"); warn only reports; off says nothing.
 */
export type HelperHealSetting = 'off' | 'warn' | 'on';

/**
 * daemon.json `helperHeal` as a setting: unset or "on" is "on"; "off" is kept; any other value (a typo such as "Warn")
 * is "warn", so a setting nobody meant never turns the heal on (w6913 seventh review, the lockout rule).
 */
export function helperHealSetting(v: unknown): HelperHealSetting {
  if (v === undefined || v === null || v === 'on') return 'on';
  return v === 'off' ? 'off' : 'warn';
}

/**
 * The heal's record of a declined or failed prompt (w6913): `<root>/helper-heal.json`, `{ at, why, items }`, items the
 * drift it asked to fix (helperDrift's words). Written by the installer only (scripts/worker/helperAsks.ts); the daemon
 * reads it for the machine's card.
 */
export const healRecordFile = (root: string) => path.join(root, 'helper-heal.json');
export type HealRecord = { at: string; why: string; items: string[] };

/** The heal's record, or undefined when there is none or it cannot be read. */
export function readHealRecord(root: string, read: (f: string) => string = (f) => fs.readFileSync(f, 'utf8')): HealRecord | undefined {
  try {
    const j = JSON.parse(read(healRecordFile(root)).replace(/^\uFEFF/, '')) as Partial<HealRecord> | null;
    if (!j || typeof j.at !== 'string') return undefined;
    return { at: j.at, why: typeof j.why === 'string' ? j.why : '', items: Array.isArray(j.items) ? j.items.filter((x): x is string => typeof x === 'string') : [] };
  } catch {
    return undefined;
  }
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

/** w9743: what defender.ps1 verified and wrote into root.json for the worker's Dev Drive. */
export interface DevDriveDefenderRecord {
  letter: string;
  paths: string[];
  devDrive: boolean;
  trusted: boolean;
  performanceMode: boolean;
  excluded: boolean;
  defenderAvailable?: boolean;
  checkedAt: string;
}

/**
 * The PowerShell that reads the helper baseline with no administrator rights: "sshd <status>" or "sshd none" (whether an
 * OpenSSH Server is installed; the portal's key is placed only where one is), Microsoft Defender Performance Mode and
 * exclusions when readable unelevated (w9743), then firewallCheckScript's lines for every
 * program, with the agents' node and ffu-server checked for tailnet only (w5581), and the player slots and the Unity
 * editors for the tailnet and the home network (w6948).
 */
export function helperBaselineScript(p: HelperPrograms, tmp: string, root?: string): string {
  const sshd = `try { $s = Get-Service -Name sshd -ErrorAction Stop; "sshd $($s.Status)" } catch { 'sshd none' }\n`;
  const defender = `try { $mp = Get-MpPreference -ErrorAction Stop; if ($null -ne $mp.PSObject.Properties['PerformanceModeStatus']) { "defender-perf $($mp.PerformanceModeStatus)" }; $ep = @($mp.ExclusionPath | Where-Object { $_ -and $_ -notmatch '^N/A' }); if ($ep.Count) { "defender-excl $($ep -join ';')" } else { 'defender-excl hidden-or-none' } } catch { "defender-unread $($_.Exception.Message -replace '\\s+',' ')" }\n`;
  // w9801: the root volume's file system, so a root on its own ReFS drive (BEAST's F:\\ffw) is checked like a Dev Drive.
  // w9852: .NET's DriveInfo as a fallback, which reads the file system without the storage CIM provider Get-Volume uses.
  const rootLetter = root ? /^([A-Za-z]):/.exec(root)?.[1] : undefined;
  const rootFs = rootLetter ? `try { $v = Get-Volume -DriveLetter '${rootLetter}' -ErrorAction Stop; "rootfs $($v.FileSystem)" } catch { try { "rootfs $(([System.IO.DriveInfo]'${rootLetter}:\\').DriveFormat)" } catch { 'rootfs unread' } }\n` : '';
  return sshd + defender + rootFs + firewallCheckScript([...p.slots, p.node, ...p.ffu, ...p.unity], tmp, [p.node, ...p.ffu], [...p.slots, ...p.unity], p.unity, true);
}

/** What helperBaselineScript read, or undefined when its output could not be read. */
export interface HelperRead {
  sshd: boolean | undefined;
  /** w9743: Get-MpPreference PerformanceModeStatus (1 = Enabled, 0 = Disabled in PowerShell), when readable. */
  defenderPerf?: number;
  /** w9743: Get-MpPreference ExclusionPath (lowercase, trailing-backslash-trimmed), or 'hidden-or-none' when empty/hidden unelevated. */
  defenderExcl?: string[] | 'hidden-or-none';
  /** w9743: error message when Get-MpPreference threw unelevated. */
  defenderUnread?: string;
  /** w9801: the root volume's file system (Get-Volume), when read. */
  rootFs?: string;
  /** Programs read with an allow rule ("ok <path>"). A program on neither list was not read, and is never taken as ok. */
  ok: string[];
  missing: string[];
  /** w8275: the Windows-prompt Allow rules on a finalfactory.exe or Unity.exe outside the install's groups ("prompt ..."). Optional: an older read has none. */
  prompts?: PromptRule[];
  /** w8386: the missing ones an enabled Block rule beats ("blocked <path>"), a Windows prompt's rule outside the installer's groups. Optional: an older read has none. */
  blocked?: string[];
  /** w8386: the programs not on disk ("absent <path>"), never counted for or against. Optional: an older read has none. */
  absent?: string[];
  wide: string[];
  /** w8248: the slots and editors with an allow rule from LocalSubnet on the Public profile ("public <path>"). */
  public: string[];
  /** w8276: the slots and editors whose allow rules lack one half of firewall.ps1's pair ("half <path>"). Optional: an older read has none. */
  half?: string[];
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
  const joined = lines.join('\n');
  const s = /^sshd (\S+)/m.exec(joined);
  const dp = /^defender-perf (\d+)/m.exec(joined);
  const de = /^defender-excl (.+)$/m.exec(joined);
  const du = /^defender-unread (.+)$/m.exec(joined);
  const rf = /^rootfs (\S+)$/m.exec(joined);
  // w9852: unelevated, Windows 11 answers ExclusionPath with the one string "N/A: Must be an administrator to view
  // exclusions"; any entry that is not a drive or UNC path means the list was hidden, never a real exclusion list.
  const exclList = de && de[1] !== 'hidden-or-none' ? de[1].split(';').map((x) => x.trim().replace(/\\+$/, '').toLowerCase()).filter(Boolean) : [];
  const defenderExcl = de ? (de[1] === 'hidden-or-none' || !exclList.length || exclList.some((x) => !/^([a-z]:|\\\\)/i.test(x)) ? 'hidden-or-none' as const : exclList) : undefined;
  const ok = lines.filter((l) => l.startsWith('ok ')).map((l) => l.slice(3));
  // Only a running service counts (w6913 review): the installer's own test is that an sshd answers (worker.ts sshdAnswers),
  // and a stopped one (OpenSSH Server installed and left Manual) gets no key, so judging it "missing" would ask every update.
  return {
    sshd: s ? s[1] === 'Running' : undefined,
    ...(dp ? { defenderPerf: Number(dp[1]) } : {}),
    ...(defenderExcl !== undefined ? { defenderExcl } : {}),
    ...(du ? { defenderUnread: du[1] } : {}),
    ...(rf && rf[1] !== 'unread' ? { rootFs: rf[1] } : {}),
    ok, missing: seen.missing, blocked: seen.blocked, absent: seen.absent, wide: seen.wide, public: seen.public, half: seen.half, prompts: parsePromptRules(out), addressesRead: seen.from.filter((f) => !/ unread: /.test(f)), addressesFailed: seen.from.filter((f) => / unread: /.test(f)), stale: seen.stale,
  };
}

/** The slot config as the machine has it: ok when it points at this root's players folder with this many pairs. */
export function slotFileState(file: string, root: string, pairs: number, read: (f: string) => string = (f) => fs.readFileSync(f, 'utf8'), platform: NodeJS.Platform = 'win32'): 'ok' | 'missing' | 'stale' {
  let j: { root?: unknown; count?: unknown };
  try {
    j = JSON.parse(read(file).replace(/^\uFEFF/, '')) as typeof j;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'stale';
  }
  if (!j || typeof j !== 'object') return 'stale';
  // Windows paths compare without case; a Mac's or Linux PC's as written (w6913 Mac/Linux read).
  const p = platform === 'win32' ? path.win32 : path.posix;
  const norm = (x: string) => (platform === 'win32' ? p.resolve(x).toLowerCase() : p.resolve(x));
  const want = norm(p.join(root, 'players'));
  const have = typeof j.root === 'string' ? norm(j.root) : '';
  return have === want && Number(j.count) === pairs ? 'ok' : 'stale';
}

/**
 * w9743: canonical, machine-independent value for `install.devDriveDefender` (no drive letter in the string, so machines
 * with different Dev Drive letters like BEAST F: and LothDesktop V: do not trigger false cross-machine baseline drift).
 * Combines live unelevated Get-MpPreference readings (PerformanceModeStatus, plus ExclusionPath when visible) with the
 * elevated verification record in root.json (like install.portalSsh, since Windows 11 hides ExclusionPath from non-admins).
 */
export function devDriveDefenderFlag(devDriveLetter: string | undefined, record: DevDriveDefenderRecord | undefined, read: HelperRead | undefined): string {
  if (!devDriveLetter || !/^[A-Za-z]$/.test(devDriveLetter)) return 'ok (no Dev Drive)';
  const letter = devDriveLetter.toUpperCase();
  // Live Get-MpPreference reports PerformanceModeStatus = 0 when disabled (1 when enabled, per Microsoft Learn).
  if (read?.defenderPerf === 0) return 'performance mode off';
  if (record && typeof record.letter === 'string' && record.letter.toUpperCase() === letter) {
    if (record.defenderAvailable === false) return 'ok (Defender not available)';
    if (!record.excluded) return 'exclusion missing';
    if (record.devDrive && !record.trusted) return 'untrusted';
    if (!record.performanceMode) return 'performance mode off';
    // The paths defender.ps1 excluded (the drive, or the worker root alone: w9801), read live when visible unelevated.
    const want = (Array.isArray(record.paths) && record.paths.length ? record.paths : [`${letter}:`]).map((x) => String(x).replace(/\\+$/, '').toLowerCase());
    if (Array.isArray(read?.defenderExcl) && want.some((w) => !(read.defenderExcl as string[]).includes(w))) return 'exclusion missing';
    return record.devDrive ? 'ok (excluded, performance mode on, trusted)' : 'ok (excluded, performance mode on, plain ReFS)';
  }
  return 'missing';
}

/**
 * The machine baseline's install.* flags (w6603's baselineDrift compares them across the machines of one OS, and
 * helperDrift reads them against the baseline): "ok" when the machine has what the installer gives every Windows worker,
 * else what is off. `read` undefined: the firewall could not be read. `key`: root.json records the portal's key (the
 * administrators' key file is unreadable unelevated). `slotFile` undefined: not checked (a test install's suffixed groups
 * write no slot config). `devDriveDefender` undefined: not checked (test install or caller omitted).
 */
export function helperFlags(p: HelperPrograms, read: HelperRead | undefined, key: boolean, slotFile: 'ok' | 'missing' | 'stale' | undefined, devDriveDefender?: string): Record<string, string> {
  const has = (list: string[], e: string) => list.some((m) => m.toLowerCase() === e.toLowerCase());
  // An address-checked program is narrow only when its rule's addresses were read and none is outside what it may take:
  // the tailnet for the node and ffu-server (w5581), the tailnet and LocalSubnet for the slots and editors (w6948).
  const narrowRead = (e: string) => !!read && read.addressesRead.some((f) => f.toLowerCase().startsWith(`${e.toLowerCase()} `));
  // An address read that failed prints "wide" then "from <path> unread: ..." (firewallCheckScript's catch): unread, not open.
  const addrFailed = (e: string) => !!read && read.addressesFailed.some((f) => f.toLowerCase().startsWith(`${e.toLowerCase()} `));
  const of = (all: string[], narrow = false) => {
    if (!read) return 'unread';
    // w8386: a program not on disk runs nothing, so it is left out of the missing, blocked, unread and half counts (BEAST's
    // ffu slots that a cargo profile never built read "missing 8 of 12"); its rules stay so the first build raises no
    // prompt. An open, unread or public rule on it is still said (review of #2002): helper_heal warn's hold reads those
    // words, and a rebuild would narrow that rule.
    const list = all.filter((e) => !has(read.absent ?? [], e));
    // An open or unread address-checked rule (the tailnet's, or the tailnet's and the home network's) is said before a
    // missing one beside it (w6913 fifth review): helper_heal warn's hold reads these words, and a rebuild for the missing
    // one would narrow the open one.
    // w8248: a slot or editor rule that takes the home network on a Public network too (an install from before w8248) is
    // said as a note on the value, whatever else it says (review of #1972: a missing rule beside it must not hide it from
    // helper_heal warn's hold, as the rebuild for the missing one narrows it), and alone when nothing else is off. w8276
    // (lothsahn's go for the enforce stage): that is drift, so helper_heal on asks its one prompt and the rebuild narrows it.
    const pub = narrow && all.some((e) => has(read.public ?? [], e)) ? PUBLIC_NOTE : '';
    const wide = narrow ? all.filter((e) => has(read.wide, e) && !addrFailed(e)).length : 0;
    if (wide) return `any address ${wide} of ${all.length}`;
    const failed = narrow ? all.filter((e) => addrFailed(e)).length : 0;
    if (failed) return `unread ${failed} of ${all.length}${pub}`;
    const off = list.filter((e) => has(read.missing, e) && !has(read.blocked ?? [], e)).length;
    if (off) return `missing ${off} of ${list.length}${pub}`;
    // w8386: an enabled Block rule beats its allow rules (Windows' allow-access prompt leaves them, outside the installer's
    // groups): said apart from missing so the cause is plain. It is drift the heal fixes like a missing rule: firewall.ps1
    // Add-Allow removes a Block outside its groups for its own exact program paths before it makes the allow (w1742).
    const blocked = list.filter((e) => has(read.blocked ?? [], e)).length;
    if (blocked) return `${BLOCKED} ${blocked} of ${list.length}${pub}`;
    const unread = list.filter((e) => !has(read.ok, e) || (narrow && !narrowRead(e))).length;
    if (unread) return `unread ${unread} of ${list.length}${pub}`;
    if (pub) return PUBLIC_HOME;
    // w8276 (third review of #1972): a program with only one of the pair (the tailnet's on every profile, the home
    // network's on Private and Domain) reads every allow rule as fine, yet cannot be reached on one kind of network.
    const half = narrow ? list.filter((e) => has(read.half ?? [], e)).length : 0;
    if (half) return `half a pair ${half} of ${list.length}`;
    return 'ok';
  };
  // w8386: the node is read as before whether or not it is on disk (the tools run places it after the install makes its rule).
  // The same order for the node: an allow rule from any address (an "allow access" prompt's) beside a Block reads wide
  // and missing at once, and it is the wide one a rebuild would narrow.
  const node = !read ? 'unread' : addrFailed(p.node) ? 'unread' : has(read.wide, p.node) ? 'any address' : has(read.blocked ?? [], p.node) ? BLOCKED : has(read.missing, p.node) ? 'missing' : has(read.ok, p.node) && narrowRead(p.node) ? 'tailnet' : 'unread';
  return {
    'install.nodeRule': node,
    'install.slotRules': of(p.slots, true),
    'install.ffuRules': of(p.ffu, true),
    'install.unityRules': of(p.unity, true),
    ...(slotFile ? { 'install.slotFile': slotFile } : {}),
    ...(devDriveDefender ? { 'install.devDriveDefender': devDriveDefender } : {}),
    // The administrators' key file is unreadable unelevated, so a placed key is root.json's record of it, said so.
    'install.portalSsh': key ? 'ok (recorded in root.json)' : read?.sshd === undefined ? 'unread' : read.sshd ? 'missing (sshd runs, no key)' : 'ok (no sshd)',
    // w8275: the Windows-prompt rules, said on list_machines and never drift while PROMPT_RULES_STAGE is warn.
    // helperFlags runs on Windows only (readHelperBaseline): no read is a failed one here, said so (review of #2016).
    'install.promptRules': read?.prompts ? promptRulesValue(read.prompts) : 'unread: the firewall read failed',
  };
}

/**
 * w8275: the stage of the Windows-prompt rules (inbound Allow rules outside the install's groups on a finalfactory.exe or
 * Unity.exe, what Windows' allow-access prompt leaves). Warn: listed in the installer's output and on list_machines, never
 * drift, never removed. Enforce (lothsahn's go after he has reviewed each machine's list; not built yet) would make
 * them drift, so helper_heal asks its administrator step, and needs firewall.ps1 to remove them first.
 */
export const PROMPT_RULES_STAGE: 'warn' | 'enforce' = 'warn';

/** A prompt rule open on the Public profile or to any remote address (an enabled one: a disabled rule lets nothing in). */
export function promptRuleOpen(r: PromptRule): boolean {
  if (!r.enabled) return false;
  const pv = r.profile.trim();
  const num = /^\d+$/.test(pv);
  const onPublic = num ? Number(pv) === 0 || (Number(pv) & 4) !== 0 : !pv || pv === 'Any' || /Public/i.test(pv);
  // An unread address list ('unread') is not counted open; an empty one (an older read) is.
  const anyAddr = !r.remote.length || r.remote.some((a) => /^(any|\*)$/i.test(a));
  return onPublic || anyAddr;
}

/** One prompt rule as list_machines and the installer say it: its program, then its profile, addresses and state. */
export function promptRuleText(r: PromptRule): string {
  if (r.there === 'unread') return `a rule that could not be read (${r.name})`;
  const notes = [r.profile || 'Any', r.remote.join(',') || 'Any', ...(r.there === 'gone' ? ['program gone'] : r.there === 'unknown' ? ['program not readable'] : []), ...(r.enabled ? [] : ['disabled']), ...(promptRuleOpen(r) ? ['OPEN'] : [])];
  return `${r.program} (${notes.join('; ')})`;
}

/**
 * The order the list is said in: open rules first; within each, editors (Unity.exe) before players, since a machine has
 * few and dozens of player copies would bury them past PROMPT_RULES_SHOWN; then programs still on disk; then by program.
 */
export function promptRulesSorted(rules: PromptRule[]): PromptRule[] {
  const editor = (r: PromptRule) => Number(/(^|[\\/])unity\.exe$/i.test(r.program));
  return [...rules].sort((a, b) => Number(promptRuleOpen(b)) - Number(promptRuleOpen(a)) || editor(b) - editor(a) || Number(b.there === 'there') - Number(a.there === 'there') || a.program.toLowerCase().localeCompare(b.program.toLowerCase()));
}

/** How many prompt rules install.promptRules names one by one; the rest are counted (worker.ts prompt-rules lists them all). */
export const PROMPT_RULES_SHOWN = 12;


/** install.promptRules: "none", or the counts and the first PROMPT_RULES_SHOWN rules, open ones first (w8275). */
export function promptRulesValue(rules: PromptRule[]): string {
  if (!rules.length) return 'none';
  const read = rules.filter((r) => r.there !== 'unread');
  if (!read.length) return `unread: ${[...new Set(rules.map((r) => r.name))].join('; ')}`.slice(0, PROMPT_RULES_MAX);
  const progs = new Set(read.map((r) => r.program.toLowerCase())).size;
  const open = read.filter(promptRuleOpen).length;
  const gone = read.filter((r) => r.there === 'gone').length;
  const unread = rules.length - read.length;
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const head = [`${plural(read.length, 'rule')} on ${plural(progs, 'program')}`, `${open} open on Public or to any address`, `${gone} on programs gone`, ...(unread ? [`${unread} unread`] : [])].join(', ');
  const sorted = promptRulesSorted(rules);
  // As many of the first PROMPT_RULES_SHOWN as fit in PROMPT_RULES_MAX (the portal keeps that much of this value).
  const shown: string[] = [];
  const tail = (n: number) => (n > 0 ? `; and ${n} more (the installer's prompt-rules command lists every one)` : '');
  for (const t of sorted.slice(0, PROMPT_RULES_SHOWN).map(promptRuleText)) {
    if (`${head}: ${[...shown, t].join('; ')}${tail(sorted.length - shown.length - 1)}`.length > PROMPT_RULES_MAX) break;
    shown.push(t);
  }
  return `${head}: ${shown.join('; ')}${tail(sorted.length - shown.length)}`;
}

/**
 * w8275: every prompt rule, one line each (open ones first), as the installer's output and its prompt-rules command say
 * them, under a line that says nothing is removed.
 */
export function promptRulesReport(rules: PromptRule[]): string {
  const stage = PROMPT_RULES_STAGE === 'warn' ? "warn only: nothing is removed until lothsahn's go" : 'enforce';
  if (!rules.length) return 'Windows-prompt firewall rules (w8275): none on a finalfactory.exe or Unity.exe outside the install\'s groups.';
  if (rules.every((r) => r.there === 'unread')) return `Windows-prompt firewall rules (w8275): could not read them: ${promptRulesValue(rules).slice('unread: '.length)}`;
  return [`WARNING: Windows-prompt firewall rules (w8275, ${stage}): ${promptRulesValue(rules).replace(/: .*$/, '')}.`, ...promptRulesSorted(rules).map((r) => `  ${promptRuleText(r)} "${r.name}" [${r.id}]`)].join('\n');
}

/** The list_machines line for install.promptRules (w8275), on a Windows machine whose daemon reads it. */
export function promptRulesLine(platform: string | undefined, flags: Record<string, string> | undefined): string | undefined {
  const v = flags?.['install.promptRules'];
  if (platform !== 'win32' || !v) return undefined;
  if (v === 'none' || v.startsWith('unread')) return `Windows-prompt firewall rules (w8275): ${v}`;
  return `Windows-prompt firewall rules (w8275, ${PROMPT_RULES_STAGE === 'warn' ? "warn only: this list removes nothing until lothsahn's go; the firewall step still removes such rules on the install's own slot and editor programs, as before" : 'enforce'}): ${v}`;
}

/** w8386: the word for programs an enabled Block rule beats (a Windows prompt's; firewall.ps1's rebuild removes it for its own paths). */
export const BLOCKED = 'blocked by a Windows rule';

/**
 * w8248: a slot or editor rule that takes the home network on a Public network too (an install from before w8248). No
 * count, so every machine still on it reads the same (review of #1972: a count made cross-machine noise). Drift since
 * w8276's enforce stage: it no longer starts with "ok".
 */
export const PUBLIC_NOTE = ' (home network on public networks)';
export const PUBLIC_HOME = 'home network on public networks';

/** The list_machines line for install.devDriveDefender (w9743), on a Windows machine whose daemon reads it. */
export function devDriveDefenderLine(platform: string | undefined, flags: Record<string, string> | undefined): string | undefined {
  const v = flags?.['install.devDriveDefender'];
  if (platform !== 'win32' || !v) return undefined;
  return `Dev Drive Defender (w9743): ${v}`;
}

/** The flags helperFlags writes (an older daemon's install.firewallGroups and yes/no portalSsh are not read as drift). */
export const HELPER_KEYS = ['install.nodeRule', 'install.slotRules', 'install.ffuRules', 'install.unityRules', 'install.slotFile', 'install.portalSsh', 'install.devDriveDefender'];

/**
 * The install.* flags off the baseline: each "<flag> <value>" whose value is not ok (tailnet for the node rule). A slot or
 * editor rule wider than the tailnet and the home network is drift since w6948's enforce stage: firewall.ps1 makes them
 * narrowed, so the heal's remake narrows them.
 */
export function helperDrift(flags: Record<string, string>, stage: 'warn' | 'enforce' = PROMPT_RULES_STAGE): string[] {
  return Object.entries(flags)
    .filter(([k, v]) => (HELPER_KEYS.includes(k) && !(v === 'ok' || v.startsWith('ok ') || (k === 'install.nodeRule' && v === 'tailnet'))) || (stage === 'enforce' && k === 'install.promptRules' && v !== 'none'))
    .map(([k, v]) => `${k.slice('install.'.length)} ${v}`);
}

/**
 * The update's and tools run's line: undefined when nothing is off or helperHeal is off. `after` says what this run did
 * about it (the heal's outcome); without one, nothing was changed.
 */
export function helperDriftLine(drift: string[], heal: HelperHealSetting, after?: string): string | undefined {
  if (heal === 'off' || !drift.length) return undefined;
  const what = drift.every((d) => / unread/.test(d)) ? 'could not read what the installer gives every worker' : 'this machine is off what the installer gives every worker';
  const did = after ?? (heal === 'warn' ? 'Nothing was changed (helper_heal warn; machine_update helper_heal on heals it at the next update).' : 'Nothing was changed here; the next update heals it.');
  return `WARNING: helper baseline (w6913): ${what}: ${drift.join(', ')}. ${did} Silence: machine_update helper_heal off.`;
}

/** The list_machines line (w6913): "helpers off the baseline: nodeRule any address, ..." for a Windows machine, else undefined. */
export function helperBaselineLine(platform: string | undefined, flags: Record<string, string> | undefined): string | undefined {
  // Only a daemon that reads the machine is judged: install.nodeRule on Windows, install.slotFile on a Mac or Linux PC (an
  // older daemon's root.json counts, install.firewallGroups and a yes/no portalSsh, say nothing of it).
  if (platform !== 'win32') {
    if ((platform !== 'darwin' && platform !== 'linux') || !flags?.['install.slotFile']) return undefined;
    const drift = helperDrift(flags);
    const ports = gamePortsLine(platform, flags['install.gamePorts']);
    const line = drift.length ? `helpers off the baseline (w6913): ${drift.join(', ')}` : undefined;
    return line && ports ? `${line}; ${ports}` : (line ?? ports);
  }
  // A hello whose read had not finished says so, never nothing (nothing reads as "all ok").
  if (flags?.['install.helpers'] === 'pending') return 'helpers not read yet (w6913): the firewall read outlasted the hello; the next hello brings it';
  if (!flags?.['install.nodeRule']) return undefined;
  const drift = helperDrift(flags);
  if (!drift.length) return undefined;
  // lothsahn (w6913): "if declined, don't ask again until something new is missing"; the card keeps saying so.
  const declined = flags['install.healDeclined'];
  return `helpers off the baseline (w6913): ${drift.join(', ')}${declined ? `; the heal's administrator step was declined, failed or left this off on ${declined}, and it asks again only when something new is missing (machine_update helper_heal off silences it)` : ''}`;
}

/**
 * w8274: the game ports' line on a Mac or Linux PC, from `install.gamePorts` (machine/gamePorts.ts): what the pf
 * anchor or nftables table holds, always said once it is read (as slotRules and unityRules are on Windows when off), and
 * never drift: before lothsahn's go for the rollout, most machines read "none". Undefined from a daemon that does not read it.
 */
export function gamePortsLine(platform: string, v: string | undefined): string | undefined {
  if (!v) return undefined;
  const where = platform === 'darwin' ? 'pf anchor com.apple/ffw.gameports' : 'nftables table inet ffw_gameports';
  if (v === GAME_PORTS_OK) return `game ports UDP 7777-9999 tailnet only (w8274, ${where})`;
  if (v === GAME_PORTS_NONE) return 'game ports UDP 7777-9999 open to every network (w8274: no rules yet; the rollout waits for lothsahn\'s go)';
  return `game ports (w8274, ${where}): ${v}`;
}

/**
 * The Unity editors on this computer (the Hub's lists, its default and chosen install folders), whose play mode needs an
 * allow rule (firewall.ps1 -UnityExe). Moved here from worker.ts so the daemon reads the same list (w6913).
 */
export function unityEditors(home = os.homedir(), platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, where: EditorWhere = {}): string[] {
  const isWin = platform === 'win32';
  const out = new Set<string>();
  // w8386: the machine's own unity_path and unity_editor_root first, when daemon.json sets them, as machine/unity.ts
  // editorBinary runs them: an editor there may be one no Hub list names. (BEAST sets neither: its tools\unity-low
  // editor is a junction to the Hub's, and its tools\unity-release folder is an unused copy; w8424.)
  if (where.unityPath && fs.existsSync(where.unityPath)) out.add(where.unityPath);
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
  const roots = [...(where.editorRoot ? [where.editorRoot] : []), ...(isWin ? [path.join(env.ProgramFiles ?? 'C:\\Program Files', 'Unity', 'Hub', 'Editor')] : ['/Applications/Unity/Hub/Editor'])];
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
  // One entry per program: Windows paths compare without case (a Hub list and the folder scan may name one exe twice),
  // each in backslash form, as the installer writes its rules and the check compares them (review of #2002: a Hub list's
  // forward-slash path must not win the dedupe and read missing forever). Only on a Windows host: the tests that pass
  // 'win32' on Linux CI keep their posix temp paths.
  const seen = new Set<string>();
  return [...out].map((p) => (isWin && path.sep === '\\' ? path.win32.normalize(p) : p)).filter((p) => (isWin ? /unity\.exe$/i.test(p) : true)).filter((p) => {
    const k = isWin ? path.win32.resolve(p).toLowerCase() : p;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** w8386: where a machine keeps Unity outside the Hub's folders (daemon.json's unityEditorRoot and unityPath, add_machine's unity_editor_root and unity_path). */
export interface EditorWhere {
  editorRoot?: string;
  unityPath?: string;
}

/**
 * The install's daemon.json Unity locations; empty when unread. `daemonDir` is the install's daemon folder (Layout.daemon):
 * a root on its Dev Drive keeps it in the anchor, not under the root (layoutOf, review of #2002).
 */
export function editorWhere(daemonDir: string, read: (f: string) => string = (f) => fs.readFileSync(f, 'utf8')): EditorWhere {
  try {
    const j = JSON.parse(read(path.join(daemonDir, 'daemon.json')).replace(/^\uFEFF/, '')) as { unityEditorRoot?: unknown; unityPath?: unknown };
    return { ...(typeof j.unityEditorRoot === 'string' && j.unityEditorRoot ? { editorRoot: j.unityEditorRoot } : {}), ...(typeof j.unityPath === 'string' && j.unityPath ? { unityPath: j.unityPath } : {}) };
  } catch {
    return {};
  }
}

/** Where a Mac or Linux install points scripts outside the daemon at its slots (worker.ts macSlotConfig; player_slots.py). */
export const unixSlotConfig = (home = os.homedir()) => path.join(home, '.config', 'finalfactory', 'player-slots.json');

/** Whether an sshd answers on this computer's port 22 (Remote Login on a Mac), as a TCP connect to 127.0.0.1; never throws. */
export function sshdListens(timeoutMs = 1500, port = 22): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (v: boolean) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/**
 * Mac and Linux (w6913, lothsahn: "run the same check on Mac and Linux"): the helpers an install puts outside its root,
 * read from the machine as on Windows. No firewall rules (none are made there): the slot config (unixSlotConfig, which
 * every real install rewrites; a test install, which writes none and lists none in root.json, is not judged on it) and the
 * portal's key, which is in the user's own ~/.ssh/authorized_keys here and so read itself, not taken from root.json.
 * Remote Login or sshd is never turned on: with none listening the key is ok as absent (lothsahn: "put the portal's key on
 * Macs and Linux where Remote Login or sshd is already on").
 */
export async function readUnixHelpers(o: { root: string; pairs: number; platform: NodeJS.Platform; home?: string; sshd?: () => Promise<boolean>; read?: (f: string) => string; gamePorts?: () => string | undefined }): Promise<Record<string, string>> {
  const { sshd, ...rest } = o;
  const listens = await (sshd ?? (() => sshdListens()))().catch(() => undefined);
  // The real files are read on the tool-check thread (w11807); given readers (tests) here.
  if (o.read || o.gamePorts) return unixHelpersNow(rest, listens);
  return startCheck('tools', 'unixHelpersNow', { root: o.root, pairs: o.pairs, platform: o.platform, home: o.home }, listens);
}

/** readUnixHelpers' reads, once it is known whether an sshd listens. */
export function unixHelpersNow(o: { root: string; pairs: number; platform: NodeJS.Platform; home?: string; read?: (f: string) => string; gamePorts?: () => string | undefined }, listens: boolean | undefined): Record<string, string> {
  const read = o.read ?? ((f: string) => fs.readFileSync(f, 'utf8'));
  let m: { outside?: { kind?: string; name?: string; note?: string }[] } | undefined;
  try {
    m = JSON.parse(read(path.join(o.root, 'root.json'))) as typeof m;
  } catch {
    return {};
  }
  const outside = Array.isArray(m?.outside) ? m.outside : [];
  const cfg = unixSlotConfig(o.home);
  const real = outside.some((x) => x?.kind === 'file' && x.name === cfg);
  const keyEntry = outside.find((x) => x?.kind === 'authorized-key' && typeof x.name === 'string');
  let portalSsh: string;
  if (listens === undefined) portalSsh = 'unread';
  else if (!listens) portalSsh = 'ok (no sshd)';
  else if (!keyEntry?.name || !keyEntry.note) portalSsh = 'missing (sshd runs, no key)';
  else {
    try {
      // As the installer's writer reads the file (portalSsh.ts withAuthorizedKey): a commented-out line is no key.
      const placed = read(keyEntry.name).split(/\r?\n/).some((line) => !line.trimStart().startsWith('#') && line.split(/[\s,]+/).includes(keyEntry.note!));
      portalSsh = placed ? 'ok' : 'missing (sshd runs, no key)';
    } catch (e) {
      portalSsh = (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing (sshd runs, no key)' : 'unread';
    }
  }
  const declined = readHealRecord(o.root, o.read);
  return {
    'install.slotFile': real ? slotFileState(cfg, o.root, o.pairs, o.read, o.platform) : 'ok (a test install makes none)',
    'install.portalSsh': portalSsh,
    ...(declined ? { 'install.healDeclined': declined.at.slice(0, 10) } : {}),
    // w8274: the game ports' pf anchor or nftables table, read from its loader's world-readable status (not in HELPER_KEYS:
    // said on list_machines, never drift, until lothsahn's go for the rollout)
    ...(() => {
      let v: string | undefined;
      try {
        v = (o.gamePorts ?? (() => readGamePorts(o.platform)))();
      } catch {
        v = 'unread';
      }
      return v ? { 'install.gamePorts': v } : ({} as Record<string, string>);
    })(),
  };
}

/**
 * Reads this Windows computer's helper baseline: the install.* flags (helperFlags). `ps` runs a PowerShell script and
 * answers its output (throws when it fails). A Mac or Linux PC is read by readUnixHelpers.
 */
export async function readHelperBaseline(o: BaselineAsk & { ps: (script: string) => Promise<string> }): Promise<Record<string, string>> {
  if ((o.platform ?? process.platform) !== 'win32') return {};
  const { ps, read, ...asked } = o;
  // w11127: its file reads on the daemon's thread, on both sides of the PowerShell run; here only for a test's own `read`.
  const p = read ? winHelperPrograms(o) : await startCheck('sweep', 'winHelperPrograms', asked);
  const out = await ps(helperBaselineScript(p, path.join(o.root, 'tmp'), o.root)).catch(() => '');
  return read ? winHelperFlags(o, p, out) : startCheck('sweep', 'winHelperFlags', asked, p, out);
}

type BaselineAsk = { root: string; pairs: number; key: boolean; platform?: NodeJS.Platform; suffix?: string; unity?: string[]; where?: EditorWhere; env?: NodeJS.ProcessEnv; read?: (f: string) => string; devDriveLetter?: string; defenderRecord?: DevDriveDefenderRecord };

/** The programs readHelperBaseline asks Windows about. */
export function winHelperPrograms(o: BaselineAsk): HelperPrograms {
  return helperPrograms(o.root, o.pairs, o.unity ?? unityEditors(undefined, 'win32', o.env, o.where ?? editorWhere(path.join(o.root, 'daemon'), o.read)));
}

/** The flags for what PowerShell answered (`out`), with the files beside it. */
export function winHelperFlags(o: BaselineAsk, p: HelperPrograms, out: string): Record<string, string> {
  const parsed = parseHelperBaseline(out);
  let devDriveLetter = o.devDriveLetter;
  let defenderRecord = o.defenderRecord;
  if (!o.suffix && (devDriveLetter === undefined || defenderRecord === undefined)) {
    try {
      const read = o.read ?? ((f: string) => fs.readFileSync(f, 'utf8'));
      const m = JSON.parse(read(path.join(o.root, 'root.json')).replace(/^\uFEFF/, '')) as { devDrive?: { letter?: unknown }; devDriveDefender?: DevDriveDefenderRecord } | null;
      if (devDriveLetter === undefined && typeof m?.devDrive?.letter === 'string' && /^[A-Za-z]$/.test(m.devDrive.letter)) devDriveLetter = m.devDrive.letter;
      if (defenderRecord === undefined && m?.devDriveDefender && typeof m.devDriveDefender === 'object') defenderRecord = m.devDriveDefender;
    } catch {
      // no root.json or unreadable
    }
  }
  // w9801: no installer Dev Drive, but the root's own volume is ReFS (BEAST's F:\\ffw): that drive is the one to check.
  if (!o.suffix && devDriveLetter === undefined) {
    const rl = /^([A-Za-z]):/.exec(o.root)?.[1];
    if (rl && rl.toUpperCase() !== 'C' && (/^refs$/i.test(parsed?.rootFs ?? '') || defenderRecord?.letter?.toUpperCase() === rl.toUpperCase())) devDriveLetter = rl.toUpperCase();
  }
  const defenderFlag = o.suffix ? undefined : devDriveDefenderFlag(devDriveLetter, defenderRecord, parsed);
  const flags = helperFlags(p, parsed, o.key, o.suffix ? undefined : slotFileState(winSlotConfig(o.env), o.root, o.pairs, o.read), defenderFlag);
  const declined = readHealRecord(o.root, o.read);
  return declined ? { ...flags, 'install.healDeclined': declined.at.slice(0, 10) } : flags;
}
