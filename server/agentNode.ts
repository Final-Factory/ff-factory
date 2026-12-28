import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { holdersScript, parseHolders, type Holder } from './agentNodeHolders.ts';
import { currentAccount } from '../machine/lowIntegrity.ts';
import { AGENT_NODE, DAEMON_NODE_FOLDER } from './agentNodePin.ts';
import { LOWRUN } from './lowRunTest.ts';

/**
 * The agents' node on a Windows worker root (w1742; lothsahn, 2026-10-22: "we're making random folders under the temp
 * directory and nodejs is triggering the windows firewall. Can we fix that so we dont need to directories or
 * something?"). FF Factory's own tests need node 23.6+ (package.json engines) and a machine's node may be older
 * (lothdesktop: 22.17), so workers unpacked a portable node into their session temp folder, a new program path every
 * session; Windows Firewall asks once per path that listens beyond loopback, and those prompts covered unattended
 * machines (rules left on lothdesktop for three V:\ffw\tmp\ffa-*\ node.exe paths, 2026-10-12..20).
 *
 * This keeps one node at a fixed path in the root, `<root>\tools\node\node.exe`: `worker.ts tools` (the rollout after
 * every verified deploy) puts the pinned version there, the daemon puts its folder first on its agents' PATH
 * (machine/daemon.ts slotEnv), and the install's elevated firewall step gives that one path its rule
 * (scripts/worker/firewall.ps1 -AgentNode). An upgrade replaces the folder's contents, never its path, so the rule
 * keeps fitting. Windows only: a Mac or Linux worker has no such prompt.
 */

export { AGENT_NODE, DAEMON_NODE_FOLDER } from './agentNodePin.ts';

/** The firewall group of the node's rule (scripts/worker/firewall.ps1 $NodeGroup). */
export const NODE_GROUP = 'Final Factory agent node';

export const agentNodeDir =(root: string) => path.join(root, 'tools', 'node');
export const agentNodeExe = (root: string) => path.join(agentNodeDir(root), 'node.exe');

type Ran = { code: number | null; stdout: string; stderr: string };
export interface AgentNodeDeps {
  exec: (cmd: string, args: string[], o?: { cwd?: string; timeoutMs?: number }) => Promise<Ran>;
  say: (line: string) => void;
  platform: NodeJS.Platform;
  /** The zip's bytes (nodejs.org by default). */
  download?: (url: string) => Promise<Buffer>;
  /** Windows' own tar.exe (bsdtar reads zip; Git Bash's GNU tar does not). */
  tar?: string;
  now?: () => number;
  /** Tests: the digests to expect instead of the pinned ones. */
  pin?: { exeSha256: string; treeSha256: string };
  /** The processes below Medium that hold anything under these folders (agentNodeHolders.ts by default); throws when it cannot tell. */
  holders?: (dirs: string[], o: { writesOnly: boolean }) => Promise<Holder[]>;
  /** Tests: how long to wait between tries of a refused rename (2 s while the holders end, 1 s for a fresh node's move). */
  retryMs?: number;
  /** The account the daemon runs as, as icacls names it (currentAccount by default; tests pass their own). */
  account?: string;
  /** Tests: why `node.exe --version` run with a worker's Low token failed, or nothing when it ran (LOWRUN by default, w6865). */
  lowRun?: (exe: string) => Promise<string | undefined>;
}

export type AgentNodeResult = 'current' | 'installed' | 'busy' | 'skipped' | 'failed';

const fetchBytes = async (url: string): Promise<Buffer> => {
  const r = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};

/** Runs only the node.exe this run unpacked, in its own folder: never the installed one (w5839). */
async function versionOf(d: AgentNodeDeps, exe: string): Promise<string | undefined> {
  if (!fs.existsSync(exe)) return undefined;
  const r = await d.exec(exe, ['--version'], { timeoutMs: 30_000 });
  return r.code === 0 ? r.stdout.trim() : undefined;
}

/**
 * w5839: before w5717 a Low worker could rename `tools\node` aside and put its own node.exe there, which Medium agents,
 * BEAST's instance portals, the updater task and the elevated `worker.ts tools` run. w5717 closed that from its deploy
 * on; this finds one put there before. Nothing here runs the installed node: what is there is read from this record,
 * which `tools` (Medium) writes when it puts the pinned node there: the version, the SHA-256 of every file in the folder
 * and the folder's identity (`folderId`). It lives in `<root>\daemon\agent-node` (`agentNodeHome`), which no daemon
 * version labels Low, and whose labels are read before the record is; the records of before (`legacyStamps`), in
 * folders a rolled-back daemon labels Low, are never read.
 * A tools run swaps in a fresh copy of the pinned node only when the node there fails a check below or the pin changed
 * (w7898; from w5964's review until then every run swapped, since a Low process can hide a write handle from the holder
 * read), and the checks say in the rollout line what they found: a folder that is
 * not the recorded one (a Low worker's copy of the pinned bytes, its write handles kept open across a relabel: w5868's
 * review), and the rest. The record must itself be the pinned download's (its files'
 * digest is `AGENT_NODE.treeSha256`), so one a Low worker wrote while `tools` was Low (before w5717, or a daemon
 * rolled back) cannot vouch for a planted DLL or script. A record that is not, a file that differs, is missing or was
 * added (a DLL beside node.exe loads before the system's), a link where the folder should be, or no record at all, is
 * named in that line as the reason for the swap. Matching bytes are not enough: a pinned copy a Low worker put
 * there with Low labels of its own matches every hash and stays writable from Low, so the labels and access entries are
 * read first (`labelProblem`, w5866's review).
 */
/**
 * The record's folder, where the fresh node is unpacked too: `<root>\daemon\agent-node`. `daemon` and `secrets` are the
 * root children every daemon version keeps Medium, from the first Windows fence on (w5377, 02cd43ca: MEDIUM_CHILDREN in
 * machine/lowIntegrity.ts). Before w5539 every other root child was labelled Low, `tools-medium` too, and nothing labels
 * it Medium again (w5876's review). Its labels are still read before the record is (`labelCheck`): a folder of it a Low
 * worker could write is put aside for a new one, and nothing in it is trusted.
 */
export const agentNodeHome = (root: string) => path.join(root, 'daemon', 'agent-node');
export const agentNodeStamp = (root: string) => path.join(agentNodeHome(root), 'record.json');
/**
 * Where the record lived before: `tools\node.json` (before w5868's review) and `tools-medium\agent-node.json` (before
 * w5876's), both in folders a rolled-back daemon labels Low. Never read; deleted once a record is written.
 */
const legacyStamps = (root: string) => [path.join(root, 'tools', 'node.json'), path.join(root, 'tools-medium', 'agent-node.json')];
type Stamp = { version: string; files: Record<string, string>; folder?: string };

/**
 * The identity of the folder at `p`: its volume and NTFS file id. A rename keeps it (also into another folder); a new
 * folder gets a new one (measured on BEAST's F:, w5839). A Low worker cannot give a folder it made the id of ours.
 */
export const folderId = (p: string): string => {
  const st = fs.statSync(p, { bigint: true });
  return `${st.dev}:${st.ino}`;
};
type Pin = { exeSha256: string; treeSha256: string };
const sha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/**
 * Every file under `dir` by its path inside it ('/'-joined): its SHA-256, or 'link' for a link or junction. A file with
 * more than one hard link is put in `linked` too: a handle opened through its other name has a path outside the folder.
 */
export function treeHashes(dir: string, linked?: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string, rel: string): void => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const p = path.join(at, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isSymbolicLink()) out[r] = 'link';
      else if (e.isDirectory()) walk(p, r);
      else {
        out[r] = sha(p);
        if (linked && fs.statSync(p).nlink > 1) linked.push(r);
      }
    }
  };
  walk(dir, '');
  return out;
}

/** One digest of a whole tree: SHA-256 of "<path>\t<sha256>\n" for each file, in path order. */
export function treeDigest(files: Record<string, string>): string {
  return crypto.createHash('sha256').update(Object.keys(files).sort().map((k) => `${k}\t${files[k]}\n`).join('')).digest('hex');
}

/** How `got` differs from `want`, the first few files named; undefined when they are the same. */
export function treeDiff(want: Record<string, string>, got: Record<string, string>): string | undefined {
  const differs = Object.keys(want).filter((k) => k in got && got[k] !== want[k]);
  const missing = Object.keys(want).filter((k) => !(k in got));
  const added = Object.keys(got).filter((k) => !(k in want));
  const part = (word: string, l: string[]) => (l.length ? [`${l.length} ${word} (${l.sort().slice(0, 3).join(', ')}${l.length > 3 ? ', ...' : ''})`] : []);
  const said = [...part('differ', differs), ...part('missing', missing), ...part('added', added)];
  return said.length ? said.join('; ') : undefined;
}

/** A link or junction (or anything but a plain folder) at `p`; false when nothing is there. */
const notAFolder = (p: string): boolean => {
  let s: fs.Stats;
  try {
    s = fs.lstatSync(p);
  } catch {
    return false;
  }
  if (s.isSymbolicLink() || !s.isDirectory()) return true;
  // Node does not see a junction as a link on Windows (lstat says folder, readlink EINVAL; measured on Node v24.22.1,
  // w5839): where it resolves to does.
  try {
    const real = fs.realpathSync.native(p);
    return real.toLowerCase() !== path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p)).toLowerCase();
  } catch {
    return true;
  }
};

/** Whether the node at `dir` is the pinned one by its record; else why not. Reads files only. */
function stampCheck(stampFile: string, dir: string, pin: Pin): { ok: true; files: number } | { ok: false; why: string } {
  if (notAFolder(dir)) return { ok: false, why: `${dir} is a link or a file, not a folder` };
  if (!fs.existsSync(path.join(dir, 'node.exe'))) return { ok: false, why: 'no node.exe there' };
  let s: Stamp;
  try {
    if (!fs.lstatSync(stampFile).isFile()) throw new Error('not a plain file');
    s = JSON.parse(fs.readFileSync(stampFile, 'utf8')) as Stamp;
    if (typeof s.version !== 'string' || !s.files || typeof s.files !== 'object') throw new Error('not a record');
  } catch {
    return { ok: false, why: `no record of its install (${stampFile})` };
  }
  // The record is checked against the pin: one written by anyone else cannot vouch for another file.
  if (s.version !== AGENT_NODE.version || s.files['node.exe'] !== pin.exeSha256 || treeDigest(s.files) !== pin.treeSha256) {
    return { ok: false, why: `its record is not of the pinned ${AGENT_NODE.version}` };
  }
  // The folder must be the one this record was written for: one a Low worker made and filled with the pinned bytes,
  // its write handles kept open across a relabel, is another folder (w5868's review).
  let id: string;
  try {
    id = folderId(dir);
  } catch (e) {
    return { ok: false, why: `its folder could not be read (${(e as Error).message})` };
  }
  if (s.folder !== id) return { ok: false, why: `its record is of another folder (${s.folder ?? 'none named'}, not ${id})` };
  let now: Record<string, string>;
  const linked: string[] = [];
  try {
    now = treeHashes(dir, linked);
  } catch (e) {
    return { ok: false, why: `its files could not be read (${(e as Error).message})` };
  }
  const diff = treeDiff(s.files, now);
  // A second name for a file (a hard link a Low worker made while an old daemon had it writable) lets a handle opened
  // through that name write the file with a path the holder read never matches (w5886's review). The pinned download
  // has one name per file, so any second one means a fresh copy, whose files nobody else names.
  if (!diff && linked.length)
    return { ok: false, why: `${linked.length} of its files ${linked.length === 1 ? 'has' : 'have'} another hard link (${linked.sort().slice(0, 3).join(', ')}${linked.length > 3 ? ', ...' : ''})` };
  return diff ? { ok: false, why: `its files are not the recorded ones: ${diff}` } : { ok: true, files: Object.keys(now).length };
}

/**
 * What in `icacls <dir> /T` lets a Low worker write the node: a Low or Untrusted label, or any label below Medium; or an
 * access entry an entry in the tree holds of its own (not inherited), save the folder's own Medium label. A pinned copy
 * a Low worker put there while `tools` was Low (a daemon rolled back below w5717) and relabelled Low file by file keeps
 * those labels after the roll-forward (a file's own label beats an inherited one, w5377) and its bytes match the record,
 * so only its labels show it (w5866's review). Output this cannot read counts against the folder: the node is put there
 * again, which needs nobody. On BEAST's live `tools\node` every entry but the folder's Medium label is inherited (2459
 * entries in 5.3 s, measured). Labels are matched in English, as everywhere in machine/lowIntegrity.ts; another
 * language's names are unread labels, so that machine reinstalls each rollout rather than trusting them.
 *
 * w11165: an entry without the "(I)" mark is not always the copy's own. Once something rewrites the access list of the folder
 * above (`tools`) without Windows' auto-inherit flag, every folder made in it gets the same entries unmarked (measured on
 * BEAST: a fresh Rust copy was called rewritten on 133 updates, and each replacement came out the same). So an entry equal
 * to one the folder above hands down (`handed`, from handedDown) is no fault of the copy, nor is one that allows only
 * reading and running: neither lets a Low worker write more than a fresh copy would. That holds only for a file or folder
 * that has every entry handed down: one that lost some may be closed to the agents, and only a fresh copy gives them back.
 */
export function labelProblem(out: string, dir: string, handed: ReadonlySet<string> = new Set()): string | undefined {
  const lines = out.split(/\r?\n/);
  const sum = lines.find((l) => /^Successfully processed \d+ files; Failed processing (\d+) files/.test(l));
  if (!sum) return 'icacls did not finish';
  if (!/Failed processing 0 files/.test(sum)) return `icacls could not read some: ${sum.trim()}`;
  let entry = '';
  let unmarked = '';
  let keys = new Set<string>();
  const lost = () => (unmarked && [...handed].some((k) => !keys.has(k)) ? `${entry} holds an access entry of its own: ${unmarked}, and not all that the folder above hands down` : undefined);
  let root = true;
  let seen = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw === sum) break;
    if (!raw.trim()) {
      const bad = lost();
      if (bad) return bad;
      unmarked = '';
      keys = new Set();
      if (entry) root = false;
      continue;
    }
    let ace = raw.trim();
    if (!/^\s/.test(raw)) {
      // An entry's first line: its path, then its first access entry. The lines after it are indented to where that
      // entry starts, which is how the path is told from the entry (both hold spaces and backslashes).
      if (!raw.toLowerCase().startsWith(dir.toLowerCase())) return `icacls named ${raw.slice(0, 120)}, outside ${dir}`;
      const next = lines[i + 1] ?? '';
      const col = /^\s+\S/.test(next) ? next.length - next.trimStart().length : -1;
      if (col <= dir.length || raw[col - 1] !== ' ') return `icacls line not read: ${raw.slice(0, 120)}`;
      entry = raw.slice(0, col - 1);
      ace = raw.slice(col);
      seen++;
    }
    const flags = ace.slice(ace.lastIndexOf(':') + 1);
    if (!/^(\([A-Z,]+\))+$/.test(flags)) return `icacls line not read: ${ace.slice(0, 120)}`;
    const label = /\((NW|NR|NX)\)/.test(flags) || /Mandatory Label\\/i.test(ace);
    if (label && !/^Mandatory Label\\(Medium|Medium Plus|High|System) Mandatory Level:/i.test(ace)) return `${entry} is labelled ${ace}`;
    // One that is only for what is made inside gives nothing on the folder itself.
    if (!label && !readAce(ace).marks.has('IO')) keys.add(aceKey(ace));
    if (flags.includes('(I)') || (label && root)) continue;
    if (!label && handed.size && (handed.has(aceKey(ace)) || readOnlyAce(ace))) {
      unmarked ||= ace;
      continue;
    }
    return `${entry} holds an access entry of its own: ${ace}`;
  }
  return lost() ?? (seen ? undefined : 'icacls named nothing');
}

const INHERITANCE = new Set(['I', 'OI', 'CI', 'IO', 'NP']);

/** An access entry icacls printed, as its account, its inheritance marks and the rest (`(DENY)`, the rights). */
function readAce(ace: string): { account: string; marks: Set<string>; rest: string[] } {
  const at = ace.lastIndexOf(':');
  const groups = [...ace.slice(at + 1).matchAll(/\(([A-Z,]+)\)/g)].map((m) => m[1]!);
  return { account: ace.slice(0, at), marks: new Set(groups.filter((g) => INHERITANCE.has(g))), rest: groups.filter((g) => !INHERITANCE.has(g)) };
}

/** Who an entry names and what it gives them, without where it came from. Generic rights are named as the entry a child gets from them. */
function aceKey(ace: string): string {
  const { account, rest } = readAce(ace);
  return `${account.toLowerCase()}:${rest.map((g) => (g === 'GR,GE' ? 'RX' : g === 'GA' ? 'F' : g)).join('|')}`;
}

const READ_RIGHTS = new Set(['R', 'RX', 'X', 'S', 'GR', 'GE', 'RC', 'RD', 'REA', 'RA']);

/** An entry that allows reading and running and nothing else (Windows' `S-1-15-3-...:(S,X)`); never one that denies. */
function readOnlyAce(ace: string): boolean {
  const { rest } = readAce(ace);
  return rest.length === 1 && rest[0]!.split(',').every((r) => READ_RIGHTS.has(r));
}

/** What `icacls <parent>` (no /T) shows the folder handing to everything made in it, as labelProblem's `handed`; empty when it cannot be read. */
export function handedDown(out: string, parent: string): Set<string> {
  const keys = new Set<string>();
  const lines = out.split(/\r?\n/);
  if (!lines.some((l) => /^Successfully processed 1 files; Failed processing 0 files/.test(l))) return keys;
  if (!lines[0]!.toLowerCase().startsWith(`${parent.toLowerCase()} `)) return keys;
  for (const [i, l] of lines.entries()) {
    if (!l.trim()) break;
    const ace = (i ? l : l.slice(parent.length)).trim();
    if (!/:(\([A-Z,]+\))+$/.test(ace) || /Mandatory Label\\/i.test(ace)) continue;
    const { marks } = readAce(ace);
    // Both kinds of child get it, and so do theirs: one for folders or files alone, or for one level, is not everything's.
    if (marks.has('OI') && marks.has('CI') && !marks.has('NP')) keys.add(aceKey(ace));
  }
  return keys;
}

/** labelProblem on `tree`, the output of `icacls <dir> /T /C`; the folder above is read only when the copy alone looks wrong (w11165). */
export async function labelProblemOf(tree: string, dir: string, d: Pick<AgentNodeDeps, 'exec'>): Promise<string | undefined> {
  const alone = labelProblem(tree, dir);
  if (!alone?.includes('holds an access entry of its own')) return alone;
  const parent = path.dirname(dir);
  const r = await d.exec('icacls', [parent], { timeoutMs: 60_000 });
  return r.code === 0 ? labelProblem(tree, dir, handedDown(r.stdout, parent)) : alone;
}

async function labelCheck(dir: string, d: AgentNodeDeps): Promise<string | undefined> {
  const r = await d.exec('icacls', [dir, '/T', '/C'], { timeoutMs: 5 * 60_000 });
  const p = r.code === 0 ? await labelProblemOf(r.stdout, dir, d) : `icacls could not read it (${r.code}: ${(r.stderr || r.stdout).trim().slice(-200)})`;
  return p && `its labels let a Low worker write it: ${p}`;
}

/**
 * w6865: what in `icacls <dir> /T` keeps a Low agent from reading or running the node: a label with No-Read-Up or
 * No-Execute-Up, at any level (`Mandatory Label\Medium Mandatory Level:(OI)(CI)(NW,NR)`). The node is unpacked in the
 * record's folder, inside the daemon's folder, which the read fence closes, and its walk (machine/lowIntegrity.ts
 * relabelInside) adds NR to every explicitly labelled path it finds there: on BEAST on 2026-11-28 the walk of the daemon
 * started at 22:39:25Z ran at 22:40:23..31Z, while the tools job of that rollout staged the node there ("No-Read-Up added
 * to 2 explicitly labelled path(s)", one more than the run before), and the swap at 22:41:00Z moved that label into
 * `tools\node`, a rename keeping it: every gh and ff-pr shim then failed with "Access is denied" for the Low agents.
 * Output this cannot read counts against the folder.
 */
export function readProblem(out: string): string | undefined {
  const sum = /^Successfully processed \d+ files; Failed processing (\d+) files/m.exec(out);
  if (!sum) return 'icacls did not finish';
  if (sum[1] !== '0') return `icacls could not read some: ${sum[0].trim()}`;
  const l = out.split(/\r?\n/).find((x) => /Mandatory Label\\[^:]*:(\([A-Z,]+\))*\([A-Z,]*\bN[RX]\b[A-Z,]*\)/i.test(x));
  return l ? `a label keeps Low agents from reading or running it: ${l.trim().slice(0, 200)}` : undefined;
}

/**
 * w6865: the command line a Low process runs to start `exe` itself, as a shim does. CreateProcessAsUser opens the image
 * with the CALLER's token, so the launcher (Medium or elevated) starting node.exe directly gets past No-Read-Up (CI run
 * 46201619998: it printed its version under `(I)(NW,NR)`); a Low cmd.exe starting it is refused, as BEAST's shims were.
 */
export function lowProbeCmd(exe: string): string {
  const sys = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
  return `"${path.join(sys, 'System32', 'cmd.exe')}" /d /c ""${exe}" --version"`;
}

/**
 * w6865: `node.exe --version` started by a Low cmd.exe that runs with a worker's token (server/lowRunTest.ts LOWRUN: Low
 * label, Administrators deny-only, no privilege but SeChangeNotify), in `tools` so the Low process needs nothing of the
 * daemon's folder; the launcher's files go in `work`. Answers why a Low agent could not run it, or nothing when it printed `want`.
 */
async function lowRunProblem(exe: string, work: string, d: AgentNodeDeps, want: string): Promise<string | undefined> {
  if (d.lowRun) return d.lowRun(exe);
  fs.mkdirSync(work, { recursive: true });
  const launcher = path.join(work, 'lowrun.ps1');
  const cmd = path.join(work, 'cmd.txt');
  const out = path.join(work, 'out.txt');
  fs.writeFileSync(launcher, LOWRUN);
  fs.writeFileSync(cmd, lowProbeCmd(exe));
  const r = await d.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launcher, cmd, out, path.dirname(path.dirname(exe))], { timeoutMs: 3 * 60_000 });
  const said = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim() : '';
  if (r.code === 0 && said === want) return undefined;
  const first = (s: string) => s.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';
  return `run at Low it answered ${r.code}: ${(said || first(r.stderr) || first(r.stdout)).slice(0, 200) || 'nothing'}`;
}

/**
 * w6865: why the Low agents (and so every gh and ff-pr shim, which run `tools\node\node.exe`) cannot read or run the node
 * at `dir` (`problem`). A node a No-Read-Up or No-Execute-Up label shuts them out of is labelled plain Medium first
 * (No-Write-Up only; measured on BEAST's F:: `icacls /setintegritylevel` replaces `(NW,NR)` with `(NW)` and its children
 * inherit that) and read again (`repaired` says so). That opens reads only: no Low process can write it at Medium, so it
 * needs nobody and trusts nothing (lothsahn's lockout rule). `want`: the version it must print (tests run their own node). Exported for tests.
 */
export async function agentsCannotRun(dir: string, work: string, d: AgentNodeDeps, want: string = AGENT_NODE.version): Promise<{ problem?: string; repaired?: string }> {
  const read = async () => {
    const r = await d.exec('icacls', [dir, '/T', '/C'], { timeoutMs: 5 * 60_000 });
    return r.code === 0 ? readProblem(r.stdout) : `icacls could not read it (${r.code}: ${(r.stderr || r.stdout).trim().slice(-200)})`;
  };
  const lab = await read();
  let repaired: string | undefined;
  if (lab) {
    const r = await d.exec('icacls', [dir, '/setintegritylevel', '(OI)(CI)medium'], { timeoutMs: 30 * 60_000 });
    const again = await read();
    if (r.code !== 0 || again) return { problem: `${lab}; labelling it plain Medium did not clear it (${r.code === 0 ? again : (r.stderr || r.stdout).trim().slice(-200)})` };
    repaired = `${lab}; labelled plain Medium again`;
  }
  const run = await lowRunProblem(path.join(dir, 'node.exe'), work, d, want);
  return run ? { problem: repaired ? `${repaired}, and still ${run}` : run, repaired } : { repaired };
}

/** w6865: the words a line about the node there ends with: what shut the Low agents out, and whether that was repaired. */
function agentsLine(r: { problem?: string; repaired?: string }): string {
  if (r.problem) return `; WARNING: Low agents (and the gh and ff-pr shims) cannot run it: ${r.problem}`;
  return r.repaired ? `; Low agents could not read it (${r.repaired}), and now run it` : '; Low agents run it';
}

async function readHolders(dirs: string[], writesOnly: boolean, d: AgentNodeDeps): Promise<Holder[]> {
  if (d.holders) return d.holders(dirs, { writesOnly });
  const script = Buffer.from(holdersScript(dirs, [process.pid], writesOnly), 'utf16le').toString('base64');
  const r = await d.exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', script], { timeoutMs: 5 * 60_000 });
  const got = r.code === 0 ? parseHolders(r.stdout) : undefined;
  if (!got) throw new Error(`the read of the processes holding them failed (${r.code}: ${(r.stderr || r.stdout).replace(/\s+/g, ' ').trim().slice(-200)})`);
  return got;
}

/**
 * Names, in a WARNING, every process below Medium that holds the node's folder or its record's folder (w5882's review).
 * With `writesOnly` (the check before the node is trusted), only access that can change them counts: a write handle a Low
 * worker took while an old daemon had `tools` Low outlives the relabel, so it could write node.exe after the check, while a
 * Low worker that runs this node or works in its folder holds read handles only and is not named (w5886's review).
 * Without it (a swap the folder refused), any handle or view counts, since any file or folder held open stops the rename.
 * Nothing is ended: this is the warn-only stage lothsahn's lockout rule asks for first (w5926's review); a node some Low
 * process can write is swapped instead, and the old one moved aside leaves that handle on a file nothing runs. Answers why
 * the node cannot be trusted this run, or nothing when no Low process held either folder.
 */
async function warnLowHolders(dirs: string[], writesOnly: boolean, d: AgentNodeDeps): Promise<string | undefined> {
  const there = dirs.filter((x) => fs.existsSync(x));
  if (!there.length) return undefined;
  let held: Holder[];
  try {
    held = await readHolders(there, writesOnly, d);
  } catch (e) {
    return `could not tell which processes hold it open: ${(e as Error).message}`;
  }
  if (!held.length) return undefined;
  const list = held.map((h) => `${h.name} (${h.pid}) ${h.path}`).join('; ');
  d.say(
    writesOnly
      ? `WARNING: Agent node: processes below Medium integrity hold write access to the node's folders, so they could change it after the check: ${list}; the node is not trusted, and they are not ended.`
      : `WARNING: Agent node: processes below Medium integrity hold the node's folder open, so the swap cannot pass: ${list}; they are not ended.`,
  );
  return `${writesOnly ? 'Low processes held write access to it' : 'Low processes held it open'}: ${held.map((h) => `${h.name} (${h.pid})`).join(', ')}`;
}

/** How long a stage folder is taken to be another rollout's, still running (an unpack takes seconds: 1.8 s measured). */
const STAGE_TTL_MS = 60 * 60_000;

/** Deletes a path; false when it could not. Never throws. */
function remove(p: string): boolean {
  try {
    fs.rmSync(p, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * The old node folders an earlier swap could not delete, and staging folders a run left, deleted once nothing holds
 * them. Windows lets a folder be renamed while a node.exe in it runs, but not deleted (EPERM; measured on BEAST, w5839):
 * the agents that run from it keep it until they end. Each run stages in a folder of its own, so one left behind never
 * stops the next.
 */
function sweepOld(tools: string, now: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(tools);
  } catch {
    return;
  }
  for (const n of names) {
    // Another rollout's stage of the last hour may still be in use (w5866's review): it is left to that run.
    const part = /^node-v[\d.]+(?:-(\d+))?\.part$/.exec(n);
    if (/^node\.old-\d+$/.test(n) || (part && !(part[1] && now - Number(part[1]) < STAGE_TTL_MS))) remove(path.join(tools, n));
  }
}

/** Deletes the record folders an earlier run put aside (one still held open waits for a later run). */
function sweepAside(daemonDir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(daemonDir);
  } catch {
    return;
  }
  for (const n of names) if (/^agent-node\.old-\d+$/.test(n)) remove(path.join(daemonDir, n));
}

/**
 * The pinned zip's bytes: the copy kept in the record's folder when its SHA-256 is the pinned one, else a download, kept
 * there for the next swap (so a swap needs no network once a machine has it). The
 * bytes are hashed in memory and those same bytes unpacked, so nothing that changes the kept file after the read counts.
 */
async function pinnedZip(medium: string, d: AgentNodeDeps): Promise<Buffer> {
  const kept = path.join(medium, AGENT_NODE.zip);
  const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
  try {
    const b = fs.readFileSync(kept);
    if (sha(b) === AGENT_NODE.sha256) return b;
  } catch {
    // none kept yet
  }
  const bytes = await (d.download ?? fetchBytes)(`https://nodejs.org/dist/${AGENT_NODE.version}/${AGENT_NODE.zip}`);
  const sum = sha(bytes);
  if (sum !== AGENT_NODE.sha256) throw new Error(`${AGENT_NODE.zip} has SHA-256 ${sum}, not the pinned ${AGENT_NODE.sha256}`);
  try {
    // Older versions' zips go: one is kept.
    for (const n of fs.readdirSync(medium)) if (/^node-v[\d.]+-win-.*\.zip(\.part)?$/.test(n) && n !== AGENT_NODE.zip) remove(path.join(medium, n));
    fs.writeFileSync(`${kept}.part`, bytes);
    fs.renameSync(`${kept}.part`, kept);
  } catch {
    // Not kept: the next rollout downloads it again.
  }
  return bytes;
}

/**
 * Put a fresh copy of the pinned node at `<root>\tools\node` on every run, from the zip kept in the record's folder
 * (`pinnedZip`). Everything it writes stays in `<root>\tools` and `<root>\daemon\agent-node`. Each run says one line the
 * rollout log keeps: "node verified, not swapped" ('current') when the node there passed every check, and nothing is
 * renamed or unpacked (w7898); else "node reinstalled (why)", or a WARNING "node not reinstalled (why)" when it could not,
 * and then the node there stays (lothsahn's lockout rule: never leave the machine without node). A folder that cannot be
 * moved aside keeps its node: 'busy', its Low holders named and never ended (the warn-only stage), and the next rollout
 * tries again.
 *
 * A node with no record is always swapped for the fresh one, even when its files match: a folder this run unpacked and
 * labelled Medium is known to be nobody else's, while one a Low worker could once write may hold a Low label of its own
 * (one swap per machine, w5839's review).
 */
export async function ensureAgentNode(root: string, d: AgentNodeDeps): Promise<AgentNodeResult> {
  if (d.platform !== 'win32') return 'skipped';
  const dir = agentNodeDir(root);
  const stampFile = agentNodeStamp(root);
  const pin = d.pin ?? { exeSha256: AGENT_NODE.exeSha256, treeSha256: AGENT_NODE.treeSha256 };
  const tools = path.dirname(dir);
  const medium = agentNodeHome(root);
  const daemonDir = path.dirname(medium);
  sweepOld(tools, (d.now ?? Date.now)());
  sweepOld(medium, (d.now ?? Date.now)());
  sweepAside(daemonDir);
  // The record's folder first (w5876's review): a record a Low worker could write vouches for nothing, and a stage in a
  // folder it can write could be held open. Such a folder goes aside, unread, for a new one; one that cannot keeps the
  // node there (lothsahn's lockout rule).
  const homeBad = notAFolder(medium)
    ? 'is a link or a file, not a folder'
    : fs.existsSync(medium)
      ? (await labelCheck(medium, d))?.replace(/^its labels let/, 'has labels that let')
      : undefined;
  if (homeBad) {
    const aside = path.join(daemonDir, `agent-node.old-${(d.now ?? Date.now)()}`);
    try {
      fs.renameSync(medium, aside);
    } catch (e) {
      d.say(`WARNING: Agent node: node not checked: its record's folder ${medium} ${homeBad} and could not be put aside (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); the node there stays until the next rollout.`);
      return 'failed';
    }
    remove(aside);
  }
  // The processes below Medium with write access to either folder (w5882's review): a handle outlives a relabel, so
  // a folder some Low process can still write is never trusted, whatever its labels and hashes say. They are named, not
  // ended (w5926's review), and the node swapped. A Low process with read handles only (running this node, working in its
  // folder) is not named (w5886's review).
  // The labels first, then the holders (w5951's review, N3): once the labels let no Low process open the files for writing,
  // no new write handle can appear, so the holder read after them sees every one there will be, and what is hashed next
  // stays what runs.
  // Either read failing makes the node untrusted and swapped (w7898); both say why in the line. The holder read runs
  // when the labels already fail too (w5986, N4): a node a Low label leaves writable is the one whose Low writers the
  // next stage (w5952) must know by name, and the label read is the only one that sees a label any Low process can use.
  const lab = !homeBad && !notAFolder(dir) && fs.existsSync(path.join(dir, 'node.exe')) ? await labelCheck(dir, d) : undefined;
  const held = homeBad || notAFolder(dir) ? undefined : await warnLowHolders([dir, medium], true, d);
  const st = homeBad
    ? { ok: false as const, why: `its record's folder ${homeBad}` }
    : lab
      ? { ok: false as const, why: lab }
      : held
        ? { ok: false as const, why: held }
        : stampCheck(stampFile, dir, pin);
  // w7898 (lothsahn: "Skip the node swap when the installed node already verifies"): a node that passes every check stays
  // where it is; nothing is renamed or unpacked. Swapping it on every rollout (w5964's review, B1) made every agent then
  // running npm or npx (bash scripts that run node without exec, so bash holds `npm`/`npx` open) refuse the rename, and
  // the holder warning then named live agents' work on 15 rollouts of LothDesktop and 8 of BEAST and no rollback leftover
  // (w5952). The cost lothsahn took: a Low process that hides a write handle from the holder read (by moving it to a new
  // handle value while the read copies them one at a time, named in 0 of 12 reads) keeps it on a verified node until a
  // check fails or the pin changes. Only a failed check or a new pin swaps it.
  if (st.ok) {
    // The Low run's launcher goes where a stage would (a folder a run leaves is swept as a stage is), and the node there
    // is read as the agents meet it (w6865), as after a swap.
    const probe = path.join(medium, `node-${AGENT_NODE.version}-${(d.now ?? Date.now)()}.part`);
    const agents = agentsLine(await agentsCannotRun(dir, path.join(probe, 'low-probe'), d).catch((x: Error) => ({ problem: x.message })));
    remove(probe);
    d.say(`Agent node: node verified, not swapped: ${AGENT_NODE.version} at ${dir} (node.exe and its ${st.files} files match the record of the pinned download, no Low label or access entry of their own lets a Low worker write them, and the holder read named no process below Medium with write access)${agents}.`);
    return 'current';
  }
  const why = st.why;
  // Unpacked in the record's folder, which no daemon labels Low (`agentNodeHome`): its files are Medium from birth, so no
  // Low worker ever holds a handle to one, even while `tools` is Low (w5868's review). A rename keeps them so on the way to
  // `tools\node`, on the same volume.
  const stage = path.join(medium, `node-${AGENT_NODE.version}-${(d.now ?? Date.now)()}.part`);
  try {
    fs.mkdirSync(tools, { recursive: true });
    fs.mkdirSync(medium, { recursive: true });
    fs.mkdirSync(stage);
    // Setting the label below needs WRITE_OWNER, which Modify lacks: where the account's write to the stage comes from a
    // group's Modify (BEAST's F:\ffw inherits Authenticated Users:(M) from the drive, and the daemon's token is not
    // elevated, so Administrators:(F) does not count) icacls answered "Access is denied" on every rollout and no node was
    // put there (w6068). The ACL is the cause, not ReFS, the owner or the caller's integrity: on BEAST's F:, a folder with
    // that ACL, owned by the daemon's account and labelled at the caller's own level, was denied, and labelled once the
    // owner had granted itself Full (measured as in lowIntegrity.ts labelLow, w5402). The owner may always change the
    // DACL, so the account gets Full on the stage before anything is unpacked into it: every entry of the node then holds
    // it inherited, none of its own, which is what labelProblem asks of tools\node after the rename.
    const account = d.account ?? currentAccount();
    if (account) {
      const g = await d.exec('icacls', [stage, '/grant', `${account}:(OI)(CI)F`], { timeoutMs: 60_000 });
      if (g.code !== 0) throw new Error(`could not give ${account} Full on ${stage}, which labelling it Medium needs: ${(g.stderr || g.stdout).trim().slice(-200)}`);
    }
    const bytes = await pinnedZip(medium, d);
    const zip = path.join(stage, AGENT_NODE.zip);
    fs.writeFileSync(zip, bytes);
    const tar = d.tar ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    const x = await d.exec(tar, ['-xf', zip, '-C', stage], { timeoutMs: 10 * 60_000 });
    if (x.code !== 0) throw new Error(`tar could not unpack ${zip}: ${(x.stderr || x.stdout).trim().slice(-300)}`);
    const unpacked = path.join(stage, AGENT_NODE.zip.replace(/\.zip$/, ''));
    // Medium on its own label before it is hashed. The stage is in the record's folder, which no daemon labels Low
    // (`agentNodeHome`), so this changes nothing there today; it keeps the files Medium if a later daemon ever labels that
    // folder otherwise, and the hash after it sees whatever was written before.
    const lab = await d.exec('icacls', [unpacked, '/setintegritylevel', '(OI)(CI)medium'], { timeoutMs: 30 * 60_000 });
    if (lab.code !== 0) throw new Error(`could not label ${unpacked} Medium: ${(lab.stderr || lab.stdout).trim().slice(-200)}`);
    const fresh = treeHashes(unpacked);
    if (fresh['node.exe'] !== pin.exeSha256) throw new Error(`the unpacked node.exe has SHA-256 ${fresh['node.exe'] ?? 'none'}, not the pinned ${pin.exeSha256}`);
    if (treeDigest(fresh) !== pin.treeSha256) throw new Error(`the unpacked files' digest is ${treeDigest(fresh)}, not the pinned ${pin.treeSha256}`);
    const got = await versionOf(d, path.join(unpacked, 'node.exe'));
    if (got !== AGENT_NODE.version) throw new Error(`the unpacked node says ${got ?? 'nothing'}, not ${AGENT_NODE.version}`);
    let old: string | undefined;
    if (fs.existsSync(dir) || notAFolder(dir)) {
      old = path.join(tools, `node.old-${(d.now ?? Date.now)()}`);
      // A file or folder in it held open refuses the rename (w5882's review: a Low process holding one kept a planted node
      // in place on every rollout). The holders below Medium are named once, nothing is ended (w5926's review: the warn-only
      // stage), and the rename tried again after a moment; a folder still held keeps its node until the next rollout.
      let busy: string | undefined;
      let named: string | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          fs.renameSync(dir, old);
          busy = undefined;
          break;
        } catch (e) {
          busy = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
          if (attempt === 2) break;
          if (attempt === 0) named = await warnLowHolders([dir], false, d);
          await new Promise((res) => setTimeout(res, d.retryMs ?? 2000));
        }
      }
      if (busy) {
        const agents = agentsLine(await agentsCannotRun(dir, path.join(stage, 'low-probe'), d));
        d.say(`WARNING: Agent node: node not reinstalled (${why}): ${dir} is still in use (${busy}${named ? `; ${named}` : ''}); nothing is ended, and the node there stays until the next rollout${agents}.`);
        remove(stage);
        return 'busy';
      }
    }
    try {
      await moveIntoPlace(unpacked, dir, d);
    } catch (e) {
      // Never leave the machine without node: the old folder goes back, and if even that fails, the line says where it is.
      if (old) {
        try {
          fs.renameSync(old, dir);
        } catch (back) {
          d.say(`WARNING: Agent node: node not reinstalled (${why}): ${dir} is MISSING: the new node could not be moved in (${(e as Error).message}) nor the old one back from ${old} (${(back as Error).message}); the next rollout puts one there.`);
          remove(stage);
          return 'failed';
        }
      } else {
        d.say(`WARNING: Agent node: node not reinstalled (${why}): ${dir} is MISSING: there was none and the new one could not be moved in (${(e as Error).message}); the next rollout puts one there.`);
        remove(stage);
        return 'failed';
      }
      throw e;
    }
    // w6865: the node as the Low agents meet it where it now is. One the read fence's walk gave No-Read-Up while it was
    // staged inside the daemon's folder is labelled plain Medium here, where that walk never reaches, and run at Low.
    const agents = agentsLine(await agentsCannotRun(dir, path.join(stage, 'low-probe'), d));
    let unrecorded = '';
    try {
      remove(`${stampFile}.part`);
      fs.writeFileSync(`${stampFile}.part`, `${JSON.stringify({ version: AGENT_NODE.version, files: fresh, folder: folderId(dir) } satisfies Stamp)}\n`);
      fs.renameSync(`${stampFile}.part`, stampFile);
      for (const l of legacyStamps(root)) remove(l);
    } catch (e) {
      unrecorded = `; WARNING: its record could not be written (${(e as Error).message}), so the next rollout puts it there again`;
    }
    remove(stage);
    const kept = old && !remove(old) ? ` (${path.basename(old)} is still in use by a node that runs from it; a later rollout deletes it)` : '';
    d.say(`Agent node: node reinstalled (${why}): ${AGENT_NODE.version} at ${dir}; the daemon puts it first on its agents' PATH${kept}${unrecorded}${agents}.`);
    return 'installed';
  } catch (e) {
    const there = fs.existsSync(path.join(dir, 'node.exe')) && !notAFolder(dir);
    const agents = there ? agentsLine(await agentsCannotRun(dir, path.join(stage, 'low-probe'), d).catch((x: Error) => ({ problem: x.message }))) : '';
    remove(stage);
    const left = there ? 'the node there stays' : `${dir} has no node yet; the next rollout tries again`;
    d.say(`WARNING: Agent node: node not reinstalled (${why}): could not put ${AGENT_NODE.version} at ${dir}: ${(e as Error).message}; ${left}${agents}.`);
    return 'failed';
  }
}

/**
 * w6603: the daemon's own copy of the agents' pinned node, `<root>\daemon\node-<version>\node.exe`, so every Windows
 * worker runs its daemon on the same node as its agents, not whatever newest node the machine has (lothsahn: "every
 * windows box should be the same"). It lives in the daemon's folder, which no daemon version labels Low (`agentNodeHome`),
 * not in `tools\node`, which a rollout swaps (when its node fails a check or the pin changes) while the agents run from it. One folder per version: a rollback's
 * supervisor (run-daemon.ps1.old, machineDeployWin.ts) still finds the node it named, and a new pin never replaces the
 * folder the running daemon holds open.
 */
export const daemonNodeDir = (root: string) => path.join(root, 'daemon', DAEMON_NODE_FOLDER);
export const daemonNodeExe = (root: string) => path.join(daemonNodeDir(root), 'node.exe');

/**
 * Move a freshly unpacked node into place, tried again when Windows refuses it for a moment: PR #2818's Windows CI run
 * got EPERM here, probably a virus scanner or the node.exe just run for --version still holding the folder (w11578).
 */
async function moveIntoPlace(from: string, to: string, d: AgentNodeDeps): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (attempt === 5 || !['EPERM', 'EACCES', 'EBUSY'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      await new Promise((res) => setTimeout(res, d.retryMs ?? 1000));
    }
  }
}

/** Why the node at `dir` is not the pinned download, read by hashing; undefined when it is. Never runs it. */
function pinnedTreeProblem(dir: string, pin: Pin): string | undefined {
  if (notAFolder(dir)) return 'it is a link or a file, not a folder';
  if (!fs.existsSync(path.join(dir, 'node.exe'))) return 'it has no node.exe';
  const linked: string[] = [];
  const files = treeHashes(dir, linked);
  if (files['node.exe'] !== pin.exeSha256) return `its node.exe has SHA-256 ${files['node.exe']}, not the pinned ${pin.exeSha256}`;
  if (treeDigest(files) !== pin.treeSha256) return `its ${Object.keys(files).length} files are not the pinned download's (digest ${treeDigest(files)})`;
  if (linked.length) return `${linked.length} of its files have another hard link (${linked.slice(0, 3).join(', ')})`;
  return undefined;
}

/**
 * The daemon folder's node folders of other versions, and stages a run left, deleted unless a supervisor (run-daemon.ps1
 * or the rollback's run-daemon.ps1.old) names them. One a running daemon holds stays until a later run (Windows refuses
 * the delete).
 */
function sweepDaemonNodes(daemonDir: string, keep: string, now: number): void {
  let names: string[];
  try {
    names = fs.readdirSync(daemonDir);
  } catch {
    return;
  }
  const named = ['run-daemon.ps1', 'run-daemon.ps1.old']
    .map((n) => {
      try {
        return fs.readFileSync(path.join(daemonDir, n), 'utf8').toLowerCase();
      } catch {
        return '';
      }
    })
    .join('\n');
  for (const n of names) {
    const part = /^node-v[\d.]+-(\d+)\.part$/.exec(n);
    if (part) {
      if (now - Number(part[1]) >= STAGE_TTL_MS) remove(path.join(daemonDir, n));
      continue;
    }
    if (/^node-v[\d.]+\.old-\d+$/.test(n)) {
      remove(path.join(daemonDir, n));
      continue;
    }
    if (!/^node-v[\d.]+$/.test(n) || n === keep) continue;
    if (named.includes(path.join(daemonDir, n, 'node.exe').toLowerCase())) continue;
    remove(path.join(daemonDir, n));
  }
}

/**
 * Put the pinned node at `daemonNodeDir` for the daemon to run on (w6603), and answer its node.exe; undefined (with a
 * WARNING line) when it cannot, and then the caller keeps the node the daemon had (lothsahn's lockout rule: never leave
 * the machine without a node to run its daemon). A folder whose files hash to the pinned download is kept as it is: the
 * running daemon holds it open, and the daemon's folder is one no Low worker can write. Anything else there goes aside for
 * a fresh copy, unpacked from the zip `ensureAgentNode` keeps (`pinnedZip`), hashed and run once before it is put there.
 */
export async function ensureDaemonNode(root: string, d: AgentNodeDeps): Promise<string | undefined> {
  if (d.platform !== 'win32') return undefined;
  const pin = d.pin ?? { exeSha256: AGENT_NODE.exeSha256, treeSha256: AGENT_NODE.treeSha256 };
  const dir = daemonNodeDir(root);
  const exe = path.join(dir, 'node.exe');
  const daemonDir = path.dirname(dir);
  const now = (d.now ?? Date.now)();
  sweepDaemonNodes(daemonDir, path.basename(dir), now);
  let why = 'none there yet';
  if (fs.existsSync(dir) || notAFolder(dir)) {
    const bad = pinnedTreeProblem(dir, pin) ?? ((await versionOf(d, exe)) === AGENT_NODE.version ? undefined : `it does not say ${AGENT_NODE.version}`);
    if (!bad) return exe;
    why = bad;
    const aside = path.join(daemonDir, `${path.basename(dir)}.old-${now}`);
    try {
      fs.renameSync(dir, aside);
    } catch (e) {
      d.say(`WARNING: Daemon node: ${dir} is not the pinned ${AGENT_NODE.version} (${why}) and could not be put aside (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); the daemon keeps the node it had.`);
      return undefined;
    }
    remove(aside);
  }
  const stage = path.join(daemonDir, `node-${AGENT_NODE.version}-${now}.part`);
  try {
    fs.mkdirSync(stage, { recursive: true });
    fs.mkdirSync(agentNodeHome(root), { recursive: true });
    const zip = path.join(stage, AGENT_NODE.zip);
    fs.writeFileSync(zip, await pinnedZip(agentNodeHome(root), d));
    const tar = d.tar ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
    const x = await d.exec(tar, ['-xf', zip, '-C', stage], { timeoutMs: 10 * 60_000 });
    if (x.code !== 0) throw new Error(`tar could not unpack ${zip}: ${(x.stderr || x.stdout).trim().slice(-300)}`);
    const unpacked = path.join(stage, AGENT_NODE.zip.replace(/\.zip$/, ''));
    // Its own plain Medium label (No-Write-Up, no No-Read-Up), which a rename keeps: the read fence closes the daemon's
    // folder to Low reads and gives this folder back (daemonReads.ts FENCE_READ_ALLOW), but only once the restarted daemon's
    // label pass reaches it, minutes on LothDesktop (w5980); meanwhile the shims Low workers run start this node.exe, and
    // starting an exe needs read access (w6655's review). The account gets Full on the stage first, as for the agents' node
    // (w6068: setting a label needs WRITE_OWNER, which a group's Modify lacks).
    const account = d.account ?? currentAccount();
    if (account) {
      const g = await d.exec('icacls', [stage, '/grant', `${account}:(OI)(CI)F`], { timeoutMs: 60_000 });
      if (g.code !== 0) throw new Error(`could not give ${account} Full on ${stage}, which labelling it needs: ${(g.stderr || g.stdout).trim().slice(-200)}`);
    }
    const lab = await d.exec('icacls', [unpacked, '/setintegritylevel', '(OI)(CI)medium'], { timeoutMs: 30 * 60_000 });
    if (lab.code !== 0) throw new Error(`could not label ${unpacked} readable to Low workers: ${(lab.stderr || lab.stdout).trim().slice(-200)}`);
    const bad = pinnedTreeProblem(unpacked, pin);
    if (bad) throw new Error(`the unpacked node is not the pinned download: ${bad}`);
    const got = await versionOf(d, path.join(unpacked, 'node.exe'));
    if (got !== AGENT_NODE.version) throw new Error(`the unpacked node says ${got ?? 'nothing'}, not ${AGENT_NODE.version}`);
    await moveIntoPlace(unpacked, dir, d);
    remove(stage);
    d.say(`Daemon node: ${AGENT_NODE.version} put at ${dir} (${why}).`);
    return exe;
  } catch (e) {
    remove(stage);
    d.say(`WARNING: Daemon node: could not put ${AGENT_NODE.version} at ${dir} (${why}): ${(e as Error).message}; the daemon keeps the node it had, and the next update tries again.`);
    return undefined;
  }
}

/** The folder to put first on an agent's PATH: the root's agent node, once it is there (Windows), else the main install's (`parentRoot`: a light project daemon, w11595). */
export function agentNodePathDir(root: string | undefined, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync, parentRoot?: string): string | undefined {
  if (platform !== 'win32') return undefined;
  const at = [root, parentRoot].find((r) => r && exists(agentNodeExe(r)));
  return at ? agentNodeDir(at) : undefined;
}

/** w7004: the pinned node the Mac and Linux installer places (scripts/worker/tools.sh ff_node_dir): `<root>/daemon/node-<version>/bin/node`. */
export const posixDaemonNodeExe = (root: string) => path.posix.join(root, 'daemon', DAEMON_NODE_FOLDER, 'bin', 'node');

/** What a node's `--version` gave: its answer, undefined when it failed, or `timedOut` when it did not answer in 10 s. */
export type NodeVersionAnswer = string | undefined | { timedOut: true };
const runNodeVersion = (exe: string): NodeVersionAnswer => {
  const r = spawnSync(exe, ['--version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT') return { timedOut: true };
  return r.status === 0 ? r.stdout.trim() : undefined;
};

/**
 * w7004: on Mac and Linux, the installer's pinned node for the agents' PATH and the drift check: its file, once it is there
 * and `--version` answers the pinned version (tools.sh checked its download's SHA-256 before it put it there), else
 * undefined and `why` says why: the agents keep the computer's node, as before. Windows has its own (agentNodePathDir).
 * w7193: only where the daemon's configured folder (`appDir`, appDirOfConfig) is `<root>/daemon`, the folder tools.sh
 * places it in: the worker fences give back reads under the configured folder only, and `<root>/daemon` is otherwise
 * closed to them (READ_DENIED_IN_ROOT), so a node there on their PATH would not run. `why`'s second argument is true when
 * the node did not answer in time (the daemon then waits longer before it asks again).
 * w11595: a project's daemon has its own folder and runs the main install's node: `parentAppDir`'s, whose tool folders its
 * workers' fence gives back (daemonReads.ts codeReadBack).
 */
export function pinnedPosixNode(root: string | undefined, d: { platform?: NodeJS.Platform; appDir?: string; parentAppDir?: string; exists?: (p: string) => boolean; version?: (exe: string) => NodeVersionAnswer; why?: (w: string, timedOut?: boolean) => void } = {}): string | undefined {
  const platform = d.platform ?? process.platform;
  const why = d.why ?? (() => {});
  if (platform === 'win32') return void why('Windows has its own (tools\\node)');
  if (!root) return void why('no worker root');
  const placedIn = path.posix.join(root, 'daemon');
  const exe = d.parentAppDir ? path.posix.join(d.parentAppDir, DAEMON_NODE_FOLDER, 'bin', 'node') : posixDaemonNodeExe(root);
  if (!d.parentAppDir && d.appDir !== undefined && path.posix.resolve(d.appDir) !== path.posix.resolve(placedIn)) {
    return void why(`the daemon's folder is ${d.appDir}, not ${placedIn} where tools.sh places it, so fenced workers could not read ${exe}`);
  }
  if (!(d.exists ?? fs.existsSync)(exe)) return void why(`no file at ${exe}`);
  const v = (d.version ?? runNodeVersion)(exe);
  if (typeof v === 'object') return void why(`${exe} did not answer --version within 10 s`, true);
  if (v !== AGENT_NODE.version) return void why(v ? `${exe} answers ${v}, not the pinned ${AGENT_NODE.version}` : `${exe} did not run`);
  return exe;
}

/**
 * The node the workers' shims start (ff-pr, ff-leftovers, ffu-slot, the Unity slot shims, the gh shim and its credential
 * helper; w6672). On Windows: the root's agent node, the same pinned version, which Low workers already run. Not the
 * daemon's own copy (`daemonNodeDir`, w6603): that sits in `<root>\daemon`, which the read fence closes to Low reads, and its
 * read-back (FENCE_READ_ALLOW) is joined to the daemon's code folder, which on LothDesktop is `D:\workfw\daemon`, not
 * `V:fw\daemon`; there Git Bash answered "node.exe: Is a directory" for every worker. Elsewhere, or before the agent node
 * is in place: the daemon's own node, as before. A project's daemon places no node of its own, so it takes the main install's
 * (`parentRoot`, as agentNodePathDir does): without it every shim of a light project on LothDesktop failed that same way (w11567).
 */
export function shimNode(root: string | undefined, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync, execPath: string = process.execPath, parentRoot?: string): string {
  if (!root || platform !== 'win32') return execPath;
  // agentNodeExe's path, joined the Windows way on any host, as the tests run Windows layouts on Linux too.
  return [root, parentRoot].flatMap((r) => (r ? [path.win32.join(r, 'tools', 'node', 'node.exe')] : [])).find((p) => exists(p)) ?? execPath;
}

/** How Windows Firewall shows firewall.ps1's tailnet ($Tailnet: 100.64.0.0/10, fd7a:115c:a1e0::/48) in a rule's RemoteAddress. */
export const TAILNET_FORMS = ['100.64.0.0/255.192.0.0', '100.64.0.0/10', 'fd7a:115c:a1e0::/48'];

/** The tailnet and the home network (w6948: player slots and Unity editors); a hosted runner read 'LocalSubnet' back as that. */
export const HOME_FORMS = [...TAILNET_FORMS, 'LocalSubnet'];

/**
 * w8462: where Windows refuses the firewall cmdlets to this account ("Access is denied" on LothDesktop and LothLaptop,
 * where netsh asks for elevation too), the same rules are read from the firewall's own registry stores (the local one
 * and Group Policy's), which any account may read: one value per rule, its name the rule's id and its data
 * "v2.33|Action=Allow|Active=TRUE|Dir=In|Profile=Private|RA4=LocalSubnet|App=...|Name=...|EmbedCtxt=<group>|". Each
 * becomes the fields the cmdlets give: an absent Profile is 'Any', several are joined as the cmdlet does, and absent
 * remote addresses are 'Any'. Read only; "via=registry" on the read line says it was used.
 */
const REGISTRY_READ = `if (-not $apps.Count -or -not $inbound.Count) {
  $rApps = @(); $rAddrs = @(); $rIn = @(); $rSeen = @{}
  foreach ($store in @('HKLM:\\SYSTEM\\CurrentControlSet\\Services\\SharedAccess\\Parameters\\FirewallPolicy\\FirewallRules', 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\WindowsFirewall\\FirewallRules')) {
    try { $key = Get-Item -LiteralPath $store -ErrorAction Stop } catch { continue }
    foreach ($id in @($key.GetValueNames())) {
      try {
        if (-not $id -or $rSeen.ContainsKey($id)) { continue }
        $f = @{}; $pro = @(); $ra = @()
        foreach ($part in ([string]$key.GetValue($id)).Split('|')) {
          $i = $part.IndexOf('=')
          if ($i -lt 1) { continue }
          $kk = $part.Substring(0, $i); $vv = $part.Substring($i + 1)
          if ($kk -eq 'Profile') { $pro += $vv } elseif ($kk -match '^RA[46]2?$') { $ra += $vv } elseif (-not $f.ContainsKey($kk)) { $f[$kk] = $vv }
        }
        if ($f['Dir'] -ne 'In') { continue }
        $rSeen[$id] = 1
        $ra = @($ra | Select-Object -Unique)
        if (-not $ra.Count) { $ra = @('Any') }
        if ($f['App']) { $rApps += [pscustomobject]@{ InstanceID = $id; Program = $f['App'] } }
        $rAddrs += [pscustomobject]@{ InstanceID = $id; RemoteAddress = $ra }
        $rIn += [pscustomobject]@{ Name = $id; DisplayName = [string]$f['Name']; Enabled = $(if ($f['Active'] -eq 'TRUE') { 'True' } else { 'False' }); Action = [string]$f['Action']; Group = [string]$f['EmbedCtxt']; Profile = $(if ($pro.Count) { $pro -join ', ' } else { 'Any' }) }
      } catch { }
    }
  }
  if ($rIn.Count) { $apps = $rApps; $addrs = $rAddrs; $inbound = $rIn; $via = 'registry' }
}
`;

/**
 * The PowerShell that reads, with no administrator rights, whether Windows Firewall lets each program listen without a
 * prompt (w1742): "ok <path>" when an enabled inbound Allow rule names that exact path and no enabled Block does, else
 * "missing <path>"; then "stale=<n>", the inbound rules earlier prompts left for programs under `tmp` (outside the
 * install's own "Final Factory ..." groups), which firewall.ps1 -StaleUnder deletes. Three bulk reads (every application
 * filter, every address filter, every inbound rule) joined on the rule's id: one Get-NetFirewallApplicationFilter per
 * path took about 2.5 s each on lothdesktop's 696 rules (player_slots.py firewall, measured).
 *
 * For each path in `tailnetOnly` (w5581: the agents' node and ffu-server take connections from the tailnet only):
 * "from <path> <addresses>" for each enabled Allow rule naming it, and "wide <path>" unless every such rule's
 * RemoteAddress is the tailnet only (TAILNET_FORMS). A rule is narrow only when its addresses are read and positively
 * tailnet: BEAST's node rule allowed Any (the ops worker's elevated read, 2026-11-25) while the earlier check, which
 * looked for 'Any' in the bulk read, printed "tailnet only" on every tools run. A rule the bulk read has no address
 * filter for is read again on its own. Then "peer <path> <address>" for each connection that path's running process
 * has from outside loopback and the tailnet: what narrowing the rule would cut off; "peers notrunning <path>" or
 * "peers unread <path>" when that could not be seen, never a silent "none". "read ..." gives the counts read.
 *
 * For each path in `homeOk` (w6948: the player slots and the Unity editors, from the tailnet and the home network): the
 * same "from" and "wide" lines, with LocalSubnet allowed beside the tailnet (HOME_FORMS), and no peers. Then "public
 * <path>" when an allow rule naming it takes LocalSubnet on the Public profile (its Profile Any, unread, or with Public):
 * w8248 keeps the home network to Private and Domain networks, since on a Public one (airport wifi) LocalSubnet is
 * everyone on it. w8276: "half <path>" when its allow rules lack either half of the pair firewall.ps1 makes: one from the
 * tailnet only on every profile, and one taking LocalSubnet on the Private and Domain profiles (an install that failed
 * between the two, or a pre-w8248 combined rule, which is on Public too). An editor (`twoPairs`) has a pair per protocol,
 * TCP and UDP, so it needs two of each; a slot one (reviews of #1989: an install that stopped after the editor's TCP pair).
 *
 * w8386: "absent <path>" beside the program's usual lines when it is not on disk (an ffu slot not made yet, a cargo
 * profile never built): helperFlags leaves it out of the missing and blocked counts (nothing runs from it, and the
 * installer keeps its rules so the first build raises no prompt), yet an open rule on it is still seen (review of #2002).
 * "blocked <path>" beside "missing <path>" when an enabled Block rule beats its allow (Windows' allow-access prompt makes
 * them, outside the installer's groups; firewall.ps1 Add-Allow removes them for its own exact paths). A Block on the Public profile alone counts only
 * when the tailnet's adapter is Public (or unread): the pair's home-network half is Private and Domain only, so on
 * BEAST's Public Wi-Fi it blocks nothing the pair lets in. "tailnet public|private" says which was read.
 *
 * w8275 (`prompts`, warn only): one "prompt <there|gone|unknown>|<profile>|<remote addresses>|<enabled>|<program>|<rule id>|<display name>"
 * line per inbound Allow rule outside the install's groups ("Final Factory*") whose program is a finalfactory.exe or a
 * Unity.exe at any path: what Windows' allow-access prompt makes for a player or an editor (a Steam install's included).
 * Only read and said (parsePromptRules); nothing removes them until lothsahn's go (PROMPT_RULES_STAGE).
 */
export function firewallCheckScript(exes: string[], tmp: string, tailnetOnly: string[] = [], homeOk: string[] = [], twoPairs: string[] = [], prompts = false): string {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const under = `${path.win32.resolve(tmp).replace(/\\+$/, '')}\\`.toLowerCase();
  const narrow = tailnetOnly.length ? `@(${tailnetOnly.map(q).join(', ')})` : '@()';
  const home = homeOk.length ? `@(${homeOk.map(q).join(', ')})` : '@()';
  const two = twoPairs.length ? `@(${twoPairs.map(q).join(', ')})` : '@()';
  return `$ErrorActionPreference = 'Stop'
$progs = @{}
try { $apps = @(Get-NetFirewallApplicationFilter) } catch { $apps = @() }
try { $addrs = @(Get-NetFirewallAddressFilter) } catch { $addrs = @() }
try { $inbound = @(Get-NetFirewallRule -Direction Inbound) } catch { $inbound = @() }
$via = 'cim'
${REGISTRY_READ}$raw = @{}
foreach ($f in $apps) { if ($f.Program) { $progs[[string]$f.InstanceID] = ([string]$f.Program).ToLowerInvariant(); $raw[[string]$f.InstanceID] = [string]$f.Program } }
$from = @{}
foreach ($a in $addrs) { $from[[string]$a.InstanceID] = @($a.RemoteAddress | ForEach-Object { [string]$_ }) }
$allow = @{}; $block = @{}; $rules = @{}; $prof = @{}; $stale = 0
# w8386: a Block rule on the Public profile alone (what Windows' allow-access prompt leaves for the profile left
# unticked) stops nothing the pair takes while the tailnet's adapter is not Public: the home network's half is Private
# and Domain only. Any other Block, or one when the tailnet's adapter is Public or unread, beats every allow.
$tsPublic = $true
try { $tsp = @(Get-NetConnectionProfile -ErrorAction Stop | Where-Object { [string]$_.InterfaceAlias -like 'Tailscale*' }); if ($tsp.Count) { $tsPublic = @($tsp | Where-Object { [string]$_.NetworkCategory -eq 'Public' }).Count -gt 0 } } catch { $tsPublic = $true }
"tailnet $(if ($tsPublic) { 'public' } else { 'private' })"
function Blocks-Us([string]$pv) {
  if ($pv -match '^\\d+$') { $n = [int]$pv; if ($n -eq 0 -or ($n -band 3) -ne 0) { return $true }; return $tsPublic }
  if ((-not $pv) -or $pv -eq 'Any' -or $pv -match 'Domain|Private') { return $true }
  return $tsPublic
}
foreach ($r in $inbound) {
  $p = $progs[[string]$r.Name]
  if (-not $p) { continue }
  $prof[[string]$r.Name] = [string]$r.Profile
  if ([string]$r.Enabled -eq 'True') { if ([string]$r.Action -eq 'Allow') { $allow[$p] = 1; $rules[$p] = @($rules[$p]) + [string]$r.Name } elseif ([string]$r.Action -eq 'Block' -and (Blocks-Us ([string]$r.Profile))) { $block[$p] = 1 } }
  if ($p.StartsWith(${q(under)}) -and ([string]$r.Group) -notlike 'Final Factory*') { $stale++ }
}
"read apps=$($apps.Count) addrs=$($addrs.Count) inbound=$($inbound.Count) via=$via"
foreach ($e in @(${exes.map(q).join(', ')})) {
  $k = $e.ToLowerInvariant()
  if (-not (Test-Path -LiteralPath $e)) { "absent $e" }
  if ($allow[$k] -and -not $block[$k]) { "ok $e" } else { "missing $e"; if ($block[$k]) { "blocked $e" } }
}
$tailnet = @(${TAILNET_FORMS.map(q).join(', ')})
$procs = $null
if (${narrow}.Count) {
  try { $procs = @{}; foreach ($pr in @(Get-Process -ErrorAction SilentlyContinue)) { try { $pp = [string]$pr.Path } catch { $pp = '' }; if ($pp) { $pl = $pp.ToLowerInvariant(); $procs[$pl] = @($procs[$pl]) + $pr.Id } } } catch { $procs = $null }
}
foreach ($e in ${narrow}) {
  $k = $e.ToLowerInvariant()
  $wideSaid = $false
  try {
  $isWide = $false
  foreach ($n in @($rules[$k] | Where-Object { $_ })) {
    $ra = $from[$n]
    if ($null -eq $ra) { try { $ra = @(Get-NetFirewallRule -Name $n | Get-NetFirewallAddressFilter | ForEach-Object { $_.RemoteAddress } | ForEach-Object { [string]$_ }) } catch { $ra = @() } }
    "from $e $(@($ra) -join ',')"
    if (-not @($ra).Count -or @($ra | Where-Object { $tailnet -notcontains $_ }).Count) { $isWide = $true }
  }
  if ($isWide) { "wide $e"; $wideSaid = $true }
  try {
    if ($null -eq $procs) { throw 'no process list' }
    $ids = @($procs[$k] | Where-Object { $_ })
    if (-not $ids.Count) { "peers notrunning $e" } else {
      $ports = @(Get-NetTCPConnection -State Listen -OwningProcess $ids -ErrorAction SilentlyContinue | ForEach-Object { $_.LocalPort })
      foreach ($c in @(Get-NetTCPConnection -State Established -OwningProcess $ids -ErrorAction SilentlyContinue)) {
        $ra = [string]$c.RemoteAddress
        if ($ports -notcontains $c.LocalPort) { continue }
        if ($ra -eq '::1' -or $ra.StartsWith('127.') -or $ra.StartsWith('::ffff:127.')) { continue }
        $v4 = $ra -replace '^::ffff:', ''
        $o = $v4.Split('.')
        if ($o.Count -eq 4 -and ($o[0] -as [int]) -eq 100 -and ($o[1] -as [int]) -ge 64 -and ($o[1] -as [int]) -le 127) { continue }
        if ($ra.ToLowerInvariant().StartsWith('fd7a:115c:a1e0:')) { continue }
        "peer $e $($ra):$($c.LocalPort)"
      }
    }
  } catch { "peers unread $e" }
  } catch { if (-not $wideSaid) { "wide $e" }; "from $e unread: $($_.Exception.Message -replace '\\s+', ' ')" }
}
$twoPairs = ${two}
$homeNet = @(${HOME_FORMS.map(q).join(', ')})
foreach ($e in ${home}) {
  $k = $e.ToLowerInvariant()
  try {
    $isWide = $false; $isPublic = $false; $nTail = 0; $nHome = 0
    $mine = @($rules[$k] | Where-Object { $_ })
    foreach ($n in $mine) {
      $ra = $from[$n]
      if ($null -eq $ra) { $ra = @(Get-NetFirewallRule -Name $n | Get-NetFirewallAddressFilter | ForEach-Object { $_.RemoteAddress } | ForEach-Object { [string]$_ }) }
      "from $e $(@($ra) -join ',')"
      if (-not @($ra).Count -or @($ra | Where-Object { $homeNet -notcontains $_ }).Count) { $isWide = $true }
      $pv = [string]$prof[$n]
      $num = $pv -match '^\\d+$'
      $onPublic = if ($num) { ([int]$pv -eq 0) -or (([int]$pv -band 4) -ne 0) } else { (-not $pv) -or $pv -eq 'Any' -or $pv -match 'Public' }
      $onAll = if ($num) { ([int]$pv -eq 0) -or (([int]$pv -band 7) -eq 7) } else { (-not $pv) -or $pv -eq 'Any' -or ($pv -match 'Domain' -and $pv -match 'Private' -and $pv -match 'Public') }
      $onHome = if ($num) { ([int]$pv -eq 0) -or (([int]$pv -band 3) -eq 3) } else { (-not $pv) -or $pv -eq 'Any' -or ($pv -match 'Domain' -and $pv -match 'Private') }
      if ($onPublic -and @($ra) -contains 'LocalSubnet') { $isPublic = $true }
      if ($onAll -and @($ra).Count -and -not @($ra | Where-Object { $tailnet -notcontains $_ }).Count) { $nTail++ }
      if ($onHome -and @($ra) -contains 'LocalSubnet') { $nHome++ }
    }
    if ($isWide) { "wide $e" }
    if ($isPublic) { "public $e" }
    $want = if ($twoPairs -contains $e) { 2 } else { 1 }
    if ($mine.Count -and -not ($nTail -ge $want -and $nHome -ge $want)) { "half $e" }
  } catch { "wide $e"; "from $e unread: $($_.Exception.Message -replace '\\s+', ' ')" }
}
${prompts ? PROMPT_LINES : ''}"stale=$stale"
`;
}

/**
 * w8275: the "prompt" lines (firewallCheckScript with `prompts`): every inbound Allow rule outside the install's groups
 * on a finalfactory.exe or Unity.exe, with its profile, remote addresses, whether it is enabled and whether its program
 * is still on disk. A program path never holds "|", so it goes before the rule's display name, which may.
 */
const PROMPT_LINES = `# A refused read (an account without the right, through a runner that does not stop on it) reads no rules at all: said
# as unread, never as none (a real Windows install has hundreds of inbound rules).
if (-not $apps.Count -or -not $inbound.Count) { "prompt unread||||||the firewall read gave no rules (apps=$($apps.Count) inbound=$($inbound.Count)): the read was refused or failed" }
# w8483: as firewall.ps1's RemoveGone region (only a fixed drive; no linked folder); a test defines its own first.
if (-not (Get-Command Get-DriveKind -CommandType Function -ErrorAction SilentlyContinue)) {
  function Get-DriveKind([string]$d) { [string]([IO.DriveInfo]::new($d)).DriveType }
}
if (-not (Get-Command Test-Linked -CommandType Function -ErrorAction SilentlyContinue)) {
  function Test-Linked([string]$d) { try { [bool]([IO.File]::GetAttributes($d) -band [IO.FileAttributes]::ReparsePoint) } catch { $true } }
}
$seenPath = @{}
foreach ($r in $inbound) {
  try {
    $p = $progs[[string]$r.Name]
    if (-not $p -or [string]$r.Action -ne 'Allow' -or ([string]$r.Group) -like 'Final Factory*') { continue }
    $leaf = ($p -split '[\\\\/]')[-1]
    if ($leaf -ne 'finalfactory.exe' -and $leaf -ne 'unity.exe') { continue }
    $pr = $raw[[string]$r.Name]
    # A path the account may not look into throws or reads false: 'unknown' when it throws, so the rule is still listed.
    # A network path (\\\\server\\share, or one an expanded variable makes) is not looked at: it could stall the read.
    # w8483: the same "gone" as firewall.ps1 -RemoveGone (Get-ProgramThere), which removes exactly the rules said gone here:
    # a path with an environment variable (the elevated account's would differ), one not on a drive letter, on a network
    # drive or on a drive not present is not looked at.
    $full = $pr
    if ($seenPath.ContainsKey($full)) { $there = $seenPath[$full] }
    elseif ($full -match '%' -or $full -notmatch '^[A-Za-z]:[\\\\/]') { $there = 'unknown' }
    else {
      try {
        if ((Get-DriveKind $full.Substring(0, 2)) -ne 'Fixed') { $there = 'unknown' }
        elseif (-not (Test-Path -LiteralPath $full.Substring(0, 3))) { $there = 'unknown' }
        elseif (Test-Path -LiteralPath $full) { $there = 'there' }
        else {
          # A linked folder (junction, symlink, mount) above the program's place may point at what is offline: unknown.
          $there = 'gone'
          $d = [IO.Path]::GetDirectoryName($full)
          while ($d.Length -gt 3 -and -not (Test-Path -LiteralPath $d)) { $d = [IO.Path]::GetDirectoryName($d) }
          while ($d.Length -gt 3) { if (Test-Linked $d) { $there = 'unknown'; break }; $d = [IO.Path]::GetDirectoryName($d) }
        }
      } catch { $there = 'unknown' }
    }
    $seenPath[$full] = $there
    $ra = $from[[string]$r.Name]
    if ($null -eq $ra -and $addrs.Count) { try { $ra = @(Get-NetFirewallRule -Name $r.Name | Get-NetFirewallAddressFilter | ForEach-Object { $_.RemoteAddress } | ForEach-Object { [string]$_ }) } catch { $ra = @() } }
    # The address cmdlets ignore Stop: a refused read is empty, never 'Any' (every rule has at least Any).
    if ($null -eq $ra -or -not @($ra).Count) { $ra = @('unread') }
    "prompt $there|$([string]$r.Profile)|$(@($ra) -join ',')|$([string]$r.Enabled)|$($pr -replace '[\\r\\n|]+', ' ')|$([string]$r.Name -replace '[\\r\\n|]+', ' ')|$([string]$r.DisplayName -replace '[\\r\\n]+', ' ')"
  } catch { "prompt unread|||||$($r.Name -replace '[\\r\\n|]+', ' ')|$($_.Exception.Message -replace '\\s+', ' ')" }
}
`;

/** One Windows-prompt rule (w8275), as a "prompt" line says it. */
export interface PromptRule {
  /** The program is on disk ('there'), not ('gone'), its path could not be looked at ('unknown'), or the rule could not be read ('unread'). */
  there: 'there' | 'gone' | 'unknown' | 'unread';
  profile: string;
  /** The remote addresses; ['unread'] when the read gave none. */
  remote: string[];
  enabled: boolean;
  program: string;
  /** The rule's Name (its id: what a later enforce stage removes; a prompt's own says its protocol, "TCP Query User{...}..."). */
  id: string;
  /** Its display name, or the error of an unread rule. */
  name: string;
}

/** The "prompt" lines of firewallCheckScript's answer (w8275); [] when it has none. */
export function parsePromptRules(out: string): PromptRule[] {
  return out
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.startsWith('prompt '))
    .map((l) => {
      const f = l.slice('prompt '.length).split('|');
      const there = f[0] === 'there' || f[0] === 'gone' || f[0] === 'unknown' ? f[0] : 'unread';
      return { there, profile: f[1] ?? '', remote: (f[2] ?? '').split(',').filter(Boolean), enabled: f[3] === 'True', program: f[4] ?? '', id: f[5] ?? '', name: f.slice(6).join('|') };
    });
}

/**
 * firewallCheckScript's answer: the paths without an allow rule, the tailnet-only paths an allow rule opens to any
 * address (w5581), and the count of stale temp rules; undefined when unreadable.
 */
export function parseFirewallCheck(out: string): { missing: string[]; blocked: string[]; absent: string[]; wide: string[]; public: string[]; half: string[]; stale: number; from: string[]; peers: string[]; peersUnknown: string[]; read?: string } | undefined {
  const lines = out.replace(/\r/g, '').split('\n').map((l) => l.trim()).filter(Boolean);
  const stale = lines.map((l) => /^stale=(\d+)$/.exec(l)).find(Boolean);
  if (!stale) return undefined;
  const after = (word: string) => lines.filter((l) => l.startsWith(`${word} `)).map((l) => l.slice(word.length + 1));
  const read = lines.find((l) => l.startsWith('read '))?.slice(5);
  return { missing: after('missing'), blocked: after('blocked'), absent: after('absent'), wide: after('wide'), public: after('public'), half: after('half'), stale: Number(stale[1]), from: after('from'), peers: after('peer'), peersUnknown: after('peers'), ...(read ? { read } : {}) };
}
