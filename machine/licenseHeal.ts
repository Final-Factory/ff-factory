// w6902: restart Unity's licensing client when its socket was cleaned out of /tmp. Unity Hub (and an editor that finds no
// client) starts `Unity.Licensing.Client --namedPipe Unity-LicenseClient-<user>`, which on Linux and macOS listens on the
// Unix sockets /tmp/Unity-LicenseClient-<user>.sock and -notifications.sock (it ignores TMPDIR, docs/worker-fence.md).
// systemd-tmpfiles' daily clean-up (`q /tmp 1777 root root 10d`, systemd's own tmpfiles.d/tmp.conf) removes files in
// /tmp unused for 10 days, sockets included: on biscuit it removed both files 15 days after Hub started the client, the
// client kept listening on the unlinked sockets, no editor could reach it and every Unity build failed "LicensingClient
// has failed validation" until the ops worker ended the client by hand (w6892, 2026-11-29 01:07Z). Hub, its parent,
// started a fresh client at once, with both sockets back, and a batch editor licensed.
//
// Every LOOK_EVERY_MS, and before the daemon starts a sandbox editor or grants unity slots to a batch build, this looks for
// such an orphan: a licensing client of this user whose --namedPipe socket file is gone. On Linux it must also be seen by
// `ss -xapn` listening on that very path (the unlinked socket still shows there, as it did on biscuit), be older than
// MIN_AGE_MS, and have no live connection from any process but itself and Unity Hub (an editor that connected before the
// clean-up still talks to it; it is left alone until that editor ends). Only then is it ended with SIGTERM (never SIGKILL);
// Hub, or the next editor, starts a fresh one. Anything it cannot settle (ss missing or unparsable, no --namedPipe, a path
// that is there but no socket, the client not seen listening) is said and left alone.
//
// Per OS:
// - Linux: the check above.
// - macOS: the same socket names in /private/tmp, but the stock clean-up (periodic's daily 110.clean-tmps, from FreeBSD's)
//   deletes only regular files (`find -x -d . -type f ...`), so a socket stays. A missing socket is still said, as a
//   warning only: nothing here confirms the client listens on it (no /proc, no ss), so it is never ended on a Mac.
// - Windows: the client's channel is a named pipe (\\.\pipe\Unity-LicenseClient-<user>) in the kernel's pipe file system,
//   which lives as long as the client's handle: no clean-up can remove it. A no-op.
//
// Setting licenseClientHeal (daemon.json), read again at every look so the ops worker can change it over ssh with no
// restart: unset or "enforce" ends it, "warn" only logs what it would end ("would restart ..."), "off" stops the check.
// Warn was the default by lothsahn's lockout rule until biscuit's warn lines read right (w6933); a value it does not know
// counts as warn, never enforce.
import fs from 'node:fs';
import path from 'node:path';
import { run } from '../server/proc.ts';

export type LicenseHealMode = 'off' | 'warn' | 'enforce';

/** How often the periodic look runs. A clean-up runs daily; a look costs one ps and one ss. */
export const LOOK_EVERY_MS = 10 * 60_000;
/** A client younger than this is left alone: it may not have bound its socket yet. */
export const MIN_AGE_MS = 5 * 60_000;
/** The same "would restart" (or "left alone") line for the same client is said at most this often. */
export const SAY_AGAIN_MS = 60 * 60_000;
/** Without any change, the "looked" line is said again this often, so the log shows the check runs. */
export const HEARTBEAT_MS = 6 * 60 * 60_000;
const ENDED_WAIT_MS = 10_000;
const FRESH_WAIT_MS = 30_000;

export function licenseHealMode(real: boolean, configured?: unknown): LicenseHealMode {
  if (!real) return 'off';
  if (configured === undefined || configured === null) return 'enforce';
  return configured === 'off' || configured === 'enforce' ? configured : 'warn';
}

/** A process of this user, from ps. */
export interface HealProc {
  pid: number;
  ppid: number;
  /** Seconds since it started; undefined when ps did not say. */
  ageSec?: number;
  cmd: string;
}

/** One Unix socket line of `ss -xapn`. */
export interface UnixSock {
  state: string;
  local: string;
  inode: number;
  peerInode: number;
  pids: number[];
}

export type SocketAt = 'socket' | 'missing' | 'other';

export interface LicenseHealDeps {
  platform: NodeJS.Platform;
  mode(): LicenseHealMode | Promise<LicenseHealMode>;
  /** This user's processes. */
  procs(): Promise<HealProc[]>;
  /** `ss -xapn` read, or why it could not be (Linux only). */
  sockets(): Promise<UnixSock[] | string>;
  /** What is at a path: a socket, nothing, or something else (a file, a folder, an error). */
  stat(p: string): SocketAt | Promise<SocketAt>;
  /** SIGTERM; a note when it failed. */
  term(pid: number): Promise<string | undefined>;
  alive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
}

/** The folder the client's sockets are in, on Linux and macOS. */
export const SOCKET_DIR = '/tmp';

/** `[[dd-]hh:]mm:ss` (ps etime) in seconds, or undefined. */
export function parseEtime(s: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return undefined;
  return (Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

/** `ps -o pid=,ppid=,etime=,args=` lines. */
export function parsePs(out: string): HealProc[] {
  const procs: HealProc[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    procs.push({ pid: Number(m[1]), ppid: Number(m[2]), ageSec: parseEtime(m[3]), cmd: m[4].trim() });
  }
  return procs;
}

/** `ss -xapn` (with or without its header): the Unix socket lines, with the pids of each from its users:(...) part. */
export function parseSs(out: string): UnixSock[] {
  const socks: UnixSock[] = [];
  for (const line of out.split('\n')) {
    const m = /^u_\w+\s+(\S+)\s+\d+\s+\d+\s+(.*?)\s+(\d+)\s+\S+\s+(\d+)(?:\s+(.*))?$/.exec(line.trim());
    if (!m) continue;
    const pids = [...(m[5] ?? '').matchAll(/pid=(\d+)/g)].map((x) => Number(x[1]));
    socks.push({ state: m[1], local: m[2], inode: Number(m[3]), peerInode: Number(m[4]), pids });
  }
  return socks;
}

/** The program's file name: the first word, or the quoted first path (a Windows command line). */
const base = (cmd: string) => {
  const t = cmd.trim();
  const first = t.startsWith('"') ? t.slice(1, t.indexOf('"', 1) > 0 ? t.indexOf('"', 1) : undefined) : (t.split(/\s+/)[0] ?? '');
  return path.posix.basename(path.win32.basename(first));
};

/** A licensing client's command line. */
export const isLicensingClient = (cmd: string) => /^Unity\.Licensing\.Client(\.exe)?$/.test(base(cmd));
/** One of Unity Hub's processes (unityhub-bin and its helpers on Linux, Unity Hub on a Mac). */
export const isHub = (cmd: string) => /^unityhub/i.test(base(cmd)) || /Unity Hub\.app\//.test(cmd);

/** The --namedPipe value of a client's command line, when it is a plain name. */
export function namedPipe(cmd: string): string | undefined {
  const m = /--namedPipe(?:=|\s+)"?([^\s"]+)"?/.exec(cmd);
  return m && /^[A-Za-z0-9._-]+$/.test(m[1]) ? m[1] : undefined;
}

/** What one look found about one client. */
export interface ClientVerdict {
  pid: number;
  /** healthy: its socket is there; orphan: end it; defer and doubt: leave it alone and say why. */
  kind: 'healthy' | 'orphan' | 'defer' | 'doubt';
  sock?: string;
  why: string;
}

/** The verdict on each licensing client, from the processes and (Linux) the socket table. Pure, for the tests. */
export function judge(platform: NodeJS.Platform, procs: HealProc[], socks: UnixSock[] | string | undefined, stat: (p: string) => 'socket' | 'missing' | 'other'): ClientVerdict[] {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const out: ClientVerdict[] = [];
  for (const c of procs.filter((p) => isLicensingClient(p.cmd))) {
    const pipe = namedPipe(c.cmd);
    if (!pipe) {
      out.push({ pid: c.pid, kind: 'doubt', why: 'its command line names no --namedPipe, so its socket is not known' });
      continue;
    }
    const sock = path.posix.join(SOCKET_DIR, `${pipe}.sock`);
    const at = stat(sock);
    if (at === 'socket') {
      out.push({ pid: c.pid, kind: 'healthy', sock, why: 'its socket is there' });
      continue;
    }
    if (at === 'other') {
      out.push({ pid: c.pid, kind: 'doubt', sock, why: 'something that is not a socket is at its socket path' });
      continue;
    }
    if (platform !== 'linux') {
      out.push({ pid: c.pid, kind: 'doubt', sock, why: `its socket is gone, but on ${platform} nothing here confirms it still listens there, so it is only said` });
      continue;
    }
    if (typeof socks === 'string' || !socks) {
      out.push({ pid: c.pid, kind: 'doubt', sock, why: `its socket is gone, but the socket table could not be read (${socks ?? 'not read'})` });
      continue;
    }
    if (!socks.some((s) => s.state === 'LISTEN' && s.local === sock && s.pids.includes(c.pid))) {
      out.push({ pid: c.pid, kind: 'doubt', sock, why: 'its socket is gone, and ss does not show it listening there' });
      continue;
    }
    if (c.ageSec === undefined || c.ageSec * 1000 < MIN_AGE_MS) {
      out.push({ pid: c.pid, kind: 'defer', sock, why: c.ageSec === undefined ? 'its age is not known' : `it started only ${c.ageSec} s ago` });
      continue;
    }
    // Connections to it from anything but itself and Hub: an editor that connected before the clean-up still works.
    const notifications = path.posix.join(SOCKET_DIR, `${pipe}-notifications.sock`);
    const served = socks.filter((s) => s.state === 'ESTAB' && (s.local === sock || s.local === notifications) && s.pids.includes(c.pid));
    const peers = new Set<number>();
    let unknown = 0;
    for (const s of served) {
      const ends = socks.filter((o) => o.inode === s.peerInode && o.pids.length);
      if (!ends.length) unknown++;
      for (const o of ends) for (const pid of o.pids) peers.add(pid);
    }
    if (unknown) {
      out.push({ pid: c.pid, kind: 'defer', sock, why: `its socket is gone, but ${unknown} connection${unknown === 1 ? '' : 's'} to it ${unknown === 1 ? 'has' : 'have'} a peer ss cannot tie to a process: left until ${unknown === 1 ? 'it ends' : 'they end'}` });
      continue;
    }
    // Only Hub is exempt, even as its parent: an editor that started its own client and still uses it holds it (w6908 review).
    const others = [...peers].filter((pid) => pid !== c.pid && !isHub(byPid.get(pid)?.cmd ?? ''));
    if (others.length) {
      const who = others.map((pid) => `pid ${pid}${byPid.has(pid) ? ` (${base(byPid.get(pid)!.cmd)})` : ''}`).join(', ');
      out.push({ pid: c.pid, kind: 'defer', sock, why: `its socket is gone, but ${who} is still connected to it: left until that ends` });
      continue;
    }
    out.push({ pid: c.pid, kind: 'orphan', sock, why: `it listens on ${sock}, which is gone from ${SOCKET_DIR} (a /tmp clean-up removed it), so no new editor can reach it` });
  }
  return out;
}

export class LicenseHeal {
  private inFlight: Promise<ClientVerdict[]> | undefined;
  private said = new Map<string, number>();
  private lastSummary: { text: string; at: number } | undefined;
  private noOpSaid = false;

  private readonly d: LicenseHealDeps;

  constructor(d: LicenseHealDeps) {
    this.d = d;
  }

  /** The periodic look. */
  tick(): Promise<ClientVerdict[]> {
    return this.look('periodic');
  }

  /** The look before Unity starts (`what`: "an editor start in sandbox slot2"); never throws. */
  preflight(what: string): Promise<ClientVerdict[]> {
    return this.look(`before ${what}`);
  }

  /** One look; overlapping calls share it. */
  look(why: string): Promise<ClientVerdict[]> {
    if (this.inFlight) return this.inFlight;
    const p = this.lookNow(why).catch((e: Error) => {
      this.d.log(`license heal: the look (${why}) failed: ${e.message} (w6902)`);
      return [];
    });
    this.inFlight = p;
    void p.finally(() => {
      if (this.inFlight === p) this.inFlight = undefined;
    });
    return p;
  }

  private sayOnce(key: string, line: string) {
    const at = this.said.get(key);
    if (at !== undefined && this.d.now() - at < SAY_AGAIN_MS) return;
    this.said.set(key, this.d.now());
    this.d.log(line);
  }

  private async lookNow(why: string): Promise<ClientVerdict[]> {
    const mode = await this.d.mode();
    if (mode === 'off') return [];
    if (this.d.platform === 'win32') {
      if (!this.noOpSaid) this.d.log("license heal: Windows: the licensing client's named pipe lives in the kernel and no clean-up can remove it: nothing to look at here (w6902)");
      this.noOpSaid = true;
      return [];
    }
    const procs = await this.d.procs();
    const anyClient = procs.some((p) => isLicensingClient(p.cmd));
    const socks = this.d.platform === 'linux' && anyClient ? await this.d.sockets() : undefined;
    // judge asks what is at each client's socket: looked at off the event loop first (w11807).
    const at = new Map<string, SocketAt>();
    for (const c of procs) {
      const pipe = isLicensingClient(c.cmd) ? namedPipe(c.cmd) : undefined;
      const sock = pipe && path.posix.join(SOCKET_DIR, `${pipe}.sock`);
      if (sock && !at.has(sock)) at.set(sock, await this.d.stat(sock));
    }
    const verdicts = judge(this.d.platform, procs, socks, (p) => at.get(p) ?? 'other');
    const summary = verdicts.length
      ? verdicts.map((v) => `pid ${v.pid} ${v.kind}${v.sock ? ` (${v.sock})` : ''}`).join(', ')
      : 'no Unity licensing client runs for this user';
    const now = this.d.now();
    if (!this.lastSummary || this.lastSummary.text !== summary || now - this.lastSummary.at >= HEARTBEAT_MS) {
      this.lastSummary = { text: summary, at: now };
      this.d.log(`license heal: looked (${why}): ${summary} (w6902, ${mode})`);
    }
    for (const v of verdicts) {
      if (v.kind === 'healthy') continue;
      if (v.kind !== 'orphan') {
        this.sayOnce(`${v.pid}:${v.kind}:${v.why}`, `license heal: Unity licensing client pid ${v.pid} left alone (${why}): ${v.why} (w6902)`);
        continue;
      }
      const parent = procs.find((p) => p.pid === procs.find((c) => c.pid === v.pid)?.ppid);
      const restarter = parent && isHub(parent.cmd) ? `Unity Hub (pid ${parent.pid}, its parent)` : 'the next editor that needs one';
      if (mode === 'warn') {
        this.sayOnce(`${v.pid}:warn`, `license heal: would restart Unity licensing client pid ${v.pid} (${why}): ${v.why}; enforce would end it with SIGTERM and ${restarter} would start a fresh one (w6902, warn: licenseClientHeal "enforce" in daemon.json ends it)`);
        continue;
      }
      await this.end(v, why, restarter);
    }
    return verdicts;
  }

  /** Enforce: end the orphan with SIGTERM, then say whether a fresh client serves the socket. */
  private async end(v: ClientVerdict, why: string, restarter: string) {
    // Looked at again right before: a socket back by now means another client took the name.
    if ((await this.d.stat(v.sock!)) !== 'missing') {
      this.d.log(`license heal: Unity licensing client pid ${v.pid} left alone (${why}): its socket ${v.sock} is back (w6902)`);
      return;
    }
    // And the pid is still that client: its command line names the same socket (no pid reuse since the look).
    const now = (await this.d.procs()).find((p) => p.pid === v.pid);
    const pipe = now && isLicensingClient(now.cmd) ? namedPipe(now.cmd) : undefined;
    if (!pipe || path.posix.join(SOCKET_DIR, `${pipe}.sock`) !== v.sock) {
      this.d.log(`license heal: Unity licensing client pid ${v.pid} left alone (${why}): ${now ? 'that pid is no longer the client serving ' + v.sock : 'it has ended'} (w6902)`);
      return;
    }
    this.d.log(`license heal: restarting Unity licensing client pid ${v.pid} (${why}): ${v.why}; ending it with SIGTERM, and ${restarter} starts a fresh one (w6902)`);
    const note = await this.d.term(v.pid);
    if (note) {
      this.d.log(`license heal: WARNING: could not end Unity licensing client pid ${v.pid}: ${note} (w6902)`);
      return;
    }
    for (let waited = 0; this.d.alive(v.pid) && waited < ENDED_WAIT_MS; waited += 500) await this.d.sleep(500);
    if (this.d.alive(v.pid)) {
      this.d.log(`license heal: WARNING: Unity licensing client pid ${v.pid} still runs ${ENDED_WAIT_MS / 1000} s after SIGTERM; left to end by itself (no SIGKILL) (w6902)`);
      return;
    }
    for (let waited = 0; (await this.d.stat(v.sock!)) !== 'socket' && waited < FRESH_WAIT_MS; waited += 1000) await this.d.sleep(1000);
    if ((await this.d.stat(v.sock!)) === 'socket') {
      const fresh = (await this.d.procs()).filter((p) => isLicensingClient(p.cmd) && p.pid !== v.pid).map((p) => p.pid);
      this.d.log(`license heal: Unity licensing client pid ${v.pid} ended; ${v.sock} is back${fresh.length ? ` (client pid ${fresh.join(', ')})` : ''} (w6902)`);
    } else {
      this.d.log(`license heal: Unity licensing client pid ${v.pid} ended; no fresh client has bound ${v.sock} after ${FRESH_WAIT_MS / 1000} s: ${restarter} starts one when Unity next asks (w6902)`);
    }
  }
}

/** The real machine: ps and ss of this user, lstat, SIGTERM. */
export function realLicenseHealDeps(o: { platform: NodeJS.Platform; mode: LicenseHealDeps['mode']; log: (line: string) => void }): LicenseHealDeps {
  const uid = String(process.getuid?.() ?? '');
  return {
    platform: o.platform,
    mode: o.mode,
    procs: async () => {
      const r = await run('ps', ['-o', 'pid=,ppid=,etime=,args=', '-u', uid], { timeoutMs: 15_000 });
      if (r.code !== 0) throw new Error(`ps failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
      return parsePs(r.stdout);
    },
    sockets: async () => {
      const r = await run('ss', ['-xapn'], { timeoutMs: 15_000 }).catch((e: Error) => ({ code: -1, stdout: '', stderr: e.message }));
      if (r.code !== 0) return `ss failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`;
      return parseSs(r.stdout);
    },
    stat: async (p) => {
      try {
        return (await fs.promises.lstat(p)).isSocket() ? 'socket' : 'other';
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'other';
      }
    },
    term: async (pid) => {
      try {
        process.kill(pid, 'SIGTERM');
        return undefined;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'ESRCH' ? undefined : (e as Error).message;
      }
    },
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    log: o.log,
  };
}
