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
/**
 * The release file of one deploy (w7143 review): each deploy's holder watches a file of its own, so a second deploy's holder,
 * which removes its own file as it starts, can never remove a release the first deploy has just written.
 */
export const releaseFileFor = (token: string) => `update-lock.${token.replace(/[^A-Za-z0-9-]/g, '')}.release`;
/** w7189: the file one deploy touches while it lives, so its holder lets go soon after the portal dies. */
export const renewFileFor = (token: string) => `update-lock.${token.replace(/[^A-Za-z0-9-]/g, '')}.renew`;
/**
 * How often the deploy touches its renew file, and how old the holder lets it get: three missed renewals and some. Each
 * renewal is timed from the start of the one before (w7192), so one that hangs to its 60 s timeout does not push the next.
 */
export const RENEW_MS = 2 * 60_000;
export const STALE_MS = 7 * 60_000;
export const HOLD_MARK = 'FFLOCK';
/**
 * The holder lets go by itself this long after it took the lock (counted from the take, not from its start: with the lock's
 * own 15 min wait first, a holder process lives up to about 55 min). A deploy's own steps take at most 10 + 10 + 3 min.
 */
export const HOLD_MAX_MS = 40 * 60_000;
/**
 * How long the deploy waits for the holder's answer with no line from it: the lock's own 15 min wait, a slow start. The
 * wait starts again at each line the holder prints (w7192): the lock says one every 60 s while it waits, so a holder that
 * is slow to start and then waits the whole 15 min is still answered for, and not gone past under enforce.
 */
export const ANSWER_MS = 20 * 60_000;
/**
 * The most the deploy ever waits for the holder's answer, lines or not (w7198): a silent start (ANSWER_MS), the lock's own
 * 15 min wait (UPDATE_LOCK.waitMs) and 5 min more. This one never starts again, so a holder that prints forever cannot
 * hold the deploy forever.
 */
export const ANSWER_CAP_MS = ANSWER_MS + 15 * 60_000 + 5 * 60_000;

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

/** No lock: what the deploy goes on with when no holder could be started. */
export const NO_LOCK: RemoteLock = { held: false, how: 'none', release: async () => undefined };

/**
 * The packed lock code, or undefined after a warning when it cannot be read (w7143 review): reading it is part of starting
 * the holder, so it fails like a holder that cannot run (the deploy goes on without the lock), not like the deploy itself.
 */
export async function packedLockCode(root: string, say: (line: string) => void, read = lockCode): Promise<string | undefined> {
  try {
    return packCode(await read(root));
  } catch (e) {
    say(`WARNING: update lock (w7143, warn): could not read the lock's code (${(e as Error).message}); the deploy goes on without the lock.`);
    return undefined;
  }
}

/** Unpacks the base64 JSON on stdin into the folder in argv[1]; backticks only, so it sits in a bash single-quoted word. */
const UNPACK_JS =
  'const fs=require(`fs`),p=require(`path`);let s=``;process.stdin.on(`data`,(d)=>(s+=d)).on(`end`,()=>{const m=JSON.parse(Buffer.from(s,`base64`).toString(`utf8`));' +
  'for(const[k,v]of Object.entries(m)){const f=p.join(process.argv[1],k);fs.mkdirSync(p.dirname(f),{recursive:true});fs.writeFileSync(f,v)}})';

/**
 * A Mac's holder session (bash -s): unpack the code, then exec the holder, whose stdin is then the session's own (it lets go
 * when it closes). `dir` is the daemon's folder as a shell word (machineDeploy.ts: '"$HOME/.ff-factory"' or a quoted path).
 */
export function macHoldScript(o: { dir: string; node: string; flag: boolean; what: string; code: string; maxMs?: number; releaseFile?: string; renewFile?: string; staleMs?: number }): string {
  return `set -e
F=${o.dir}
D="$F/${LOCK_CODE_DIR}"
rm -rf "$D" && mkdir -p "$D"
${sq(o.node)} -e '${UNPACK_JS}' "$D" <<'FFLOCKCODE'
${o.code}
FFLOCKCODE
exec ${sq(o.node)}${o.flag ? ' --experimental-strip-types' : ''} --no-warnings "$D/scripts/worker/updateLockHold.ts" "$F" ${sq(o.what)} "$F/${o.releaseFile ?? RELEASE_FILE}" ${o.maxMs ?? HOLD_MAX_MS} stdin${o.renewFile ? ` "$F/${o.renewFile}" ${o.staleMs ?? STALE_MS}` : ''}
`;
}

/** w7189: touch the deploy's renew file, only while it is there (the holder removes it when it lets go). */
export function macRenewScript(dir: string, renewFile: string): string {
  // touch -c (BSD and GNU) creates no file: a renewal that comes after the holder removed it leaves nothing (w7192).
  return `F=${dir}\ntouch -c "$F/${renewFile}"\n`;
}

export function winRenewScript(appDir: string | undefined, renewFile: string): string {
  return `$F = ${win.appDirExpr(appDir)}\n$p = Join-Path $F '${renewFile}'\nif (Test-Path -LiteralPath $p) { [IO.File]::SetLastWriteTimeUtc($p, [DateTime]::UtcNow) }\n`;
}

export function macReleaseScript(dir: string, releaseFile = RELEASE_FILE): string {
  return `F=${dir}\nmkdir -p "$F" && : > "$F/${releaseFile}"\n`;
}

/**
 * A Windows PC's holder session (the PowerShell bootstrap of machineDeployWin.ts, the code in $FFData): unpack, then run the
 * holder with each line of its output passed on as it comes. Not under machineDeployWin's head: its Stop preference would
 * turn the holder's stderr into a thrown error.
 */
export function winHoldScript(o: { appDir?: string; node: string; flag: boolean; what: string; maxMs?: number; releaseFile?: string; renewFile?: string; staleMs?: number }): string {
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
$argv = @(${o.flag ? "'--experimental-strip-types', " : ''}'--no-warnings', (Join-Path $D 'scripts\\worker\\updateLockHold.ts'), $F, ${win.psq(o.what)}, (Join-Path $F '${o.releaseFile ?? RELEASE_FILE}'), '${o.maxMs ?? HOLD_MAX_MS}'${o.renewFile ? `, '-', (Join-Path $F '${o.renewFile}'), '${o.staleMs ?? STALE_MS}'` : ''})
& ${win.psq(o.node)} @argv | ForEach-Object { [Console]::Out.WriteLine([string]$_); [Console]::Out.Flush() }
exit $LASTEXITCODE
`;
}

export function winReleaseScript(appDir?: string, releaseFile = RELEASE_FILE): string {
  return `$F = ${win.appDirExpr(appDir)}\n$null = New-Item -ItemType Directory -Force -Path $F\n[IO.File]::WriteAllText((Join-Path $F '${releaseFile}'), '')\n`;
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
  /** w7189: touch the holder's renew file; run every `renewMs` while the lock is held, until release. */
  renew?: () => Promise<unknown>;
}

/** Minimal child-process shape `holdLock` needs, so unit tests can drive its timers deterministically without spawning a real process. */
export interface HoldChild {
  stdout: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown; destroy?(): unknown };
  stderr: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown; destroy?(): unknown };
  stdin: { on(event: 'error', cb: () => void): unknown; write(data: string): unknown; end(data?: string): unknown; destroy?(): unknown };
  on(event: 'close', cb: (code: number | null) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
  kill(): unknown;
  unref?(): unknown;
}

/**
 * Start the holder session and wait for its answer. Every line before it goes to `say` (the lock's waits); an answer that
 * never comes (no node, a session that fails) goes on without the lock, as warn does, and says why. Never throws.
 */
export function holdLock(
  s: HoldSession,
  say: (line: string) => void,
  o: { answerMs?: number; answerCapMs?: number; exitWaitMs?: number; renewMs?: number; spawn?: (cmd: string, args: string[], opts: { windowsHide: boolean }) => HoldChild } = {},
): Promise<RemoteLock> {
  return new Promise((resolve) => {
    const child: HoldChild = (o.spawn ?? spawn)(s.cmd, s.args, { windowsHide: true });
    let buf = '';
    let err = '';
    let answered = false;
    let closed = false;
    // Once the holder's session closes (the holder let go: released, stale, its deadline), there is nothing to renew.
    const closedP = new Promise<void>((r) => child.on('close', () => ((closed = true), (stopped = true), clearTimeout(renewing), r())));
    // w7189: renew while held, one run at a time; a failed run is said and retried at the next tick (the holder lets go
    // only after several missed ones).
    let renewing: NodeJS.Timeout | undefined;
    let renewInFlight: Promise<unknown> | undefined;
    let stopped = false;
    const every = o.renewMs ?? RENEW_MS;
    const renewLoop = (inMs = every) => {
      if (stopped || !s.renew) return;
      renewing = setTimeout(async () => {
        if (stopped) return;
        const began = Date.now();
        const p = Promise.resolve().then(() => s.renew!());
        renewInFlight = p;
        try {
          await p;
        } catch (e) {
          if (!stopped) say(`Update lock (w7189): could not renew the lock (${(e as Error).message}); trying again at the next renewal, every ${Math.round(every / 60_000)} min.`);
        } finally {
          if (renewInFlight === p) renewInFlight = undefined;
        }
        renewLoop(Math.max(0, every - (Date.now() - began)));
      }, inMs);
      renewing.unref();
    };
    let releasing: Promise<void> | undefined;
    const doRelease = async () => {
      stopped = true;
      clearTimeout(renewing);
      if (!closed) {
        try {
          await s.release();
        } catch (e) {
          say(`Update lock (w7143): could not ask the holder to let go (${(e as Error).message}); its session is ended instead.`);
        }
        if (s.keepOpen && !closed) {
          try {
            child.stdin.end();
          } catch {
            // already ended or destroyed
          }
        }
        await Promise.race([closedP, new Promise((r) => setTimeout(r, o.exitWaitMs ?? 30_000).unref())]);
        if (!closed) {
          child.kill();
          // Wait briefly for the killed child to close its stdio; if a Windows grandchild inherited the pipes,
          // 'close' will not fire until that grandchild exits, so destroy the pipes and unref the child so they
          // cannot keep this process alive (w11828).
          if (!closed) await Promise.race([closedP, new Promise((r) => setTimeout(r, 2_000).unref())]);
          if (!closed) {
            child.stdin.destroy?.();
            child.stdout.destroy?.();
            child.stderr.destroy?.();
            child.unref?.();
          }
        }
      }
      // Wait for any in-flight renewal so its child process / timer finishes before release() returns (w11828).
      if (renewInFlight) await renewInFlight.catch(() => undefined);
    };
    const release = () => (releasing ??= doRelease());
    const answer = (held: boolean, how: string) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      clearTimeout(cap);
      if (held) renewLoop();
      resolve({ held, how, release });
    };
    const goOn = (why: string) => {
      say(`WARNING: update lock (w7143, warn): ${why}; the deploy goes on without the lock.`);
      answer(false, 'none');
      void release();
    };
    const answerMs = o.answerMs ?? ANSWER_MS;
    const noAnswer = () => setTimeout(() => goOn(`no answer and no line from the lock's holder in ${Math.round(answerMs / 60_000)} min`), answerMs);
    let timer = noAnswer();
    const capMs = o.answerCapMs ?? ANSWER_CAP_MS;
    const cap = setTimeout(() => goOn(`no answer from the lock's holder in ${Math.round(capMs / 60_000)} min, the most the deploy waits for one`), capMs);
    child.stdout.on('data', (d) => {
      buf += String(d).replace(/\r\n/g, '\n');
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        // Only a line with something in it shows the holder is alive (w7198): empty ones restart nothing.
        if (!answered && line) {
          clearTimeout(timer);
          timer = noAnswer();
        }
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
