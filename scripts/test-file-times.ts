/**
 * w5619: each test file's time, and how long its process lived past its own tests. A `node --test` reporter writes them
 * to the file named by $FF_TEST_FILE_TIMES (JSON); the check reads that file, prints the slowest files and fails on a file
 * whose process outlived its tests by more than `--max-linger` seconds: an open handle (a timer, a socket, a child
 * process, a download's retries) that the test left behind.
 *
 * On 2026-11-25 two such files took CI's Linux unit run past its 10-minute watchdog: server/attachmentFlow.test.ts lived
 * 282 s past its 3 s of tests (a worker's download still retrying when the test machine stopped), and
 * server/procsBroker.test.ts 61 s (stopTree's 60 s SIGKILL timer).
 *
 *   node --test ... --test-reporter=./scripts/test-file-times.ts --test-reporter-destination=stdout <files>
 *   node scripts/test-file-times.ts --check <file-times.json> [--max-linger 45] [--max-wall <s>] [--top 15]
 *
 * w7031: `--max-wall` also fails on a file that takes longer than that in all. A file runs its tests one after another, and
 * node sorts the files by path before it shards and runs them, so one long file late in that order sets its shard's time:
 * server/supervisorWin.test.ts grew to 244 s in a day, started about 400 s into Linux shard 1, and the shard outran the
 * watchdog's 10 min (run 46284224327). Split such a file so its parts run beside each other.
 *
 * w11306: a file past two thirds of `--max-wall` is named in a warning, and fails nothing. A file's time on a GitHub
 * Windows runner swings by half or more from run to run (server/w11008RareClones.test.ts: 99-182 s over 14 runs on
 * 2026-12-24), so one that grew near the limit turned red on pull requests that had not touched it.
 *
 * w10337: how long a process lived past its tests is counted from its last top-level test's end, as its event reached the
 * reporter. It was the file's time less its tests' time, which counts the start (node, the imports, a wait for a CPU) too:
 * machine/w8946ChildIsolation.test.ts, 0.04 s of tests that leave nothing open, failed so at 58 s in a shard whose other
 * files stalled for 38-44 s beside it (run 51781484293, 2026-12-25). The report's last column still shows that whole time.
 */
import fs from 'node:fs';
import path from 'node:path';

export interface FileTime {
  file: string;
  /** The file's process, start to end. */
  wallMs: number;
  /** Its top-level tests, added up (they run one after another in a file). */
  testsMs: number;
  /** When its last top-level test's end reached the reporter. */
  lastTestAt?: number;
  /** From then to its process's end; absent for a file that completed no test. */
  lingerMs?: number;
  /** When its process's end reached the reporter, in ms since the run started. */
  endMs?: number;
}

/** What $FF_TEST_FILE_TIMES holds: each file, and when the run itself was over (its last file, then the coverage merge). */
export interface RunTimes {
  files: FileTime[];
  endMs: number;
}

interface CompleteEvent {
  name: string;
  nesting: number;
  file?: string;
  details?: { duration_ms?: number };
}

/** Fold one `test:complete` event in. A file is a test of its own here, named by its path. */
export function addEvent(files: Map<string, FileTime>, d: CompleteEvent, cwd = process.cwd(), now = performance.now()): void {
  if (d.nesting !== 0 || !d.file) return;
  const key = path.resolve(cwd, d.file);
  const row = files.get(key) ?? { file: path.relative(cwd, key).split(path.sep).join('/'), wallMs: 0, testsMs: 0 };
  files.set(key, row);
  const ms = d.details?.duration_ms ?? 0;
  if (path.resolve(cwd, d.name) === key) {
    row.wallMs = ms;
    row.endMs = now;
    if (row.lastTestAt !== undefined) row.lingerMs = now - row.lastTestAt;
  } else {
    row.testsMs += ms;
    row.lastTestAt = now;
  }
}

/** Seconds of a file's time outside its tests: its start, imports, hooks and teardown, or a handle left open. */
const besideS = (f: FileTime) => Math.max(0, f.wallMs - f.testsMs) / 1000;

/** Seconds a file's process lived past its last test: hooks and teardown, or a handle left open. */
export const lingerS = (f: FileTime) => (f.lingerMs === undefined ? besideS(f) : f.lingerMs / 1000);

const nearSays = (f: FileTime, maxWallS: number) =>
  `${(f.wallMs / 1000).toFixed(0)} s in all, near the ${maxWallS} s limit that fails the job: make it cheaper or split it before a slow runner takes it over (w11306).`;

/** The part of `--max-wall` past which a file is warned about. */
export const NEAR = 2 / 3;

/** The report, the files over a limit (`over`, `long`) and the ones near the wall limit (`near`). */
export function check(rows: FileTime[], maxLingerS: number, top: number, maxWallS = Infinity): { text: string; over: FileTime[]; long: FileTime[]; near: FileTime[] } {
  const s = (ms: number) => (ms / 1000).toFixed(1).padStart(6);
  const lines = [`Slowest test files (wall, its tests, its start and end), of ${rows.length}:`];
  for (const f of [...rows].sort((a, b) => b.wallMs - a.wallMs).slice(0, top)) {
    lines.push(`${s(f.wallMs)} s ${s(f.testsMs)} s ${besideS(f).toFixed(1).padStart(6)} s  ${f.file}`);
  }
  const over = rows.filter((f) => lingerS(f) > maxLingerS).sort((a, b) => lingerS(b) - lingerS(a));
  for (const f of over) {
    lines.push(
      `${f.file}: its process lived ${lingerS(f).toFixed(0)} s past its tests (${(f.testsMs / 1000).toFixed(1)} s of tests, ${(f.wallMs / 1000).toFixed(0)} s in all; limit ${maxLingerS} s). ` +
        'A test left a handle open (a timer, a socket, a server, a child process, a download retrying): close it in the test, or wait for what it started.',
    );
  }
  const long = rows.filter((f) => f.wallMs / 1000 > maxWallS).sort((a, b) => b.wallMs - a.wallMs);
  for (const f of long) {
    lines.push(
      `${f.file}: ${(f.wallMs / 1000).toFixed(0)} s in all (limit ${maxWallS} s). Its tests run one after another, and one long file sets its shard's time ` +
        '(node starts the files in sorted order, so a long one late in it ends last): split it into files that run beside each other (w7031).',
    );
  }
  const near = rows.filter((f) => f.wallMs / 1000 > maxWallS * NEAR && f.wallMs / 1000 <= maxWallS).sort((a, b) => b.wallMs - a.wallMs);
  for (const f of near) lines.push(`${f.file}: ${nearSays(f, maxWallS)}`);
  return { text: lines.join('\n'), over, long, near };
}

export default async function* fileTimesReporter(source: AsyncIterable<{ type: string; data?: unknown }>): AsyncGenerator<string> {
  const out = process.env.FF_TEST_FILE_TIMES;
  const files = new Map<string, FileTime>();
  for await (const e of source) if (out && e.type === 'test:complete' && e.data) addEvent(files, e.data as CompleteEvent);
  // The source ends once node has merged the coverage, which it does after the last file (w11543).
  if (out) fs.writeFileSync(out, JSON.stringify({ files: [...files.values()], endMs: performance.now() } satisfies RunTimes));
  yield '';
}

/** Where the run's time went (w11543): its files, and what node did after the last one ended (the coverage merge). */
export function runLine({ files, endMs }: RunTimes): string {
  const last = Math.max(0, ...files.map((f) => f.endMs ?? 0));
  const work = files.reduce((n, f) => n + f.wallMs, 0);
  return `The run: ${(endMs / 1000).toFixed(0)} s, its last file ended at ${(last / 1000).toFixed(0)} s, then ${((endMs - last) / 1000).toFixed(1)} s to its end (the coverage merge); ${(work / 1000).toFixed(0)} s of files.`;
}

function main(argv: string[]): number {
  const at = argv.indexOf('--check');
  if (at < 0 || !argv[at + 1]) {
    console.error('usage: node scripts/test-file-times.ts --check <file-times.json> [--max-linger 45] [--max-wall <s>] [--top 15]');
    return 2;
  }
  const opt = (name: string, d: number) => (argv.includes(name) ? Number(argv[argv.indexOf(name) + 1]) : d);
  if (!fs.existsSync(argv[at + 1])) {
    // The run was ended before its reporter wrote (the watchdog, a crash): the unit-test step already failed and says why.
    console.log(`No test file times: ${argv[at + 1]} was not written (the test run did not finish).`);
    return 0;
  }
  const run = JSON.parse(fs.readFileSync(argv[at + 1], 'utf8')) as RunTimes;
  const rows = run.files;
  const maxWall = opt('--max-wall', Infinity);
  const { text, over, long, near } = check(rows, opt('--max-linger', 45), opt('--top', 15), maxWall);
  console.log(`${runLine(run)}\n${text}`);
  for (const f of over) console.log(`::error file=${f.file}::its process lived ${lingerS(f).toFixed(0)} s past its tests: a handle left open (w5619)`);
  for (const f of long) console.log(`::error file=${f.file}::${(f.wallMs / 1000).toFixed(0)} s in all: split it, one long file sets its shard's time (w7031)`);
  for (const f of near) console.log(`::warning file=${f.file}::${nearSays(f, maxWall)}`);
  return over.length || long.length ? 1 : 0;
}

if (path.resolve(process.argv[1] ?? '') === import.meta.filename) process.exitCode = main(process.argv.slice(2));
