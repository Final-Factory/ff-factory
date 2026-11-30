// w7143: the portal's ssh deploy (server/machineDeploy.ts deploy) holds the target machine's update lock (<daemon>/update.lock,
// scripts/worker/updateLock.ts, w7121) while it builds app.new and swaps it in, as the installer and the link update job do.
// Warn-only, like w7121: it waits at most 15 min for another updater, then goes on without the lock and says so.
//
// The lock is taken on the machine itself, by a small node program (scripts/worker/updateLockHold.ts) the deploy ships with
// the lock's code into <daemon>/update-lock-code and runs in the foreground of a session of its own for the deploy's length:
//   - The holder prints `FFLOCK <how> held=<bool>` once it has the lock (or warn went on); the deploy's steps start then.
//   - The deploy lets go by writing <daemon>/update-lock.release in a second, short session; the holder releases and exits.
//   - Recovery with nobody at the machine: a portal that dies drops the session (a Mac's node gets SIGHUP and releases, or
//     dies and leaves a stale lock with a dead pid); where a session's end does not reach the holder, its deadline
//     (HOLD_MAX_MS) releases. Other updaters meanwhile wait at most their own 15 min, then go on (warn).
// Linux PCs are never deployed over ssh (deploy throws: scripts/worker/install.sh), so only macOS and Windows sessions are here.
import { spawn } from 'node:child_process';
import { run } from './proc.ts';
import * as win from './machineDeployWin.ts';

/** The files the holder needs, as they sit in the checkout (they import node builtins and each other only). */
export const LOCK_CODE_FILES = ['scripts/worker/updateLockHold.ts', 'scripts/worker/updateLock.ts', 'machine/processStart.ts'];
export const LOCK_CODE_DIR = 'update-lock-code';
export const RELEASE_FILE = 'update-lock.release';
export const HOLD_MARK = 'FFLOCK';
/** The holder lets go by itself this long after it took the lock: a deploy's own steps take at most 10 + 10 + 3 min. */
export const HOLD_MAX_MS = 40 * 60_000;
/** How long the deploy waits for the holder's answer: the lock's own 15 min wait, its 60 s lines, and a slow start. */
export const ANSWER_MS = 20 * 60_000;

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The lock code as {path: content}, with a package.json that makes the .ts files ES modules, read from `root`'s HEAD (the commit the deploy ships). */
export async function lockCode(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = { 'package.json': '{ "type": "module" }\n' };
  for (const f of LOCK_CODE_FILES) {
    const r = await run('git', ['-C', root, 'show', `HEAD:${f}`]);
    if (r.code !== 0) throw new Error(`the update lock's code (${f}) is not in ${root}'s HEAD: ${r.stderr.trim()}`);
    out[f] = r.stdout;
  }
  return out;
}

export const packCode = (files: Record<string, string>) => Buffer.from(JSON.stringify(files), 'utf8').toString('base64');

/** Unpacks the base64 JSON on stdin into the folder in argv[1]; backticks only, so it sits in a bash single-quoted word. */
const UNPACK_JS =
  'const fs=require(`fs`),p=require(`path`);let s=``;process.stdin.on(`data`,(d)=>(s+=d)).on(`end`,()=>{const m=JSON.parse(Buffer.from(s,`base64`).toString(`utf8`));' +
  'for(const[k,v]of Object.entries(m)){const f=p.join(process.argv[1],k);fs.mkdirSync(p.dirname(f),{recursive:true});fs.writeFileSync(f,v)}})';

/**
 * A Mac's holder session (bash -s): unpack the code, then exec the holder, whose stdin is then the session's own (it lets go
 * when it closes). `dir` is the daemon's folder as a shell word (machineDeploy.ts: '"$HOME/.ff-factory"' or a quoted path).
 */
export function macHoldScript(o: { dir: string; node: string; flag: boolean; what: string; code: string; maxMs?: number }): string {
  return `set -e
F=${o.dir}
D="$F/${LOCK_CODE_DIR}"
rm -rf "$D" && mkdir -p "$D"
${sq(o.node)} -e '${UNPACK_JS}' "$D" <<'FFLOCKCODE'
${o.code}
FFLOCKCODE
exec ${sq(o.node)}${o.flag ? ' --experimental-strip-types' : ''} --no-warnings "$D/scripts/worker/updateLockHold.ts" "$F" ${sq(o.what)} "$F/${RELEASE_FILE}" ${o.maxMs ?? HOLD_MAX_MS} stdin
`;
}

export function macReleaseScript(dir: string): string {
  return `F=${dir}\nmkdir -p "$F" && : > "$F/${RELEASE_FILE}"\n`;
}

/**
 * A Windows PC's holder session (the PowerShell bootstrap of machineDeployWin.ts, the code in $FFData): unpack, then run the
 * holder with each line of its output passed on as it comes. Not under machineDeployWin's head: its Stop preference would
 * turn the holder's stderr into a thrown error.
 */
export function winHoldScript(o: { appDir?: string; node: string; flag: boolean; what: string; maxMs?: number }): string {
  return `$F = ${win.appDirExpr(o.appDir)}
$D = Join-Path $F '${LOCK_CODE_DIR}'
if (Test-Path -LiteralPath $D) { Remove-Item -LiteralPath $D -Recurse -Force }
$m = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($FFData)) | ConvertFrom-Json
$utf8 = New-Object Text.UTF8Encoding $false
foreach ($q in $m.PSObject.Properties) {
  $file = Join-Path $D ($q.Name -replace '/', '\\')
  $null = New-Item -ItemType Directory -Force -Path (Split-Path -Parent $file)
  [IO.File]::WriteAllText($file, [string]$q.Value, $utf8)
}
$argv = @(${o.flag ? "'--experimental-strip-types', " : ''}'--no-warnings', (Join-Path $D 'scripts\\worker\\updateLockHold.ts'), $F, ${win.psq(o.what)}, (Join-Path $F '${RELEASE_FILE}'), '${o.maxMs ?? HOLD_MAX_MS}')
& ${win.psq(o.node)} @argv | ForEach-Object { [Console]::Out.WriteLine([string]$_); [Console]::Out.Flush() }
exit $LASTEXITCODE
`;
}

export function winReleaseScript(appDir?: string): string {
  return `$F = ${win.appDirExpr(appDir)}\n$null = New-Item -ItemType Directory -Force -Path $F\n[IO.File]::WriteAllText((Join-Path $F '${RELEASE_FILE}'), '')\n`;
}

/**
 * w7121 enforce: the deploy stops when the machine's holder refused (its daemon.json `updateLock` is enforce and another
 * live updater still held the lock after the wait). Nothing was changed on the machine; the holder's lines said who holds it.
 */
export function stopIfRefused(lock: RemoteLock): void {
  if (lock.how === 'refused') throw new Error("Not deploying: another update holds this machine's update lock (updateLock enforce, w7121). Nothing was changed; deploy again once it ends.");
}

/** A remote lock the deploy holds: `held` false when warn went on without it or no holder could run. */
export interface RemoteLock {
  held: boolean;
  how: string;
  release: () => Promise<void>;
}

/** How a session is started and released: the program, its stdin (kept open when `keepOpen`), and the release run. */
export interface HoldSession {
  cmd: string;
  args: string[];
  stdin: string;
  keepOpen: boolean;
  release: () => Promise<unknown>;
}

/**
 * Start the holder session and wait for its answer. Every line before it goes to `say` (the lock's waits); an answer that
 * never comes (no node, a session that fails) goes on without the lock, as warn does, and says why. Never throws.
 */
export function holdLock(s: HoldSession, say: (line: string) => void, o: { answerMs?: number; exitWaitMs?: number } = {}): Promise<RemoteLock> {
  return new Promise((resolve) => {
    const child = spawn(s.cmd, s.args, { windowsHide: true });
    let buf = '';
    let err = '';
    let answered = false;
    let closed = false;
    const closedP = new Promise<void>((r) => child.on('close', () => ((closed = true), r())));
    const release = async () => {
      if (closed) return;
      try {
        await s.release();
      } catch (e) {
        say(`Update lock (w7143): could not ask the holder to let go (${(e as Error).message}); its session is ended instead.`);
      }
      await Promise.race([closedP, new Promise((r) => setTimeout(r, o.exitWaitMs ?? 30_000).unref())]);
      if (!closed) child.kill();
    };
    const answer = (held: boolean, how: string) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      resolve({ held, how, release });
    };
    const goOn = (why: string) => {
      say(`WARNING: update lock (w7143, warn): ${why}; the deploy goes on without the lock.`);
      answer(false, 'none');
      void release();
    };
    const timer = setTimeout(() => goOn(`no answer from the lock's holder in ${Math.round((o.answerMs ?? ANSWER_MS) / 60_000)} min`), o.answerMs ?? ANSWER_MS);
    child.stdout.on('data', (d) => {
      buf += String(d).replace(/\r\n/g, '\n');
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = new RegExp(`^${HOLD_MARK} (\\w+) held=(true|false)$`).exec(line);
        if (m && !answered) answer(m[2] === 'true', m[1]);
        else if (line && !line.startsWith(`${HOLD_MARK} released`)) say(line);
      }
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => goOn(`its holder did not start (${e.message})`));
    child.on('close', (code) => {
      if (!answered) goOn(`its holder ended before it answered (exit code ${code}${err.trim() ? `: ${err.trim().split('\n').slice(-3).join(' | ')}` : ''})`);
    });
    child.stdin.on('error', () => undefined);
    if (s.keepOpen) child.stdin.write(s.stdin);
    else child.stdin.end(s.stdin);
  });
}
