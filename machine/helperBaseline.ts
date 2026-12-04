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
import { agentNodeExe, firewallCheckScript, parseFirewallCheck } from '../server/agentNode.ts';
import { ffuServerExes } from './ffuSlots.ts';
import { GAME_PORTS_NONE, GAME_PORTS_OK, readGamePorts } from '../scripts/worker/gamePorts.ts';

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
  /** w8248: the slots and editors with an allow rule from LocalSubnet on the Public profile ("public <path>"). */
  public: string[];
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
  // Only a running service counts (w6913 review): the installer's own test is that an sshd answers (worker.ts sshdAnswers),
  // and a stopped one (OpenSSH Server installed and left Manual) gets no key, so judging it "missing" would ask every update.
  return { sshd: s ? s[1] === 'Running' : undefined, ok, missing: seen.missing, wide: seen.wide, public: seen.public, addressesRead: seen.from.filter((f) => !/ unread: /.test(f)), addressesFailed: seen.from.filter((f) => / unread: /.test(f)), stale: seen.stale };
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
    // An open or unread address-checked rule (the tailnet's, or the tailnet's and the home network's) is said before a
    // missing one beside it (w6913 fifth review): helper_heal warn's hold reads these words, and a rebuild for the missing
    // one would narrow the open one.
    // w8248's warn stage: a slot or editor rule that takes the home network on a Public network too (an install from
    // before w8248) is said as a note on the value, whatever else it says (review of #1972: a missing rule beside it must
    // not hide it from helper_heal warn's hold, as the rebuild for the missing one narrows it), and as "ok (...)" when
    // nothing else is off, so helperDrift keeps it out of the heal until lothsahn's go for the enforce stage.
    const pub = narrow && list.some((e) => has(read.public ?? [], e)) ? PUBLIC_NOTE : '';
    const wide = narrow ? list.filter((e) => has(read.wide, e) && !addrFailed(e)).length : 0;
    if (wide) return `any address ${wide} of ${list.length}`;
    const failed = narrow ? list.filter((e) => addrFailed(e)).length : 0;
    if (failed) return `unread ${failed} of ${list.length}${pub}`;
    const off = list.filter((e) => has(read.missing, e)).length;
    if (off) return `missing ${off} of ${list.length}${pub}`;
    const unread = list.filter((e) => !has(read.ok, e) || (narrow && !narrowRead(e))).length;
    if (unread) return `unread ${unread} of ${list.length}${pub}`;
    return pub ? PUBLIC_HOME : 'ok';
  };
  // The same order for the node: an allow rule from any address (an "allow access" prompt's) beside a Block reads wide
  // and missing at once, and it is the wide one a rebuild would narrow.
  const node = !read ? 'unread' : addrFailed(p.node) ? 'unread' : has(read.wide, p.node) ? 'any address' : has(read.missing, p.node) ? 'missing' : has(read.ok, p.node) && narrowRead(p.node) ? 'tailnet' : 'unread';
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

/**
 * w8248's warn value: a slot or editor rule that takes the home network on a Public network too (an install from before
 * w8248). No count, so every machine still on it reads the same (review of #1972: a count made cross-machine noise).
 */
export const PUBLIC_NOTE = ' (home network on public networks)';
export const PUBLIC_HOME = `ok${PUBLIC_NOTE}`;

/**
 * The flags at w8248's warn value or with its note ("missing 1 of 2 (home network on public networks)"), as "<flag> home network on public networks": not drift (the heal asks no one for them),
 * but said on list_machines and the update's line, and helper_heal warn's or off's hold reads them, since firewall.ps1's
 * rebuild narrows them (review of #1972).
 */
export function publicHomeWarnings(flags: Record<string, string>): string[] {
  return Object.entries(flags)
    .filter(([k, v]) => HELPER_KEYS.includes(k) && v.endsWith(PUBLIC_NOTE))
    .map(([k]) => `${k.slice('install.'.length)} home network on public networks`);
}

/** The flags helperFlags writes (an older daemon's install.firewallGroups and yes/no portalSsh are not read as drift). */
export const HELPER_KEYS = ['install.nodeRule', 'install.slotRules', 'install.ffuRules', 'install.unityRules', 'install.slotFile', 'install.portalSsh'];

/**
 * The install.* flags off the baseline: each "<flag> <value>" whose value is not ok (tailnet for the node rule). A slot or
 * editor rule wider than the tailnet and the home network is drift since w6948's enforce stage: firewall.ps1 makes them
 * narrowed, so the heal's remake narrows them.
 */
export function helperDrift(flags: Record<string, string>): string[] {
  return Object.entries(flags)
    .filter(([k, v]) => HELPER_KEYS.includes(k) && !(v === 'ok' || v.startsWith('ok ') || (k === 'install.nodeRule' && v === 'tailnet')))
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
  // w8248's warn stage: said, never drift; the next elevated install or update narrows them.
  const pub = publicHomeWarnings(flags);
  const pubLine = pub.length ? `take the home network on public networks too (w8248, an install from before it; the next elevated install or update narrows them where helper_heal is on): ${pub.map((w) => w.split(' ')[0]).join(', ')}` : undefined;
  if (!drift.length) return pubLine && `helper rules ${pubLine}`;
  // lothsahn (w6913): "if declined, don't ask again until something new is missing"; the card keeps saying so.
  const declined = flags['install.healDeclined'];
  return `helpers off the baseline (w6913): ${drift.join(', ')}${declined ? `; the heal's administrator step was declined, failed or left this off on ${declined}, and it asks again only when something new is missing (machine_update helper_heal off silences it)` : ''}${pubLine ? `; rules that ${pubLine}` : ''}`;
}

/**
 * w8274: the game ports' line on a Mac or Linux PC, from `install.gamePorts` (scripts/worker/gamePorts.ts): what the pf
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
  const listens = await (o.sshd ?? (() => sshdListens()))().catch(() => undefined);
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
export async function readHelperBaseline(o: { root: string; pairs: number; key: boolean; ps: (script: string) => Promise<string>; platform?: NodeJS.Platform; suffix?: string; unity?: string[]; env?: NodeJS.ProcessEnv; read?: (f: string) => string }): Promise<Record<string, string>> {
  if ((o.platform ?? process.platform) !== 'win32') return {};
  const p = helperPrograms(o.root, o.pairs, o.unity ?? unityEditors(undefined, 'win32', o.env));
  const out = await o.ps(helperBaselineScript(p, path.join(o.root, 'tmp'))).catch(() => '');
  const flags = helperFlags(p, parseHelperBaseline(out), o.key, o.suffix ? undefined : slotFileState(winSlotConfig(o.env), o.root, o.pairs, o.read));
  const declined = readHealRecord(o.root, o.read);
  return declined ? { ...flags, 'install.healDeclined': declined.at.slice(0, 10) } : flags;
}
