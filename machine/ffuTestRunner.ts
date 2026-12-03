// The cargo runner of every ffu slot (w7904, docs/test-history.md): `<slot>/.cargo/config.toml` (writeSlotCargoConfig in
// machine/ffuSlots.ts) names this file as `[target.'cfg(all())'] runner`, so cargo starts every binary it runs through it
// (`cargo test`, `cargo run`, `cargo bench`). Self-contained on purpose: the slot keeps its own copy (.cargo/ffu-test-runner.ts),
// which runs on the node FF Factory runs on, and imports nothing of FF Factory's.
//
// A libtest binary (cargo's deps/ folder, not harness = false, no --bench, --exact or own output format) run in a worker's
// shell (FF_TEST_HISTORY_DIR set) runs with `-Z unstable-options --report-time` (RUSTC_BOOTSTRAP=1 in its environment, which
// the processes a test starts inherit: libtest's per-test timer is unstable), so each result line gains its time
// (`ok <0.130s>`), and its stdout comes through a pipe (no colour; passed through as it comes, all of it before the runner
// exits, with the binary's exit code or signal). Once it ends, its tests' results and times join the one local test record
// of its cargo run (`<stamp>-<8 hex>.running.json` in FF_TEST_HISTORY_DIR, owned by cargo's pid, the runner's parent), which
// the machine daemon sends once cargo has exited (machine/testHistorySpool.ts): one record per `cargo test`, not one per
// binary, and the checkout's fingerprint taken once. Everything else (`cargo run`, doctests, a person's shell, a binary that
// is no libtest) runs untouched. A record that cannot be written changes nothing.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const FFU_REPO = 'Final-Factory/ffu';
const MAX_MESSAGE = 4000;
/** What the record keeps of a binary's output: the result lines are read from it (a long log keeps its newest part). */
const MAX_OUTPUT = 32 * 1024 * 1024;
// --exact: one test by name, as cargo-nextest runs each test, in parallel: no record, so no two runs append at once.
const OWN_FORMAT = ['--format', '--list', '-q', '--quiet', '-Z', '--report-time', '--bench', '--help', '-h', '--exact'];

export interface RunnerTest {
  name: string;
  outcome: 'pass' | 'fail' | 'skip';
  ms: number;
  message?: string;
}

/** The arguments that make libtest time each test, or none when the caller's own arguments set its output or run no test. */
export function reportArgs(args: readonly string[]): string[] {
  if (args.some((a) => OWN_FORMAT.some((f) => a === f || a.startsWith(`${f}=`)))) return [];
  return ['-Z', 'unstable-options', '--report-time'];
}

/** The target names of a package whose `harness = false` (no libtest: they take no libtest flag). */
export function noHarness(manifestText: string): Set<string> {
  const out = new Set<string>();
  for (const block of manifestText.split(/^\s*\[/m).slice(1)) {
    const nl = block.indexOf('\n');
    const head = (nl < 0 ? block : block.slice(0, nl)).trim();
    const body = nl < 0 ? '' : block.slice(nl + 1);
    if (!/^\[?(test|bench|bin|lib|example)\]\]?/.test(head)) continue;
    // the file cargo builds names the target with `_` for each `-`, as targetOf reads it
    if (/^\s*harness\s*=\s*false\b/m.test(body)) out.add((/^\s*name\s*=\s*"([^"]+)"/m.exec(body)?.[1] ?? '').replace(/-/g, '_'));
  }
  return out;
}

/** A test binary's target as cargo names its file: `deps/<target>-<16 hex>[.exe]` → the target, else undefined. */
export function targetOf(exe: string): string | undefined {
  if (path.basename(path.dirname(exe)) !== 'deps') return undefined;
  return /^(.+)-[0-9a-f]{16}(?:\.exe)?$/i.exec(path.basename(exe))?.[1];
}

const RESULT = /^test (.+?) \.\.\. (ok|FAILED|ignored(?:, .*?)?)(?: <(\d+(?:\.\d+)?)s>)?\s*$/;
const OPEN = /^test (.+?) \.\.\. ?(.*)$/;
const LATE = /(ok|FAILED|ignored(?:, .*?)?)(?: <(\d+(?:\.\d+)?)s>)?\s*$/;
const SECTION = /^---- (.+?) stdout ----\s*$/;

/** Each test libtest's output names, `<prefix>::<test>` (prefix: `<package>/<target>`), as ffu's tools/test_results.py reads it. */
export function parseLibtest(text: string, prefix: string): RunnerTest[] {
  const tests = new Map<string, RunnerTest>();
  const put = (name: string, word: string, secs: string | undefined) => {
    const outcome = word === 'ok' ? 'pass' : word === 'FAILED' ? 'fail' : word.startsWith('ignored') ? 'skip' : undefined;
    if (!outcome) return;
    const full = `${prefix}::${name}`;
    tests.set(full, { name: full, outcome, ms: secs ? Math.round(Number(secs) * 1000) : 0 });
  };
  const lines = text.split(/\r?\n/);
  let pending: string | undefined;
  let seen: string[] = [];
  for (const line of lines) {
    let m = RESULT.exec(line);
    if (m) {
      put(m[1]!, m[2]!, m[3]);
      pending = undefined;
      continue;
    }
    m = OPEN.exec(line);
    if (m) {
      // --nocapture: the test's own output comes between "test x ... " and its result
      pending = m[1]!;
      seen = [m[2]!];
      const late = m[2] ? LATE.exec(m[2]) : null;
      if (late) {
        put(pending, late[1]!, late[2]);
        pending = undefined;
      }
      continue;
    }
    if (pending) {
      const late = LATE.exec(line.trim());
      if (late && late.index === 0) {
        put(pending, late[1]!, late[2]);
        const t = tests.get(`${prefix}::${pending}`);
        if (late[1] === 'FAILED' && t) {
          const msg = seen.join('\n').trim();
          if (msg) t.message = msg.slice(0, MAX_MESSAGE);
        }
        pending = undefined;
      } else seen.push(line);
    }
  }
  // the failures' messages: "---- name stdout ----" up to the next section or the "failures:" list
  let cur: string | undefined;
  let buf: string[] = [];
  const flush = () => {
    const t = cur === undefined ? undefined : tests.get(`${prefix}::${cur}`);
    const msg = buf.join('\n').trim();
    if (t && msg) t.message = msg.slice(0, MAX_MESSAGE);
  };
  for (const line of lines) {
    const m = SECTION.exec(line);
    if (m) {
      flush();
      cur = m[1]!;
      buf = [];
    } else if (cur !== undefined) {
      if (line.trim() === 'failures:' || line.startsWith('test result:')) {
        flush();
        cur = undefined;
        buf = [];
      } else buf.push(line);
    }
  }
  flush();
  return [...tests.values()];
}

/** One binary's entries; a failed binary with no failing test named (a crash, an abort, a kill) is one failing `(binary)` entry. */
export function binaryTests(pkg: string, target: string, exit: string | undefined, text: string): RunnerTest[] {
  const prefix = `${pkg}/${target.replace(/-/g, '_')}`;
  const got = parseLibtest(text, prefix);
  if (exit && !got.some((t) => t.outcome === 'fail')) {
    const tail = text.trim().split(/\r?\n/).slice(-30).join('\n');
    got.push({ name: `${prefix}::(binary)`, outcome: 'fail', ms: 0, message: `${exit}\n${tail}`.slice(0, MAX_MESSAGE) });
  }
  return got;
}

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return r.status === 0 ? r.stdout.trim() : '';
};

/** The checkout's head, base (merge base with origin/main), branch and each path that differs from the base with its blob hash. */
export function fingerprint(cwd: string): Record<string, unknown> {
  const top = git(cwd, 'rev-parse', '--show-toplevel');
  if (!top) return {};
  const head = git(top, 'rev-parse', 'HEAD');
  const base = git(top, 'merge-base', 'HEAD', 'origin/main');
  const branch = git(top, 'rev-parse', '--abbrev-ref', 'HEAD');
  const out: Record<string, unknown> = { project: top, head, base, branch };
  if (!base) return out;
  // -z: each path as it is (no quoting of non-ASCII or tab names), NUL apart
  const paths = [...new Set([...git(top, 'diff', '--name-only', '-z', base).split('\0'), ...git(top, 'ls-files', '-z', '--others', '--exclude-standard').split('\0')])].filter(Boolean).sort();
  if (paths.length > 2000) return { ...out, changesTruncated: true };
  const there = paths.filter((p) => fs.existsSync(path.join(top, p)) && fs.statSync(path.join(top, p)).isFile());
  const hashes = there.length ? git(top, 'hash-object', '--', ...there).split(/\r?\n/) : [];
  // a hash that failed (a file gone or unreadable, a command line too long): the run keeps no changes rather than wrong ones
  // ("deleted" for files that are there); the labeller then has only its head to compare (server/testHistory.ts, local re-run labels)
  if (hashes.length !== there.length || hashes.some((h) => !/^[0-9a-f]{40,64}$/.test(h))) return out;
  const got = new Map(there.map((p, i) => [p, hashes[i] ?? '']));
  out.changes = Object.fromEntries(paths.map((p) => [p, got.get(p) || 'deleted']));
  return out;
}

const iso = (t: number) => new Date(t).toISOString();
const stamp = (t: number) => iso(t).replace(/[-:]/g, '').replace(/\.(\d{3})Z$/, '$1Z');

/** Remove the .part files of runners killed while writing, an hour on. */
function clearParts(dir: string, now: number): void {
  try {
    for (const n of fs.readdirSync(dir)) {
      if (!n.endsWith('.part')) continue;
      const f = path.join(dir, n);
      if (now - fs.statSync(f).mtimeMs > 3_600_000) fs.rmSync(f, { force: true });
    }
  } catch {
    // another runner cleared it
  }
}

const RUNNING = /^[0-9TZ]{18,20}-[0-9a-f]{8}\.running\.json$/;

/** The running record in dir that cargo run `owner` (its pid) started, if any. */
function ownedRecord(dir: string, owner: number): { file: string; rec: Record<string, unknown> } | undefined {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => RUNNING.test(n));
  } catch {
    return undefined;
  }
  for (const n of names) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as Record<string, unknown>;
      if ((rec.owner as { pid?: unknown } | undefined)?.pid === owner) return { file: path.join(dir, n), rec };
    } catch {
      // being replaced, or not ours
    }
  }
  return undefined;
}

/** Whether a process runs (kill 0; EPERM: it runs, as another user's). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Add one binary's tests to the record of its cargo run in dir (`owner`: cargo's pid): the run's `.running.json`, made by its
 * first binary with the checkout's fingerprint, which the daemon sends once that pid has exited. Without an owner, one
 * finished `.json` record. Answers the file. Never throws.
 */
export function writeRecord(dir: string, tests: readonly RunnerTest[], started: number, finished: number, mode: string, cwd: string, env: NodeJS.ProcessEnv = process.env, owner?: number): string | undefined {
  try {
    if (!tests.length) return undefined;
    fs.mkdirSync(dir, { recursive: true });
    const had = owner === undefined ? undefined : ownedRecord(dir, owner);
    let file: string;
    let rec: Record<string, unknown>;
    if (had) {
      file = had.file;
      const names = new Set(tests.map((t) => t.name));
      const old = Array.isArray(had.rec.tests) ? (had.rec.tests as RunnerTest[]).filter((t) => !names.has(t.name)) : [];
      rec = { ...had.rec, finished: iso(finished), tests: [...old, ...tests] };
    } else {
      file = path.join(dir, `${stamp(started)}-${randomBytes(4).toString('hex')}${owner === undefined ? '' : '.running'}.json`);
      // owner first: the daemon's spool reads only the start of a running file for it (testHistorySpool.ts ownerGone)
      rec = {
        ...(owner === undefined ? {} : { owner: { pid: owner } }),
        version: 1, repo: FFU_REPO, mode, started: iso(started), finished: iso(finished), machine: env.FF_MACHINE_ID ?? os.hostname(),
        ...fingerprint(cwd), ...(env.FF_SESSION_ID ? { session: env.FF_SESSION_ID } : {}), tmp: env.TMPDIR ?? env.TEMP ?? '',
        tests,
      };
    }
    // the spool never reads a .part; this one's name is this process's, and a killed runner's is cleared below
    const part = `${file}.${process.pid}.part`;
    fs.writeFileSync(part, JSON.stringify(rec));
    fs.renameSync(part, file);
    clearParts(dir, finished);
    return file;
  } catch {
    return undefined;
  }
}

/** Whether to record this binary's run, and the target to name its tests by. */
export function recordable(exe: string, args: readonly string[], env: NodeJS.ProcessEnv): { target: string; pkg: string } | undefined {
  if (!env.FF_TEST_HISTORY_DIR || env.FF_FFU_TEST_RUNNER === 'off') return undefined;
  const target = targetOf(exe);
  const pkg = env.CARGO_PKG_NAME;
  if (!target || !pkg || !reportArgs(args).length) return undefined;
  try {
    if (env.CARGO_MANIFEST_DIR && noHarness(fs.readFileSync(path.join(env.CARGO_MANIFEST_DIR, 'Cargo.toml'), 'utf8')).has(target)) return undefined;
  } catch {
    // no manifest to read: a libtest binary is the usual case
  }
  return { target, pkg };
}

function main(argv: string[]): void {
  const [exe, ...args] = argv;
  if (!exe) {
    process.stderr.write('ffu-test-runner: no program to run\n');
    process.exit(101);
  }
  const rec = recordable(exe, args, process.env);
  // cargo's pid, read now: once cargo is gone (Ctrl-C, a timeout) the runner is re-parented to 1 or a subreaper
  const owner = process.ppid;
  const started = Date.now();
  const child = spawn(exe, rec ? [...args, ...reportArgs(args)] : args, {
    stdio: ['inherit', rec ? 'pipe' : 'inherit', 'inherit'],
    env: rec ? { ...process.env, RUSTC_BOOTSTRAP: '1' } : process.env,
    windowsHide: false,
  });
  // a reader that went away early (`| head`): stop passing output on, never crash
  process.stdout.on('error', () => undefined);
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout?.on('data', (b: Buffer) => {
    process.stdout.write(b);
    chunks.push(b);
    size += b.length;
    while (size > MAX_OUTPUT && chunks.length > 1) size -= chunks.shift()!.length;
  });
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const relay = (s: NodeJS.Signals) => () => {
    try {
      child.kill(s);
    } catch {
      /* gone already */
    }
  };
  if (process.platform !== 'win32') for (const s of signals) process.on(s, relay(s));
  child.on('error', (e) => {
    process.stderr.write(`ffu-test-runner: could not start ${exe}: ${e.message}\n`);
    process.exit(101);
  });
  child.on('close', (code, signal) => {
    if (rec) {
      const exit = signal ? `signal ${signal}` : code ? `exit ${code}` : undefined;
      writeRecord(process.env.FF_TEST_HISTORY_DIR!, binaryTests(rec.pkg, rec.target, exit, Buffer.concat(chunks).toString('utf8')), started, Date.now(), 'cargo test', process.env.CARGO_MANIFEST_DIR ?? process.cwd(), process.env,
        // a cargo run that already ended (killed before its binary) has a record the daemon may be sending: this one stands alone
        owner > 1 && pidAlive(owner) ? owner : undefined);
    }
    // Leave once stdout has taken everything (a pipe to a slow reader is still being written: process.exit would cut it).
    process.stdout.write('', () => {
      if (signal) {
        for (const s of signals) process.removeAllListeners(s);
        process.kill(process.pid, signal);
        return;
      }
      process.exitCode = code ?? 101;
    });
  });
}

// import.meta.main is node 24.2+ (and 22.18+); the argv check covers the nodes before it, as scripts/prepush.ts does.
if (import.meta.main ?? process.argv[1] === import.meta.filename) main(process.argv.slice(2));
