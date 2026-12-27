/**
 * How the installer starts its elevated half on Windows (w7036). Before w7036 the elevated process ran node.exe and
 * worker.ts from the checkout and appended to a log in %TEMP%: all of it writable by the account, so a process of the
 * account could change the code an elevated process ran, or link the log elsewhere.
 *
 * The protected route: the elevated process is Windows PowerShell from System32, its whole program on its own command
 * line (-EncodedCommand: a stub that inflates elevate-bootstrap.ps1 with this plan's values written in), which no process
 * of the account can change once the UAC prompt has started it. That program makes <Program Files>\ffw-elevated\<tag>
 * (Administrators and SYSTEM only, in a folder only an administrator can create in), copies node.exe and the code the
 * steps run into it, checks each copy against the SHA-256 the caller read here, and runs node from there with an
 * allowlisted environment and only the node flags allowed below. The log is in that folder, the one file the account
 * may read; the caller reads it back.
 *
 * Enforce by default (w7049): a folder that cannot be made or checked, or a copy whose hash differs, is refused (exit
 * 86) and no step runs. FFW_ELEVATED_ROUTE=warn runs the route before w7036 instead, with a WARNING; =old is exactly the
 * launch before w7036. Both matter only for a launch that is not elevated (a UAC prompt someone accepts): an update over
 * the portal's ssh is already elevated, runs the steps in-process and never takes this route, so it is always open.
 *
 * Pure apart from reading files: the plan is built and checked on every OS (elevatedRoute.test.ts); it is run only on
 * Windows (elevate.test.ts, in the Windows job).
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Hex, SID_RE, type CheckMode, type ElevatedStep } from './elevatedCheck.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BOOTSTRAP = path.join(HERE, 'elevate-bootstrap.ps1');

/** The code the elevated half runs, relative to the checkout: elevatedRun.ts's imports and the scripts the steps call. */
export const ELEVATED_CODE = [
  'scripts/worker/elevatedRun.ts',
  'scripts/worker/elevatedCheck.ts',
  'scripts/worker/portalSsh.ts',
  // w7722: portalSsh.ts's admin probe (a PowerShell string and a regex, no imports), moved to machine/ so the daemon has it
  'machine/adminProbe.ts',
  // w6599: the read log step (its code imports only node's modules and these; readLogTask.test.ts)
  'scripts/worker/readLogTask.ts',
  'machine/readLogNames.ts',
  'machine/csHelper.ts',
  'machine/winReadLog.cs',
  // w7248: the baseline runner step (baselineRunner.ts imports only node's modules and readLogTask.ts) and its runner
  'scripts/worker/baselineRunner.ts',
  'scripts/worker/baselineRunner.ps1',
  'scripts/worker/firewall.ps1',
  'scripts/worker/defender.ps1',
  'scripts/worker/devdrive.ps1',
  'scripts/privileged/devdrive-lib.ps1',
  'scripts/privileged/ffsb-helper.ps1',
  'scripts/privileged/refs-dedup-repair.ps1',
  'scripts/install-privileged-helpers.ps1',
];

/** The exit code of a refused protected launch (enforce, the default since w7049). */
export const REFUSED_EXIT = 86;

/**
 * What the caller shows of a launch: every log of the plan that exists and holds text, the protected folder's first
 * (w7048 finding 7). Not the first that exists: a warn-only fallback after the folder was made leaves an empty protected
 * log, and the WARNING is in the old route's log. Only an administrator can write in the protected parent, so its log is
 * not the account's to plant. Exported for tests.
 */
export function readElevatedLogs(logs: string[], read: (f: string) => string = (f) => fs.readFileSync(f, 'utf8')): { text: string; found: boolean } {
  const texts: string[] = [];
  let found = false;
  for (const f of logs) {
    let t: string;
    try {
      t = read(f);
    } catch {
      continue;
    }
    found = true;
    if (t.trim()) texts.push(t.trimEnd());
  }
  return { text: texts.join('\n'), found };
}

/** Start-Process passes the argument string to CreateProcess, whose command line stops at 32767 characters. */
export const MAX_ELEVATED_LINE = 30_000;

export type RouteMode = 'warn' | 'enforce' | 'old';
// w7049: enforce unless FFW_ELEVATED_ROUTE is old (the route before w7036) or warn (the fallback with a WARNING), the recoveries.
export const routeMode = (v: string | undefined): RouteMode => (v === 'old' || v === 'warn' ? v : 'enforce');

/** Node flags the protected copy keeps (w7036: "check node.exe itself and its execArgv"): type stripping and warnings only. */
const ALLOWED_FLAG = /^--(experimental-strip-types|experimental-transform-types|no-experimental-strip-types|no-warnings|no-deprecation|disable-warning=[A-Za-z0-9_-]{1,64})$/;
export function allowedNodeFlags(execArgv: string[]): { flags: string[]; dropped: string[] } {
  const flags: string[] = [];
  const dropped: string[] = [];
  for (const a of execArgv) (ALLOWED_FLAG.test(a) ? flags : dropped).push(a);
  return { flags, dropped };
}

/** One argument as CommandLineToArgvW reads it back (quotes, and the backslashes before them doubled). */
export function winQuote(a: string): string {
  if (a && !/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}
export const winLine = (args: string[]) => args.map(winQuote).join(' ');

/** A PowerShell single-quoted literal: nothing in it is expanded, and ' is written twice. */
export function psLiteral(v: string): string {
  if (/[\0-\x1f\x7f‘’‚‛]/.test(v)) throw new Error(`a value for the elevated launch has a control character or a curly quote: ${JSON.stringify(v)}`);
  return `'${v.replace(/'/g, "''")}'`;
}

/** The bootstrap's program text, its comments and blank lines left out, with the values written in where it says # FFW-VALUES. */
export function bootstrapText(source: string, values: Record<string, string | boolean | string[][]>): string {
  const at = source.indexOf('# FFW-VALUES');
  if (at < 0) throw new Error('elevate-bootstrap.ps1 has no # FFW-VALUES line');
  const lit = (v: string | boolean | string[][]): string => {
    if (typeof v === 'boolean') return v ? '$true' : '$false';
    if (typeof v === 'string') return psLiteral(v);
    // A list of rows: @(@(..),@(..)), and @(,@(..)) for one row, which @() would otherwise flatten.
    const rows = v.map((row) => `@(${row.map(psLiteral).join(',')})`);
    return rows.length === 1 ? `@(,${rows[0]})` : `@(${rows.join(',')})`;
  };
  const head = Object.entries(values).map(([k, v]) => `$${k} = ${lit(v)}`);
  const body = source
    .slice(at)
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith('#'));
  return [...head, ...body].join('\n');
}

/**
 * The program on the command line (w7048 finding 1: the whole program as -EncodedCommand was 36,300 characters on the
 * Windows runner, over the limit): a stub that inflates the program, compressed here (raw deflate, base64), and
 * dot-sources it; the program sets $ffwExit, which the stub exits with. Both halves are on the command line.
 */
export function stubText(program: string): string {
  const z = zlib.deflateRawSync(Buffer.from(program, 'utf8'), { level: 9 }).toString('base64');
  return `$ErrorActionPreference='Stop';$ffwExit=1;$z=[IO.Compression.DeflateStream]::new([IO.MemoryStream]::new([Convert]::FromBase64String('${z}')),[IO.Compression.CompressionMode]::Decompress);$t=[IO.StreamReader]::new($z,[Text.UTF8Encoding]::new($false)).ReadToEnd();. ([scriptblock]::Create($t));exit $ffwExit`;
}

/** -EncodedCommand's value: the program as UTF-16LE, base64. */
export const encodeCommand = (text: string) => Buffer.from(text, 'utf16le').toString('base64');

/** Each step's -File script moved from the checkout to the protected copy; every other field as it was. */
export function rewriteSteps(steps: ElevatedStep[], src: string, dir: string): ElevatedStep[] {
  const map = new Map(ELEVATED_CODE.filter((r) => r.endsWith('.ps1')).map((r) => [path.win32.join(src, ...r.split('/')).toLowerCase(), path.win32.join(dir, ...r.split('/'))]));
  return steps.map((s) => {
    if (s.kind !== 'firewall' && s.kind !== 'dev-drive') return s;
    const i = s.args.indexOf('-File');
    const to = i >= 0 ? map.get(String(s.args[i + 1]).toLowerCase()) : undefined;
    return to ? { ...s, args: s.args.map((a, j) => (j === i + 1 ? to : a)) } : s;
  });
}

/** `whoami /user /fo csv /nh`'s output → the account's SID, or undefined. */
export function sidFromWhoami(out: string): string | undefined {
  const m = /"([^"]*)"\s*$/.exec(out.trim());
  return m && SID_RE.test(m[1]) ? m[1] : undefined;
}

export interface PlanInput {
  /** The checkout (worker.ts SRC), the code's source. */
  src: string;
  /** The Windows folder (SystemRoot): System32's PowerShell. */
  windowsDir: string;
  /** Program Files: the protected folders go in <Program Files>\ffw-elevated, where only an administrator can create. */
  programFiles: string;
  /** pid-uuid, unique to this launch. */
  tag: string;
  /** The caller's %TEMP%, where the two steps files are written (each checked by its hash) and the old route's log goes. */
  tempDir: string;
  steps: ElevatedStep[];
  /** process.execPath and process.execArgv. */
  nodeExe: string;
  execArgv: string[];
  /** The calling account's SID (read access to the folder and its log); undefined runs the old route with a warning. */
  userSid?: string;
  root?: string;
  /** FFW_ELEVATED_HASH=warn (w7032's recovery): --hash warn to the elevated half. */
  hashWarn?: boolean;
  /** The field check's mode (w7035: callerCheckMode, enforce unless FFW_ELEVATED_CHECK=warn): --check to the elevated half, either route. */
  check?: CheckMode;
  mode: RouteMode;
  readFile?: (file: string) => Buffer;
}

export interface Plan {
  /** The program Start-Process starts elevated, and its argument string (FFW_NODE, FFW_ARGS for elevate.ts's launch). */
  exe: string;
  argLine: string;
  /** Files the caller writes (flag wx) before the launch and removes after it. */
  writes: { file: string; bytes: Buffer }[];
  /** Where the elevated half's log will be: the protected folder's first, else the old route's. */
  logs: string[];
  /** The protected folder, if this plan uses it. */
  dir?: string;
  /** Notes for the caller's output (why the old route, a flag dropped). */
  warnings: string[];
}

/**
 * The elevated launch (w7036): the protected route unless the mode is old, or it cannot be built (no SID, a line too
 * long), in which case the route before w7036 with the reason as a WARNING (or a refusal under enforce).
 */
export function elevatedPlan(p: PlanInput): Plan {
  const read = p.readFile ?? ((f: string) => fs.readFileSync(f));
  const runJs = path.win32.join(p.src, 'scripts', 'worker', 'elevatedRun.ts');
  const tail = [...(p.root ? ['--root', p.root] : []), ...(p.hashWarn ? ['--hash', 'warn'] : []), ...(p.check ? ['--check', p.check] : [])];
  const oldLog = path.win32.join(p.tempDir, `ff-worker-elevated-${p.tag}.log`);
  const oldFile = path.win32.join(p.tempDir, `ff-worker-elevated-${p.tag}.json`);
  const oldBytes = Buffer.from(JSON.stringify(p.steps), 'utf8');
  const powershell = path.win32.join(p.windowsDir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // The route before w7036, unchanged (worker.ts elevated): the recovery, and the fallback below.
  const old = (warnings: string[]): Plan => ({
    exe: p.nodeExe,
    argLine: winLine([...p.execArgv, path.win32.join(p.src, 'scripts', 'worker', 'worker.ts'), 'elevated', '--steps', oldFile, '--sha256', sha256Hex(oldBytes), '--log', oldLog, ...tail]),
    writes: [{ file: oldFile, bytes: oldBytes }],
    logs: [oldLog],
    warnings,
  });
  if (p.mode === 'old') return old(['WARNING: protected elevated launch (w7036): off by FFW_ELEVATED_ROUTE=old; the steps run from the checkout as before w7036.']);
  const fail = (why: string): Plan => {
    if (p.mode === 'enforce') throw new Error(`refused the elevated launch (w7036, enforce: the default since w7049; FFW_ELEVATED_ROUTE=old or warn is the recovery): ${why}`);
    return old([`WARNING: protected elevated launch (w7036, warn only): ${why}; the steps run from the checkout instead.`]);
  };
  if (!p.userSid || !SID_RE.test(p.userSid)) return fail('could not read this account\'s SID (whoami /user)');
  const dir = path.win32.join(p.programFiles, 'ffw-elevated', p.tag);
  const { flags, dropped } = allowedNodeFlags(p.execArgv);
  const warnings = dropped.map((f) => `WARNING: protected elevated launch (w7036): node flag ${f} is not one the protected copy runs with; left out.`);
  const steps = rewriteSteps(p.steps, p.src, dir);
  const bytes = Buffer.from(JSON.stringify(steps), 'utf8');
  const file = path.win32.join(p.tempDir, `ff-worker-elevated-${p.tag}.protected.json`);
  const files = [['node.exe', p.nodeExe, sha256Hex(read(p.nodeExe))], ...ELEVATED_CODE.map((r) => [r.replace(/\//g, '\\'), path.win32.join(p.src, ...r.split('/')), sha256Hex(read(path.win32.join(p.src, ...r.split('/'))))])];
  const program = bootstrapText(read(BOOTSTRAP).toString('utf8'), {
    Tag: p.tag,
    Dir: dir,
    UserSid: p.userSid,
    Files: files,
    StepsSrc: file,
    StepsSha: sha256Hex(bytes),
    NodeFlags: winLine(flags),
    NodeArgs: winLine([...tail, ...warnings.flatMap((w) => ['--warning', w])]),
    Enforce: p.mode === 'enforce',
    OldNode: p.nodeExe,
    OldArgs: winLine([...p.execArgv, runJs, '--steps', oldFile, '--sha256', sha256Hex(oldBytes), '--log', oldLog, ...tail]),
  });
  const argLine = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${encodeCommand(stubText(program))}`;
  if (argLine.length > MAX_ELEVATED_LINE) return fail(`its command line would be ${argLine.length} characters, over ${MAX_ELEVATED_LINE}`);
  return {
    exe: powershell,
    argLine,
    writes: [
      { file, bytes },
      { file: oldFile, bytes: oldBytes },
    ],
    logs: [path.win32.join(dir, 'elevated.log'), oldLog],
    dir,
    warnings,
  };
}
