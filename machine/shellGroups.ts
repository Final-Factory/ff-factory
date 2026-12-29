/**
 * w5401: which worker session a macOS process belongs to when its environment cannot be read.
 *
 * ff-leftovers and the daemon's sweep tie a process to its session by FF_SESSION_ID in its environment. macOS hides the
 * environment of Apple's own programs (/bin/zsh, /bin/bash, /bin/sleep, tail, caffeinate): `ps -E` and KERN_PROCARGS2 show
 * none, unfenced and as the same user (m5, 2026-11-24: `nohup sleep 600 &` from a worker, pid 40085, reparented to pid 1,
 * was never listed nor ended). So each of a worker's shells writes down who it is when it starts.
 *
 * Claude Code starts every Bash tool shell as `zsh -c` in a session and process group of its own (pid = pgid = sid,
 * measured: shell 51099, its `nohup sleep 120 &` pid 51100 with pgid 51099 after the shell exited), and zsh reads
 * `$ZDOTDIR/.zshenv` first, for `zsh -c` too (measured end to end with `claude -p` 2.1.330). The daemon gives its macOS
 * sandbox agents ZDOTDIR=<slots>/zsh, whose .zshenv appends a start line (its pid, the time, its FF_* variables) to
 * `<slots>/shell-groups/<session>.tsv` and an end line on exit, then hands zsh back to the person's own startup files.
 * A process whose environment carries no session and whose process group is such a shell's is that session's, when:
 *   - the group's leader still runs and started when the line says (a pid reused since started later), or
 *   - the leader is gone and the process started while that shell ran (its start line to its end line, or MAX_LIFE_MS
 *     when it left none: a shell killed by a signal writes no end line). A pid can be reused only once its group is gone,
 *     and a group a reused pid leads starts after the shell's end, so its members never fall in the window;
 *   - or its parent is such a process of the same group (a loop the orphan runs starts its next `sleep` later).
 * A process that shows any session in its environment keeps it, and one a worker started for a person (FF_FOR_PERSON,
 * `ff-leftovers launch`) is never matched: it runs detached, in a group of its own.
 */
import fs from 'node:fs';
import path from 'node:path';
import { sameHost } from './hostWatch.ts';
import { ensureOwnDir } from './ownDir.ts';
import type { Proc } from './unity.ts';
import type { ProcEnv } from './leftovers.ts';

/** Longest a shell with no end line is taken to have run: a background task's limit is 2 h. */
export const MAX_LIFE_MS = 3 * 60 * 60_000;
/** `ps` start times are whole seconds (lstart, etime): the slack on each side of a window. */
export const SLACK_MS = 3_000;
/** Files of sessions not written for this long are removed by the daemon. */
export const KEEP_MS = 7 * 24 * 60 * 60_000;
/** Cap on cached verified leaders per session so one rogue slot cannot evict peers' verified leaders. */
export const MAX_VERIFIED_PER_SESSION = 2_000;
/** Global cap on cached verified leaders in ShellGroupTracker so a long-running daemon stays bounded. */
const MAX_VERIFIED = 20_000;

export interface ShellGroup {
  /** The shell's pid, which is its process group's id. */
  leader: number;
  /** When it started and ended (ms since the epoch); no end when it left no line. */
  start: number;
  end?: number;
  env: ProcEnv;
}

/**
 * w9136: a session's known live agent host on this daemon. Used to verify that a shell-group record's
 * leader actually descends (by parent pid) from that session's own agent host before the daemon trusts it.
 */
export interface KnownSessionHost {
  session: string;
  pid: number;
  /** When the agent host started (ms since epoch), if known; guards against PID reuse of the host pid. */
  startedAt?: number;
  /** The sandbox this session runs in, if any. */
  sandbox?: string;
}

export interface ReadShellGroupsOptions {
  /** Only read this session's file (`<session>.tsv`). */
  session?: string;
  /** Current time in ms (for pruning). */
  now?: number;
  /** Remove `.tsv` files older than KEEP_MS. */
  prune?: boolean;
  /**
   * w9136: under `slot_fence` on, do not read the shared top folder `shell-groups/` — only per-sandbox
   * subfolders `shell-groups/<sandbox>/`.
   */
  skipTop?: boolean;
  /**
   * w9136: when set, a file in `shell-groups/<sandbox>/<session>.tsv` is accepted only when this returns
   * true (the daemon knows `session` runs there, or already verified a leader for it there).
   */
  allowSession?: (sandbox: string, session: string) => boolean;
}

export interface WithShellGroupsOptions {
  /**
   * w9136: accept a record only when its leader descends (by parent pid) from that session's known agent
   * host, recording verified leaders in `tracker` so later checks still hold if the leader becomes orphaned.
   */
  verify?: {
    tracker: ShellGroupTracker;
    hosts: KnownSessionHost[];
    /** Full process list (including spared agent hosts and their live subtrees). Defaults to `procs`. */
    allProcs?: Proc[];
    now?: number;
  };
}

export const shellGroupsDir = (slots: string) => path.join(slots, 'shell-groups');
/** A sandbox's folder name: the same rule as procsBroker.ts procsMailbox and the zsh test in zshenvText. */
const SANDBOX = /^[A-Za-z0-9][\w.-]{0,63}$/;
const validSandbox = (s: string | undefined): s is string => !!s && SANDBOX.test(s) && !s.includes('..');
/**
 * w5616: a sandbox worker's own subfolder `shell-groups/<sandbox>` (FF_SANDBOX_ID), so the per-slot write fence can give each
 * slot one folder of its own here; the top folder when the name is no valid sandbox id. The daemon makes it (daemon.ts, where
 * it gives a sandbox agent its shell-group env); a shell writes there only when it exists, else to the top folder.
 */
export const shellGroupsSlotDir = (slots: string, sandbox?: string) => (validSandbox(sandbox) ? path.join(shellGroupsDir(slots), sandbox) : shellGroupsDir(slots));
export const shellZdotdir = (slots: string) => path.join(slots, 'zsh');

const SESSION = /^[A-Za-z0-9_-]{1,64}$/;

/** The .zshenv: two short appends and nothing printed; any failure is silent and the person's own files still load. */
export function zshenvText(groupsDir: string): string {
  const q = `'${groupsDir.replace(/'/g, `'\\''`)}'`;
  return [
    '# FF Factory (w5401, machine/shellGroups.ts): written by the machine daemon; a worker shell notes its session here,',
    '# then the person\'s own zsh startup files load as usual.',
    'if [[ -n ${FF_SESSION_ID-} && $FF_SESSION_ID =~ \'^[A-Za-z0-9_-]+$\' ]] && zmodload -F zsh/datetime p:EPOCHREALTIME 2>/dev/null; then',
    // w5616: the sandbox's own subfolder when the daemon made it (a [[ -d ]] test only: this runs at every shell start).
    // `! -L` (review P3-1 of #1815): -d is true for a link to a folder, so a planted link sends the shell to the top folder.
    `  typeset -g _ff_groups_dir=${q}`,
    '  if [[ -n ${FF_SANDBOX_ID-} && $FF_SANDBOX_ID =~ \'^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$\' && $FF_SANDBOX_ID != *..* && -d $_ff_groups_dir/$FF_SANDBOX_ID && ! -L $_ff_groups_dir/$FF_SANDBOX_ID ]]; then _ff_groups_dir=$_ff_groups_dir/$FF_SANDBOX_ID; fi',
    '  typeset -g _ff_groups_file=$_ff_groups_dir/$FF_SESSION_ID.tsv; unset _ff_groups_dir',
    '  typeset -ga _ff_f; _ff_f=(s "$$" "$EPOCHREALTIME" "$FF_SESSION_ID" "${FF_SANDBOX_ID-}" "${FF_MACHINE_ID-}" "${FF_WORKER_ROOT-}")',
    '  { print -r -- "${(pj:\\t:)_ff_f}" >> $_ff_groups_file } 2>/dev/null; unset _ff_f',
    '  _ff_group_end() { { print -r -- "e"$\'\\t\'"$$"$\'\\t\'"$EPOCHREALTIME" >> $_ff_groups_file } 2>/dev/null }',
    '  typeset -ga zshexit_functions',
    '  zshexit_functions+=(_ff_group_end)',
    'fi',
    'if [[ -n ${FF_ZDOTDIR_WAS-} ]]; then export ZDOTDIR=$FF_ZDOTDIR_WAS; else unset ZDOTDIR; fi',
    '[[ -r ${ZDOTDIR:-$HOME}/.zshenv ]] && source ${ZDOTDIR:-$HOME}/.zshenv',
    '',
  ].join('\n');
}

/** For a program that reads $ZDOTDIR/.zshrc itself: the person's own file. */
const stubText = (name: string) => `# FF Factory (w5401): the person's own ${name}.\n[[ -r \${FF_ZDOTDIR_WAS:-$HOME}/${name} ]] && source \${FF_ZDOTDIR_WAS:-$HOME}/${name}\n`;

/**
 * Writes <slots>/zsh and makes <slots>/shell-groups (the daemon, at start, on a Mac). Review w9115 R2 (w5616): a link or a
 * file a slot planted at either (every slot could write the mailbox before the slot fence was on) is replaced, not followed
 * (ownDir.ts ensureOwnDir), so `.zshenv`, which every agent's zsh sources, is never written into a folder a slot holds; a
 * planted `.tmp` is removed and the temp made new (`wx`), and a link at a file's own name is replaced by the rename.
 * Review w9118 R2′: what a slot planted inside `zsh` goes too. Every entry but the five files is removed (a `.zshenv.zwc`,
 * which zsh loads in place of `.zshenv` when it is newer), and each file is written new and renamed in every time, never
 * kept for equal text: a hard link to a file in the slot's own folder would keep its text equal until `on`, then change.
 */
export function installShellGroups(slots: string): void {
  const z = shellZdotdir(slots);
  const g = shellGroupsDir(slots);
  fs.mkdirSync(slots, { recursive: true });
  ensureOwnDir(z);
  ensureOwnDir(g);
  const files: [string, string][] = [['.zshenv', zshenvText(g)], ...['.zprofile', '.zshrc', '.zlogin', '.zlogout'].map((n): [string, string] => [n, stubText(n)])];
  const keep = new Set(files.map(([n]) => n));
  // rmSync removes a link, never what it leads to.
  for (const n of fs.readdirSync(z)) if (!keep.has(n)) fs.rmSync(path.join(z, n), { force: true, recursive: true });
  for (const [name, text] of files) {
    const f = path.join(z, name);
    fs.rmSync(`${f}.tmp`, { force: true, recursive: true });
    fs.writeFileSync(`${f}.tmp`, text, { flag: 'wx' });
    fs.renameSync(`${f}.tmp`, f);
  }
}

/** The agent's environment for it: ZDOTDIR, and the one it replaces (spec, then the daemon's own), if any. */
export function shellGroupEnv(slots: string, base: Record<string, string | undefined>): Record<string, string> {
  const was = base.ZDOTDIR;
  return { ZDOTDIR: shellZdotdir(slots), ...(was && was !== shellZdotdir(slots) ? { FF_ZDOTDIR_WAS: was } : {}) };
}

const ms = (s: string) => {
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : undefined;
};

/** The shells of one file's lines: a start line, and the end line of the same pid after it. */
export function parseShellGroups(text: string): ShellGroup[] {
  const out: ShellGroup[] = [];
  const open = new Map<number, ShellGroup>();
  for (const line of text.split('\n')) {
    const f = line.split('\t');
    const pid = Number(f[1]);
    const t = ms(f[2] ?? '');
    if (!Number.isInteger(pid) || pid <= 1 || t === undefined) continue;
    if (f[0] === 's' && SESSION.test(f[3] ?? '')) {
      const env: ProcEnv = { session: f[3] };
      if (f[4]) env.sandbox = f[4];
      if (f[5]) env.machine = f[5];
      if (f[6]) env.root = f[6];
      const g: ShellGroup = { leader: pid, start: t, env };
      out.push(g);
      open.set(pid, g);
    } else if (f[0] === 'e') {
      const g = open.get(pid);
      if (g && t >= g.start) g.end = t;
      open.delete(pid);
    }
  }
  return out;
}

/**
 * The shells in the groups folder: one session's file, or every file (the daemon, which also drops old ones). w5616: the top
 * folder (workers before the per-slot folders, and shells with no sandbox) and each sandbox's subfolder (shellGroupsSlotDir);
 * a session that moved between sandboxes has shells in several, and all are returned.
 * w9136: under `slot_fence` on (`skipTop: true`), the shared top folder is not read; in a sandbox subfolder
 * (`shell-groups/<sandbox>`), each record must name that exact sandbox, and when `allowSession` is set only sessions the
 * daemon knows run (or already verified) there are accepted.
 */
export function readShellGroups(dir: string, o: ReadShellGroupsOptions = {}): ShellGroup[] {
  const dirs: { dir: string; sandbox?: string }[] = o.skipTop ? [] : [{ dir }];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && validSandbox(e.name)) dirs.push({ dir: path.join(dir, e.name), sandbox: e.name });
    }
  } catch {
    // no folder: nothing to read
  }
  return dirs.flatMap((d) => readShellGroupsIn(d.dir, o, d.sandbox));
}

/** readShellGroups with the sessions allowed in the sandbox subfolders as a list (`<sandbox>\0<session>`), for a check thread. */
export function shellGroupsLook(dir: string, o: Omit<ReadShellGroupsOptions, 'allowSession'>, allowed: string[]): ShellGroup[] {
  const ok = new Set(allowed);
  return readShellGroups(dir, { ...o, allowSession: (sandbox, session) => ok.has(`${sandbox}\0${session}`) });
}

function readShellGroupsIn(dir: string, o: ReadShellGroupsOptions, folderSandbox?: string): ShellGroup[] {
  let names: string[];
  try {
    names = o.session ? (SESSION.test(o.session) ? [`${o.session}.tsv`] : []) : fs.readdirSync(dir).filter((n) => n.endsWith('.tsv'));
  } catch {
    return [];
  }
  const now = o.now ?? Date.now();
  const out: ShellGroup[] = [];
  for (const n of names) {
    const f = path.join(dir, n);
    const fileSession = n.slice(0, -4);
    try {
      const st = fs.lstatSync(f);
      if (o.prune && now - st.mtimeMs > KEEP_MS) {
        fs.rmSync(f, { force: true });
        continue;
      }
      if (!st.isFile()) continue;
      if (folderSandbox && o.allowSession && !o.allowSession(folderSandbox, fileSession)) continue;
      out.push(
        ...parseShellGroups(fs.readFileSync(f, 'utf8')).filter(
          (g) => g.env.session === fileSession && (!folderSandbox || g.env.sandbox === folderSandbox),
        ),
      );
    } catch {
      // gone or unreadable: no shells from it
    }
  }
  return out;
}

/**
 * The ppid chain `[leaderPid, ..., hostPid]` when `leaderPid` strictly descends from `hostPid`, else undefined.
 * Pure in-memory walk with cycle protection; caller checks start times to guard against PID reuse.
 */
function ancestryChain(leaderPid: number, hostPid: number, byPid: Map<number, Proc>): number[] | undefined {
  if (leaderPid === hostPid || leaderPid <= 1 || hostPid <= 1) return undefined;
  const chain = [leaderPid];
  const seen = new Set<number>([leaderPid]);
  let cur = byPid.get(leaderPid);
  while (cur && cur.ppid > 1 && cur.ppid !== cur.pid) {
    const parent = byPid.get(cur.ppid);
    if (!parent || seen.has(parent.pid)) return undefined;
    chain.push(parent.pid);
    if (parent.pid === hostPid) return chain;
    seen.add(parent.pid);
    cur = parent;
  }
  return undefined;
}

interface VerifiedLeader {
  session: string;
  sandbox?: string;
  leader: number;
  /** Observed process start time (ms since epoch) of `leader` when verified. */
  born: number;
  verifiedAt: number;
}

const verifiedKey = (session: string, sandbox: string | undefined, leader: number) => `${session}\0${sandbox ?? ''}\0${leader}`;

/**
 * w9136: remembers shell-group leaders whose ancestry from their session's known agent host was verified while
 * both were alive. Once recorded, later checks still accept the leader after the host exits (orphanhood) or the
 * leader itself exits leaving orphaned children in its process group. Unverified records (forged leaders outside
 * the session's tree, or dead leaders never seen under the host) are ignored.
 */
export class ShellGroupTracker {
  private readonly verified = new Map<string, VerifiedLeader>();
  private readonly bySession = new Map<string, Set<string>>();

  private removeKey(k: string): void {
    const v = this.verified.get(k);
    if (!v) return;
    this.verified.delete(k);
    const s = this.bySession.get(v.session);
    if (s) {
      s.delete(k);
      if (!s.size) this.bySession.delete(v.session);
    }
  }

  /** True if at least one leader was already verified for `(sandbox, session)`. */
  hasVerified(sandbox: string, session: string): boolean {
    const keys = this.bySession.get(session);
    if (!keys) return false;
    for (const k of keys) {
      if (this.verified.get(k)?.sandbox === sandbox) return true;
    }
    return false;
  }

  /** Each `<sandbox>\0<session>` hasVerified answers true for, for a read of the records off the event loop. */
  verifiedNow(): string[] {
    return [...new Set([...this.verified.values()].map((v) => `${v.sandbox}\0${v.session}`))];
  }

  /** Number of currently remembered verified leaders (for diagnostics/tests). */
  get size(): number {
    return this.verified.size;
  }

  /** PIDs that need start times (`inspect`) to verify unverified records whose leader descends from its session's host. */
  pidsToVerify(groups: ShellGroup[], procs: Proc[], hosts: KnownSessionHost[]): number[] {
    if (!groups.length || !hosts.length) return [];
    const hostBySession = new Map(hosts.map((h) => [h.session, h]));
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const out = new Set<number>();
    for (const g of groups) {
      const session = g.env.session;
      if (!session) continue;
      const existing = this.verified.get(verifiedKey(session, g.env.sandbox, g.leader));
      if (existing && Math.abs(existing.born - g.start) <= SLACK_MS) continue;
      const host = hostBySession.get(session);
      if (!host || (host.sandbox && g.env.sandbox !== host.sandbox)) continue;
      const chain = ancestryChain(g.leader, host.pid, byPid);
      if (!chain) continue;
      for (const pid of chain) out.add(pid);
    }
    return [...out];
  }

  /**
   * Filter `groups` to those verified now (leader alive, descending by ppid from `session`'s known agent host,
   * with consistent start times) or already verified on an earlier look.
   */
  verify(groups: ShellGroup[], procs: Proc[], hosts: KnownSessionHost[], born: (pid: number) => number | undefined, now = Date.now()): ShellGroup[] {
    for (const [k, v] of this.verified) {
      if (now - v.verifiedAt > KEEP_MS) this.removeKey(k);
    }
    if (!groups.length) return [];
    const hostBySession = new Map(hosts.map((h) => [h.session, h]));
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const accepted: ShellGroup[] = [];
    for (const g of groups) {
      const session = g.env.session;
      if (!session) continue;
      const key = verifiedKey(session, g.env.sandbox, g.leader);
      const existing = this.verified.get(key);
      if (existing && Math.abs(existing.born - g.start) <= SLACK_MS) {
        accepted.push(g);
        continue;
      }
      const host = hostBySession.get(session);
      if (!host || (host.sandbox && g.env.sandbox !== host.sandbox)) continue;
      const chain = ancestryChain(g.leader, host.pid, byPid);
      if (!chain) continue;
      const lb = born(g.leader);
      if (lb === undefined || Math.abs(lb - g.start) > SLACK_MS) continue;
      const hb = born(host.pid);
      if (hb === undefined) continue;
      if (host.startedAt !== undefined && !sameHost(host.startedAt, hb)) continue;
      if (lb < hb - SLACK_MS) continue;
      let orderOk = true;
      for (let i = 0; i < chain.length - 1; i++) {
        const cb = born(chain[i]!);
        const pb = born(chain[i + 1]!);
        if (cb === undefined || pb === undefined || pb > cb + SLACK_MS) {
          orderOk = false;
          break;
        }
      }
      if (!orderOk) continue;
      this.removeKey(key);
      const sessionKeys = this.bySession.get(session) ?? new Set<string>();
      if (sessionKeys.size >= MAX_VERIFIED_PER_SESSION) {
        this.removeKey(sessionKeys.values().next().value!);
      }
      this.verified.set(key, {
        session,
        ...(g.env.sandbox ? { sandbox: g.env.sandbox } : {}),
        leader: g.leader,
        born: lb,
        verifiedAt: now,
      });
      sessionKeys.add(key);
      this.bySession.set(session, sessionKeys);
      if (this.verified.size > MAX_VERIFIED) {
        this.removeKey(this.verified.keys().next().value!);
      }
      accepted.push(g);
    }
    return accepted;
  }
}

const hasSession = (e: ProcEnv | undefined) => !!e?.session || !!e?.person || !!e?.run;

/** The processes the shells' records tie to a session: the pids to time first (members and their leaders). */
export function groupCandidates(procs: Proc[], env: Map<number, ProcEnv>, groups: ShellGroup[]): number[] {
  const leaders = new Set(groups.map((g) => g.leader));
  const out = new Set<number>();
  for (const p of procs) {
    if (p.pgid === undefined || !leaders.has(p.pgid) || hasSession(env.get(p.pid))) continue;
    out.add(p.pid);
    out.add(p.pgid);
  }
  return [...out];
}

/** The sessions the records give to processes whose environment shows none (see the file's comment). */
export function groupOwners(procs: Proc[], env: Map<number, ProcEnv>, born: (pid: number) => number | undefined, groups: ShellGroup[]): Map<number, ProcEnv> {
  const byLeader = new Map<number, ShellGroup[]>();
  for (const g of groups) byLeader.set(g.leader, [...(byLeader.get(g.leader) ?? []), g]);
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const out = new Map<number, ProcEnv>();
  const free = (p: Proc) => p.pgid !== undefined && byLeader.has(p.pgid) && !hasSession(env.get(p.pid));
  for (const p of procs) {
    if (!free(p)) continue;
    const recs = byLeader.get(p.pgid!)!;
    const leader = byPid.get(p.pgid!);
    let hit: ShellGroup | undefined;
    if (leader) {
      const lb = born(leader.pid);
      if (lb !== undefined) hit = recs.find((g) => Math.abs(lb - g.start) <= SLACK_MS);
    } else {
      const b = born(p.pid);
      if (b !== undefined) hit = recs.find((g) => b >= g.start - SLACK_MS && b <= Math.min(g.end ?? g.start + MAX_LIFE_MS, g.start + MAX_LIFE_MS) + SLACK_MS);
    }
    if (hit) out.set(p.pid, hit.env);
  }
  // What a matched process started later, in its group: its next `sleep`.
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) {
      if (out.has(p.pid) || !free(p)) continue;
      const parent = byPid.get(p.ppid);
      const pe = parent && parent.pgid === p.pgid ? out.get(parent.pid) : undefined;
      if (pe) {
        out.set(p.pid, pe);
        grew = true;
      }
    }
  }
  return out;
}

/** The environments with the records' sessions filled in where none shows (a new map; the given one is not changed). */
export async function withShellGroups(
  procs: Proc[],
  env: Map<number, ProcEnv>,
  groups: ShellGroup[],
  inspect: (pids: number[]) => Promise<{ pid: number; startedAt?: number }[]>,
  o: WithShellGroupsOptions = {},
): Promise<Map<number, ProcEnv>> {
  if (!groups.length) return env;
  const born = new Map<number, number>();
  const inspectMore = async (pids: number[]) => {
    const need = pids.filter((pid) => !born.has(pid));
    if (!need.length) return;
    const facts = await inspect(need).catch(() => []);
    for (const f of facts) if (f.startedAt !== undefined) born.set(f.pid, f.startedAt);
  };
  let active = groups;
  if (o.verify) {
    const allProcs = o.verify.allProcs ?? procs;
    await inspectMore(o.verify.tracker.pidsToVerify(groups, allProcs, o.verify.hosts));
    active = o.verify.tracker.verify(groups, allProcs, o.verify.hosts, (pid) => born.get(pid), o.verify.now);
    if (!active.length) return env;
  }
  const cands = groupCandidates(procs, env, active);
  if (!cands.length) return env;
  await inspectMore(cands);
  const owners = groupOwners(procs, env, (pid) => born.get(pid), active);
  if (!owners.size) return env;
  const merged = new Map(env);
  for (const [pid, e] of owners) merged.set(pid, { ...(env.get(pid) ?? {}), ...e });
  return merged;
}
