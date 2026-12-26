// The worker read fence's daemon-side helpers (w5546; docs/worker-fence.md "Reads"). No npm package: linkJob-safe.
import fs from 'node:fs';
import path from 'node:path';
import { DAEMON_ONLY_CHILDREN, DAEMON_TMP_CHILD } from '../server/claudeHome.ts';
import { PINNED_TOOL_FOLDERS, fenceRootReadBack } from '../server/daemonReads.ts';

/**
 * The read fence's mode on this machine (w5546 lockout review, lothsahn's rule: "warn-only first, enforce only after measured
 * zero failures, keep a recovery route that needs no person"), set live by the portal's `daemon_control` `read-fence-off`,
 * `read-fence-warn` or `read-fence-on` and kept across restarts and updates in a file in the daemon's folder, which workers can
 * neither read nor write:
 * - `off` (the default, and what a missing or unreadable file means): runs get no read rules and on Windows the closed paths'
 *   No-Read-Up labels are taken off again, so a revert or a switch leaves no label behind;
 * - `warn`: the same for runs, but the daemon probes the fence at start and at each switch, in a child of its own under the
 *   read rules, and logs what it would refuse that workers need and what it would leave open that it must close;
 * - `on`: runs get the read rules (Windows: the labels), with the same probe; a probe that finds a path workers need refused
 *   leaves runs without read rules until the next probe passes, so a wrong rule degrades to warn, never to a lockout.
 */
export type ReadFenceMode = 'off' | 'warn' | 'on';
export const readFenceModeFile = (appDir: string) => path.join(appDir, 'read-fence');

export function readFenceMode(appDir: string): ReadFenceMode {
  try {
    const m = fs.readFileSync(readFenceModeFile(appDir), 'utf8').trim();
    return m === 'warn' || m === 'on' ? m : 'off';
  } catch {
    return 'off';
  }
}

/**
 * Why `on` is held at warn here, or undefined. w6434: Linux enforces only once `<appDir>/app` is the code link
 * (scripts/worker/linuxCode.ts): with the old layout an update renamed a new `app` into the daemon's folder, which
 * Landlock (grants by inode) left unreadable to every run already going (lockout re-review B4 of #1193). The first
 * update that runs this code moves the folder over by itself. Before w6434 Linux refused `on` outright.
 */
export function readFenceOnHeld(appDir: string, platform: string = process.platform): string | undefined {
  if (platform !== 'linux') return undefined;
  try {
    // The link scripts/worker/linuxCode.ts makes, not any link: one set by hand elsewhere would bring B4 back (w6443).
    if (fs.lstatSync(path.join(appDir, 'app')).isSymbolicLink() && fs.readlinkSync(path.join(appDir, 'app')) === path.join('code', 'app')) return undefined;
  } catch {
    // no app at all: held, as below
  }
  return `${path.join(appDir, 'app')} is not the code link yet (an update renames the code into the daemon's folder, and Landlock would leave runs already going without git push, gh, ff-pr and unity-slot: B4 of #1193); the next daemon update moves it to code/app (w6434)`;
}

/**
 * Whether a run started now gets the read rules (machine/daemon.ts readFenceEnforced): `on`, a probe that passed, and not
 * held (readFenceOnHeld). The mode file is read at each start, so `read-fence-off` takes effect for the next run with
 * nobody at the machine (the unattended way back).
 */
export function readRulesForNewRun(appDir: string, probePassed: boolean, platform: string = process.platform, codeAppDir: string = appDir): boolean {
  // `codeAppDir`: the daemon folder whose code runs; a child daemon's is its parent's (w8913 S3, childDaemons.ts ChildFence).
  return readFenceMode(appDir) === 'on' && probePassed && !readFenceOnHeld(codeAppDir, platform);
}

export function writeReadFenceMode(appDir: string, mode: ReadFenceMode): void {
  if (mode === 'off') fs.rmSync(readFenceModeFile(appDir), { force: true });
  else fs.writeFileSync(readFenceModeFile(appDir), `${mode}\n`);
}

/**
 * Every secrets folder the fence closes (B3 of the lockout review): `<root>/secrets`, and the folder that really holds the
 * machine credential when that is elsewhere: a Dev Drive install keeps it in the host folder beside the daemon's
 * (scripts/worker/worker.ts layoutOf `secrets: a('secrets')`; LothDesktop: D:\work\ffw\secrets for root V:\ffw). Only a
 * folder named `secrets`, so an odd tokenFile never closes a person's folder.
 */
export function secretsDirs(root: string, tokenFile?: string): string[] {
  const out = [path.join(path.resolve(root), 'secrets')];
  const d = tokenFile ? path.dirname(path.resolve(tokenFile)) : undefined;
  if (d && path.basename(d).toLowerCase() === 'secrets' && !out.some((o) => o.toLowerCase() === d.toLowerCase())) out.push(d);
  return out;
}

/**
 * w5559 (lothsahn: "fenced workers can't read the machine's own Claude login anywhere, and keep LothDesktop's C: off
 * limits"): the Windows machines whose Claude login on the system drive the read fence labels. BEAST only, whose request
 * allows the one label on its legacy folder's login (C:\Users\rydin\.claude); every other Windows machine keeps its system
 * drive untouched (lowIntegrity.ts labelNoReadUp) and its login there is left out and said, for its person to decide.
 */
export const LOGIN_LABEL_ON_SYSTEM_DRIVE: ReadonlySet<string> = new Set(['beast']);

/**
 * The Claude login files (claudeHome.ts fencedLoginFiles) this machine's read fences close, and those left out: on Windows
 * a file on the system drive unless the machine is in LOGIN_LABEL_ON_SYSTEM_DRIVE. A left-out file is not probed either,
 * so the read probe does not count it as a hole the fence was never meant to close.
 */
export function loginFenceFiles(files: readonly string[], o: { platform: string; machineId?: string; onSystemDrive: (p: string) => boolean }): { closed: string[]; left: string[] } {
  if (o.platform !== 'win32' || (o.machineId && LOGIN_LABEL_ON_SYSTEM_DRIVE.has(o.machineId.toLowerCase()))) return { closed: [...files], left: [] };
  return { closed: files.filter((f) => !o.onSystemDrive(f)), left: files.filter((f) => o.onSystemDrive(f)) };
}

/**
 * The root children only the daemon reads, closed to workers' reads like the secrets (w5639): `<root>/steam` (w5551), which
 * holds steamcmd and its cached Steam login, the upload config, the daemon's ffbox clone and uploads.json. The daemon runs
 * steamcmd and the uploads itself, unfenced (machine/steamUpload.ts), so the fence never stands in their way.
 */
export function daemonOnlyDirs(root: string): string[] {
  return DAEMON_ONLY_CHILDREN.map((c) => path.join(path.resolve(root), c));
}

/**
 * Makes each daemon-only root child (w5731): on Windows the daemon labels only paths that exist, and steamcmd's first
 * install made <root>/steam after the start's labelling, leaving it readable to Low workers until the next start (N1 of the
 * #1237 review). Made before the root's children are listed and labelled, an empty one is kept Medium and closed like the
 * rest, and what steamcmd later writes inside inherits its label. An empty folder changes nothing for the upload: it looks
 * for steamcmd's program, not the folder (steamUpload.ts installSteamcmd).
 */
export function ensureDaemonOnlyDirs(root: string): void {
  for (const d of daemonOnlyDirs(root)) fs.mkdirSync(d, { recursive: true });
}

/**
 * Up to three regular files directly inside `dir`, by name (w5639): what the Linux probe opens for a closed folder. Landlock
 * rights are inherited down the tree, so the READ_DIR every parent of a closed path keeps (to list names) reaches the closed
 * folder too: opening or listing the folder itself succeeds there, and only its files' contents are refused. Names only: the
 * daemon lists the folder (it is not fenced) and never opens a file.
 */
function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function filesIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.join(dir, e.name)).sort().slice(0, 3);
  } catch {
    return [];
  }
}

/**
 * What the fence probe opens: paths it must find refused, and paths workers need that it must find open. Existing ones only.
 * `linux` (default: this machine is Linux) swaps each closed folder for the files inside it (filesIn), since Landlock cannot
 * refuse a closed folder's own open; a closed folder with no files is then not probed.
 * `owner`: the owner-secret paths closed with them (w5747).
 */
export function readFenceProbeTargets(o: { root: string; appDir: string; codeAppDir?: string; secrets: readonly string[]; tokenFile?: string; allowBack: readonly string[]; rootBack?: readonly string[]; exists?: (p: string) => boolean; linux?: boolean; owner?: readonly string[] }): { closed: string[]; open: string[] } {
  const exists = o.exists ?? ((p: string) => fs.existsSync(p));
  const linux = o.linux ?? process.platform === 'linux';
  const closed = [
    ...o.secrets,
    ...daemonOnlyDirs(o.root),
    ...(o.tokenFile ? [path.resolve(o.tokenFile)] : []),
    path.join(o.root, 'root.json'),
    path.join(o.appDir, 'daemon.json'),
    path.join(o.appDir, 'gh-app', 'tokens.json'),
    // w5747: the owner's secrets (ownerSecrets.ts ownerReadDenied), so a probe that passes has run the rules on mode adds.
    ...(o.owner ?? []),
  ];
  // w5957 (N6): rootBack, what is given back in the root's own daemon folder (daemonReads.ts fenceRootReadBack), absolute.
  const open = [...o.allowBack.map((a) => path.join(o.appDir, a)), ...(o.rootBack ?? []), path.join(o.codeAppDir ?? o.appDir, 'app', 'machine', 'ghApp.ts'), ...(o.codeAppDir ? PINNED_TOOL_FOLDERS.map((f) => path.join(o.codeAppDir!, f)) : [])];
  const uniq = (l: string[]) => [...new Set(l)].filter(exists);
  // On Linux the daemon's own temp folder is left out (w6024 review, point 3): its files come and go, and one gone by the
  // probe's open (ENOENT) would count as not judged and turn the read rules off until the next check. Elsewhere the folder
  // itself is probed.
  const daemonTmp = path.join(path.resolve(o.root), DAEMON_TMP_CHILD); // resolved, as daemonOnlyDirs names it
  const asProbed = linux ? closed.flatMap((p) => (p === daemonTmp ? [] : exists(p) && isDir(p) ? filesIn(p) : [p])) : closed;
  return { closed: uniq(asProbed), open: uniq(open) };
}

/**
 * The probe child's program (run by node under the fence): opens each path read-only and closes it at once, never reading a
 * byte (lothsahn: "Probes only open the file and check whether access is refused"), and prints `<i> ok|refused|<code>`.
 */
export const READ_PROBE_SCRIPT =
  "const fs=require('fs');process.argv.slice(1).forEach((p,i)=>{try{fs.closeSync(fs.openSync(p,'r'));console.log(i+' ok')}catch(e){console.log(i+' '+(e.code==='EACCES'||e.code==='EPERM'?'refused':e.code||'error'))}})";

/**
 * The owner-socket probe's program (w5748): connects to each UNIX socket and closes at once, sending nothing and reading
 * nothing, and prints `abi <n>` (ff-landlock.py's FF_LANDLOCK_ABI) then `<i> ok|refused|<code>` per socket. A connect
 * still pending after 5 s prints `timeout`.
 */
export const SOCKET_PROBE_SCRIPT =
  "const net=require('net');console.log('abi '+(process.env.FF_LANDLOCK_ABI||'?'));process.argv.slice(1).forEach((p,i)=>{const s=net.createConnection({path:p});const t=setTimeout(()=>{console.log(i+' timeout');s.destroy()},5000);s.on('connect',()=>{clearTimeout(t);console.log(i+' ok');s.destroy()});s.on('error',(e)=>{clearTimeout(t);console.log(i+' '+(e.code==='EACCES'||e.code==='EPERM'?'refused':e.code||'error'))})})";

/**
 * One log line for the owner-socket probe (w5748), and the sockets it found reachable: on Linux `on` waits for none
 * (docs/worker-fence.md, "The Secret Service and the agents").
 */
export function sayOwnerSocketProbe(mode: ReadFenceMode, socks: readonly string[], stdout: string): { line: string; open: string[] } {
  const abi = /^abi (\S+)$/m.exec(stdout)?.[1] ?? '?';
  const v = judgeReadProbe({ closed: socks, open: [] }, stdout);
  const open = [...v.leftOpen, ...v.unknown];
  if (!socks.length) return { line: `read fence (${mode}, linux) owner sockets: none found to probe (Landlock ABI ${abi})`, open };
  const why = open.length ? `; reachable from a fenced run: ${open.join(', ')}${Number(abi) < 9 ? ` (Landlock ABI ${abi}: refusing a socket's connect needs ABI 9, Linux 7.1), so the Secret Service and the agents stay open to workers here` : ''}` : '';
  return { line: `read fence (${mode}, linux) owner sockets: ${socks.length - open.length}/${socks.length} refused (Landlock ABI ${abi})${why}`, open };
}

/**
 * w5773: how long the owner-socket probe may run. SOCKET_PROBE_SCRIPT gives each connect 5 s, all in parallel, so 15 s is
 * ample; the file probe's 60 s and this one's old 60 s in a row outlasted the portal's 60 s wait for a switch.
 */
export const OWNER_SOCKET_PROBE_TIMEOUT_MS = 15_000;

/**
 * w5773: the owner sockets to count as reachable after the probe ran: what it said only when it exited 0 in time; a probe
 * that hung or failed counts them reachable, so Linux `on` never enforces on a probe that did not answer.
 */
export function ownerSocketsAfterProbe(r: { code: number; timedOut?: boolean }, open: string[]): string[] {
  if (r.timedOut) return [`(the probe hung and was ended after ${OWNER_SOCKET_PROBE_TIMEOUT_MS / 1000} s)`];
  return r.code === 0 ? open : [`(the probe exited ${r.code})`];
}

export interface ReadProbeVerdict {
  /** Paths workers need that the fence refused: a lockout if enforced. */
  wronglyRefused: string[];
  /** Paths the fence must close that it left open. */
  leftOpen: string[];
  /** Paths the probe could not judge (no answer, another error). */
  unknown: string[];
}

/** Judges the probe child's output against the targets. Exported for tests. */
export function judgeReadProbe(t: { closed: readonly string[]; open: readonly string[] }, stdout: string): ReadProbeVerdict {
  const all = [...t.closed, ...t.open];
  const ans = new Map<number, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^(\d+) (\S+)$/.exec(line.trim());
    if (m) ans.set(Number(m[1]), m[2]);
  }
  const v: ReadProbeVerdict = { wronglyRefused: [], leftOpen: [], unknown: [] };
  all.forEach((p, i) => {
    const a = ans.get(i);
    const shouldOpen = i >= t.closed.length;
    if (a === 'ok') {
      if (!shouldOpen) v.leftOpen.push(p);
    } else if (a === 'refused') {
      if (shouldOpen) v.wronglyRefused.push(p);
    } else v.unknown.push(`${p} (${a ?? 'no answer'})`);
  });
  return v;
}

/** One log line for a probe's verdict. */
export function sayReadProbe(mode: ReadFenceMode, os: string, v: ReadProbeVerdict, t: { closed: readonly string[]; open: readonly string[] }): string {
  const bad = [
    ...(v.wronglyRefused.length ? [`would refuse what workers need: ${v.wronglyRefused.join(', ')}`] : []),
    ...(v.leftOpen.length ? [`would leave open: ${v.leftOpen.join(', ')}`] : []),
    ...(v.unknown.length ? [`could not judge: ${v.unknown.join(', ')}`] : []),
  ];
  return `read fence (${mode}, ${os}) probe: ${t.closed.length - v.leftOpen.length}/${t.closed.length} closed paths refused, ${t.open.length - v.wronglyRefused.length}/${t.open.length} given-back paths open${bad.length ? `; ${bad.join('; ')}` : '; no failures'}`;
}

/**
 * The given-back folders a daemon makes later than a run may start (lockout review of #1193): made before the fences are
 * set, so Landlock grants them (it skips a path that is not there) and on Windows they take their own read-back label
 * rather than inheriting the daemon folder's No-Read-Up when made later.
 */
export const READ_BACK_DIRS = ['logs', 'rpc', 'unity-mcp', 'unity-slots', 'update', 'gh-app/bin', 'gh-app/sessions'];

/** w5957: `root` also makes the given-back folders in the root's own daemon folder (daemonReads.ts FENCE_ROOT_READ_ALLOW). */
export function ensureReadBackDirs(appDir: string, root?: string): void {
  for (const d of root ? [...READ_BACK_DIRS, ...fenceRootReadBack(root)] : READ_BACK_DIRS) {
    try {
      fs.mkdirSync(path.resolve(appDir, d), { recursive: true, ...(d === 'gh-app/sessions' ? { mode: 0o700 } : {}) });
    } catch {
      // A folder that cannot be made is not given back; nothing else depends on it here.
    }
  }
}

/**
 * w11516: extra given-back folders under each child daemon's appDir (`<childRoot>/daemon`) that sit outside
 * FENCE_READ_ALLOW: `gh-app/sessions` and `fenceRootReadBack(childRoot)` (`<childRoot>/daemon/bench.queue`). Without these
 * in the parent's Windows read-fence targets, the parent's `relabelInside` walks the child's daemon folder and adds
 * No-Read-Up to the child's explicit `READ_BACK` folders, breaking the child's read-fence probe (`bench.queue` refused).
 */
export function childExtraReadBack(childAppDirs: readonly string[], P: Pick<typeof path, 'dirname' | 'join'> = path): string[] {
  return childAppDirs.flatMap((cad) => [P.join(cad, 'gh-app', 'sessions'), ...fenceRootReadBack(P.dirname(cad), P.join)]);
}

/**
 * Writes a file that fenced workers read in place, keeping its inode and security descriptor (lockout review of #1193): a
 * write by rename makes a new file, which a Landlock grant (by inode) does not cover and which on Windows takes the daemon
 * folder's No-Read-Up label. The new bytes go over the old ones first and the file is cut to their length after, so a
 * reader sees the old or the new contents except for the instant of the write itself; readers of these files already treat
 * a file that does not parse as missing.
 */
export function writeInPlace(file: string, data: string): void {
  const b = Buffer.from(data);
  let fd: number;
  try {
    fd = fs.openSync(file, 'r+');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    fd = fs.openSync(file, 'w');
  }
  try {
    fs.writeSync(fd, b, 0, b.length, 0);
    fs.ftruncateSync(fd, b.length);
  } finally {
    // w6639: closed off the loop: this close held BEAST's daemon 15.8 s (2026-11-28 00:56Z, writeCleanupFacts). The bytes are
    // written and the length cut by now; a close error loses nothing a reader could see.
    fs.close(fd, () => undefined);
  }
}
