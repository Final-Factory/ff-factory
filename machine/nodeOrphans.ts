/**
 * Orphans of a finished worker that were started with the daemon's own node (w11174).
 *
 * Workers run the daemon's node (their PATH holds `<daemon folder>/node-v24.22.1/bin`), and the leftovers sweep
 * (machine/leftovers.ts) spares every process whose command line names the daemon's folder, with its whole tree. So a
 * worker's `node --test` was spared for its binary alone: on biscuit two processes of a test that hangs on purpose ran from
 * 2026-12-21 on, long after worker 8d8cbd98 was done, and kept light folder agent6 and three more folders from every clean-up.
 *
 * The rule, the same on Windows, macOS and Linux: the node binary says nothing about whose a process is. What else the
 * command line names (the daemon's code, an agent host, claude) still spares it and its tree. A process spared for the
 * binary alone is judged by its session and its ancestry, in a pass of its own after the sweep (leftovers.ts nodePass), and
 * is kept unless every one of these is known:
 *  - its own environment names a session of this daemon's workers (same install root, machine and daemon scope), and that
 *    session's work has been closed for LEFTOVER.CLOSED_GRACE_MS, on the word of a portal connected now;
 *    A test run drops FF_SESSION_ID on purpose (scripts/testEnv.ts), so FF_TEST_OWNER says whose it is instead, on every
 *    OS; with neither, on Linux, the agent scope it runs in names the worker, which this daemon must know;
 *  - the daemon is not above it, and what is above it is of closed workers of this daemon too;
 *  - nothing above or below it is spared by the sweep, a CI runner's, a daemon or agent host, a person's, a live or waiting worker's or
 *    timed run's, at work, or unreadable.
 */
import fs from 'node:fs';
import { run } from '../server/proc.ts';
import type { ProcEnv } from './leftovers.ts';
import type { Proc, UnityPlatform } from './unity.ts';
import type { ProcFacts } from './unityReaper.ts';

/** off: spared as before w11174. log: judged, and only said in the log. end: judged and ended. */
export type NodeOrphanMode = 'off' | 'log' | 'end';

/** daemon.json `env` FF_NODE_ORPHANS; anything but "off" and "end" is "log", so a typing error never ends a program. */
export function nodeOrphanMode(v = process.env.FF_NODE_ORPHANS, machine?: string): NodeOrphanMode {
  const s = (v ?? '').trim().toLowerCase();
  if (!s) return (machine && Object.hasOwn(NODE_ORPHAN_DEFAULTS, machine) && NODE_ORPHAN_DEFAULTS[machine]) || 'log';
  return s === 'off' || s === 'end' ? s : 'log';
}

/**
 * The mode where FF_NODE_ORPHANS is not set, by machine id; `log` on every other machine. A machine comes here once its own
 * log lines named the right programs and nothing else (biscuit: 2026-12-25). The setting wins, so `log` or `off` turns it back.
 */
export const NODE_ORPHAN_DEFAULTS: Readonly<Record<string, NodeOrphanMode>> = { biscuit: 'end' };

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const NODE_TOOL = `(?:(?:bin/)?(?:node|npm|npx|corepack)(?:\\.exe|\\.cmd)?|(?:lib/)?node_modules/(?:npm|corepack)/[^\\s"']+)`;

/**
 * A command line without the node of the protected folders `keys`: `<folder>/node-v<version>/bin/node` (Windows:
 * `<folder>/node-v<version>/node.exe`), and the npm, npx and corepack that come in the same folder. `cmd` and `keys` are
 * in the sweep's own form (on Windows forward slashes and lower case).
 */
export function withoutDaemonNode(cmd: string, keys: string[]): string {
  let out = cmd;
  for (const k of keys) {
    const dir = `${esc(k)}/node-v[^/\\s"']+/`;
    out = out.replace(new RegExp(`(^|[\\s"'=])${dir}${NODE_TOOL}(?=$|[\\s"'])`, 'g'), '$1node');
  }
  return out;
}

/**
 * Whether `cmd` (in the sweep's form: forward slashes and lower case on Windows) starts with the Windows agents' own
 * node under `<root>/tools/node/` (server/agentNode.ts, w11355). That folder lies outside `protectedPaths`, so the
 * sweep's protected-path rule does not collect it into `byNode`.
 */
export function isAgentNodeCmd(cmd: string, rootKey: string | undefined): boolean {
  if (!rootKey) return false;
  const dir = `${esc(rootKey)}/tools/node/`;
  return new RegExp(`^("?)${dir}${NODE_TOOL}\\1(?=$|[\\s"'])`).test(cmd);
}

/** A CI runner by its command line (forward slashes): GitHub's own programs and services, and the folders runners live in. */
export const CI_RUNNER_CMD = /Runner\.(Listener|Worker|Service)|RunnerService\.js|run-helper|runsvc|actions-runner|ffu-runners/i;
/** A daemon or an agent host, whichever folder it runs from (another daemon on this computer, a worker's test copy). */
export const DAEMON_CMD = /(?:^|[\s"'/])machine\/(daemon|agentHost)\.ts(?=$|[\s"'])/i;

/**
 * Exact `server/hostWatch.test.ts` `fakeHost()` stand-in scripts (w11355). Before PR #2645 added `FF_TEST_OWNER`,
 * `hostWatch.test.ts` runs under a macOS worker seatbelt (where `ps` returns EPERM, so `cleanUp` skipped killing them)
 * left 84 of these running on `m3` with no worker session in their environment. Only these two exact scripts, run with
 * the daemon's own node, are eligible for the age-gated unowned-test rule.
 */
const HOSTWATCH_PARENT_SCRIPT =
  "const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync('child.pid',String(c.pid));setInterval(()=>{},1000)";
const HOSTWATCH_CHILD_SCRIPT = 'setInterval(()=>{},1000)';

/**
 * Whether `cmd` is the daemon's own node (or on Windows `<root>/tools/node/node.exe`) running one of the two exact
 * `hostWatch.test.ts` stand-in scripts (w11355). `keys`: the daemon's protected path keys (already lowercased on
 * win32). `rootKey`: the install root key (lowercased on win32), optional. Returns `'parent'`, `'child'`, or `undefined`.
 */
export function hostWatchTestKind(cmd: string, keys: string[], platform: UnityPlatform, rootKey?: string): 'parent' | 'child' | undefined {
  const raw = platform === 'win32' ? cmd.replace(/\\/g, '/') : cmd;
  const dirs = keys.map((k) => `${esc(k)}/node-v[^/\\s"']+/`);
  if (platform === 'win32' && rootKey) dirs.push(`${esc(rootKey)}/tools/node/`);
  const tool = `(?:bin/)?node(?:\\.exe)?`;
  let stripped: string | undefined;
  for (const dir of dirs) {
    const re = new RegExp(`^("?)${dir}${tool}\\1\\s+-e\\s+([\\s\\S]+)$`, platform === 'win32' ? 'i' : '');
    const m = re.exec(raw);
    if (m) {
      stripped = m[2];
      break;
    }
  }
  if (!stripped) return undefined;
  const unquoted = stripped.length >= 2 && stripped[0] === '"' && stripped.at(-1) === '"' ? stripped.slice(1, -1) : stripped;
  if (unquoted === HOSTWATCH_PARENT_SCRIPT) return 'parent';
  if (unquoted === HOSTWATCH_CHILD_SCRIPT) return 'child';
  return undefined;
}

/**
 * A test-run `machine/agentHost.ts` whose host folder lies inside a worker's temp folder `<root>/tmp/ffa-<owner>/...`
 * (w11355). Real agent hosts live under `<daemon>/hosts/<session>` (spared in `hard` by the daemon folder rule); only
 * a test running inside worker `<owner>`'s `$TMPDIR` puts a host folder under `<root>/tmp/ffa-<owner>/`.
 * Returns `{ owner, hostSession }` when the command line matches this exact shape and has no `..` path traversal.
 */
export function testAgentHostOwner(cmd: string, root: string | undefined, platform: UnityPlatform): { owner: string; hostSession: string } | undefined {
  if (!root) return undefined;
  const norm = (s: string) => {
    const p = s.replace(/\\/g, '/').replace(/\/+$/, '');
    return platform === 'win32' ? p.toLowerCase() : p;
  };
  const r = norm(root);
  if (!r) return undefined;
  const c = cmd.replace(/\\/g, '/');
  const m = /(?:^|[\s"'/])machine\/agentHost\.ts["']?\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/i.exec(c);
  if (!m) return undefined;
  const hostDir = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\/+$/, '');
  if (!hostDir || /(?:^|\/)\.\.(?:\/|$)/.test(hostDir)) return undefined;
  const prefix = `${r}/tmp/ffa-`;
  const hNorm = norm(hostDir);
  if (!hNorm.startsWith(prefix)) return undefined;
  const seg = /^([0-9a-f]{8})\/(.+)$/.exec(hNorm.slice(prefix.length));
  if (!seg) return undefined;
  const hm = /(?:^|\/)hosts\/([^/]+)$/.exec(seg[2]);
  if (!hm) return undefined;
  return { owner: seg[1], hostSession: hm[1] };
}

/** The pids of `roots` and everything below them. */
export function treesOf(roots: Iterable<number>, procs: Proc[]): Set<number> {
  const out = new Set<number>();
  const q = [...roots];
  while (q.length) {
    const x = q.pop()!;
    if (out.has(x)) continue;
    out.add(x);
    for (const c of procs) if (c.ppid === x && c.pid !== x) q.push(c.pid);
  }
  return out;
}

/**
 * The live processes above `pid`, nearest first, up to what orphans are reparented to (`isInit`). Windows keeps the pid of a
 * parent that is gone, which another program may have since: one born after its child is no parent (with `facts`).
 */
export function above(pid: number, procs: Proc[], isInit: (cmd: string) => boolean, facts?: Map<number, ProcFacts>): number[] {
  const by = new Map(procs.map((p) => [p.pid, p]));
  const out: number[] = [];
  for (let x = by.get(pid); x; ) {
    const up = by.get(x.ppid);
    if (!up || up.pid <= 1 || up.pid === pid || out.includes(up.pid) || isInit(up.cmd)) break;
    const born = facts?.get(x.pid)?.startedAt;
    const upBorn = facts?.get(up.pid)?.startedAt;
    if (born !== undefined && upBorn !== undefined && upBorn > born + 1_000) break;
    out.push(up.pid);
    x = up;
  }
  return out;
}

/** What the environments of some processes say about CI; `unread`: the ones nothing could be learnt of. */
export interface CiMarks {
  ci: Set<number>;
  unread: Set<number>;
}

const CI = /^(GITHUB_ACTIONS|RUNNER_TRACKING_ID)=./;

/**
 * `ps -x -E -ww -o pid=,command=` as CI marks. A line with no environment is unread, and so is a pid with no line: gone, or
 * another user's, which `ps -x` lists no more than a gone one. A defunct one is neither. An environment is read when it shows
 * both HOME and PATH: a command line may hold one.
 */
export function macCiMarks(stdout: string, pids: number[]): CiMarks {
  const ci = new Set<number>();
  const unread = new Set(pids);
  for (const line of stdout.split('\n')) {
    const pid = Number(/^\s*(\d+)\s/.exec(line)?.[1]);
    if (!unread.has(pid)) continue;
    if (/\s(GITHUB_ACTIONS|RUNNER_TRACKING_ID)=\S/.test(line)) ci.add(pid);
    if (/<defunct>|^\s*\d+\s+\([^)]*\)\s*$/.test(line) || (/\sHOME=/.test(line) && /\sPATH=/.test(line))) unread.delete(pid);
  }
  return { ci, unread };
}

/** Which of `pids` a CI runner or job started. `winEnvs`: leftovers.ts readEnvs, which reads a Windows process's block. */
export async function readCiMarks(platform: UnityPlatform, pids: number[], winEnvs: (pids: number[], unread: Set<number>) => Promise<Map<number, { ci?: boolean }>>): Promise<CiMarks> {
  if (!pids.length) return { ci: new Set(), unread: new Set() };
  if (platform === 'darwin') {
    const r = await run('ps', ['-x', '-E', '-ww', '-o', 'pid=,command='], { timeoutMs: 30_000 });
    return r.code === 0 ? macCiMarks(r.stdout, pids) : { ci: new Set(), unread: new Set(pids) };
  }
  const ci = new Set<number>();
  const unread = new Set<number>();
  if (platform === 'win32') {
    for (const [pid, e] of await winEnvs(pids, unread)) if (e.ci) ci.add(pid);
    return { ci, unread };
  }
  for (const pid of pids) {
    try {
      const vars = fs.readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').filter(Boolean);
      if (!vars.length) {
        if (!/^State:\s*[ZX]/m.test(fs.readFileSync(`/proc/${pid}/status`, 'latin1'))) unread.add(pid);
      }
      else if (vars.some((v) => CI.test(v))) ci.add(pid);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ESRCH') unread.add(pid);
    }
  }
  return { ci, unread };
}

/** The worker an agent's systemd scope is named for (linuxScope.ts scopeUnit: its host folder, which is the session id). */
export function scopeSession(cgroup: string): string | undefined {
  return /\/ffw-agent-([0-9a-f]{8})-[0-9a-z]+\.scope(?:\/|$)/m.exec(cgroup)?.[1];
}

export function cgroupOf(pid: number): string {
  try {
    return fs.readFileSync(`/proc/${pid}/cgroup`, 'latin1');
  } catch {
    return '';
  }
}

/** `e`, and when it names no session or person, the session its test run or (Linux) its agent scope names, marked `by`. */
export function withOwner({ owner, ...e }: ProcEnv, cgroup?: () => string): ProcEnv {
  if (e.person) return e;
  const inScope = cgroup && scopeSession(cgroup());
  // A shared program (a tmux server) hands one worker's environment to what another starts: said, so it is kept.
  const other = (x: ProcEnv): ProcEnv => (inScope && inScope !== x.session ? { ...x, inScope } : x);
  if (e.session) return other(e);
  if (owner) {
    try {
      const [session, machine, root, scope, run, sandbox] = owner.split(',').map((x) => decodeURIComponent(x));
      if (session) return other({ ...e, session, by: 'test', ...(machine ? { machine } : {}), ...(root ? { root } : {}), ...(scope ? { scope } : {}), ...(run ? { run } : {}), ...(sandbox ? { sandbox } : {}) });
    } catch {
      // not one of ours
    }
    return e;
  }
  return inScope ? { ...e, session: inScope, by: 'scope' } : e;
}
