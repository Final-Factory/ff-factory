import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseStartTimes, startTimesQuery } from '../machine/processStart.ts';
import { run, type RunResult } from './proc.ts';

/**
 * The tracked files a build changes for its own use while it runs (w11620). The game's scripts/nightly/build_player.sh
 * writes FF_BUILD_BURST_X64_TARGETS into ProjectSettings/BurstAotSettings_StandaloneWindows.json, Unity's prepare pass
 * rewrites others, and the script puts them back when it ends. A build killed outright never gets there, and the save of
 * lothdesktop/slot2 (f9a559e157, 2026-12-25) committed the Burst setting to PR #4940's branch.
 *
 * So the build declares them in BUILD_TEMP_FILE in the worktree's own git dir, and removes that file once they are back:
 *
 *     v1
 *     pid 4242                        its process, as the operating system numbers it
 *     started 1766702831              unix seconds
 *     scope ProjectSettings/          the tree was clean when it started: a change below here is likely its own
 *     file <before> <after> <path>    git blob ids: what the file held, and what the build made of it
 *
 * A save takes the build's change out and keeps everything else. A file that holds just what the build wrote is left out.
 * One a worker edited too is saved with only the build's change taken out (a three-way merge); where the two cannot be
 * told apart, the file as it is goes to a side branch on origin. Once the build's process is gone the files are put back
 * too; while it runs they are not touched, since it still reads them.
 */
export const BUILD_TEMP_FILE = 'ff-build-temp';

/** A build past this age counts as gone though its pid answers: the number was given to another process. */
export const BUILD_MAX_MS = 6 * 60 * 60_000;

export interface BuildTemp {
  pid: number;
  startedMs: number;
  scopes: string[];
  files: { path: string; before: string; after: string }[];
}

/** The declaration in `text`, or undefined when it is not one (cut short, or a later version's). */
export function parseBuildTemp(text: string): BuildTemp | undefined {
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  if (lines[0] !== 'v1') return undefined;
  const out: BuildTemp = { pid: 0, startedMs: 0, scopes: [], files: [] };
  for (const l of lines.slice(1)) {
    const file = /^file ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (.+)$/.exec(l);
    if (file) out.files.push({ before: file[1], after: file[2], path: file[3] });
    else if (/^pid \d+$/.test(l)) out.pid = Number(l.slice(4));
    else if (/^started \d+$/.test(l)) out.startedMs = Number(l.slice(8)) * 1000;
    else if (/^scope .+\/$/.test(l)) out.scopes.push(l.slice(6));
  }
  return out.pid > 0 && out.startedMs > 0 ? out : undefined;
}

/**
 * The build's own shell writes `started` (`date +%s`, build_temp.sh), so its process is always the older of the two; but
 * `started` is cut to the whole second, so that process can seem up to a second younger. Past that it is another one: on
 * a GitHub runner a killed build's pid was a bash's 1.3 s after `started`. Within it the two cannot be told apart, and
 * the files are left alone until the next save.
 */
const START_ROUNDING_MS = 1_000;

function pidAnswers(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function startOf(pid: number): Promise<number | undefined> {
  const q = startTimesQuery([pid]);
  // The program can be refused (a sandboxed Mac's ps, EPERM): then the start is unknown, and the save goes on.
  const r = await run(q.cmd, q.args, { env: q.env, timeoutMs: 30_000 }).catch(() => undefined);
  return r && parseStartTimes(r.stdout).get(pid);
}

/**
 * Whether the build still runs. A pid that answers is not enough (w11645): Windows gives a dead process's number out
 * again within a second or two, and the save then took the killed build for a running one and left its settings in the
 * sandbox. A process that started after the build declared itself is another one. One whose start cannot be read counts
 * as the build while its pid answers: files a running build still reads must not change under it.
 */
export async function buildRuns(b: BuildTemp, now = Date.now(), startTime = startOf, answers = pidAnswers): Promise<boolean> {
  if (now - b.startedMs > BUILD_MAX_MS || !answers(b.pid)) return false;
  const born = await startTime(b.pid);
  if (born !== undefined) return born <= b.startedMs + START_ROUNDING_MS;
  return answers(b.pid);
}

type Git = (args: string[], env?: NodeJS.ProcessEnv) => Promise<RunResult>;

export interface BuildTempResult {
  /** The build still runs, so the files keep its settings. */
  running: boolean;
  /** Files whose build change the save leaves out, unstaged; when `running`, they still show as changed. */
  leftOut: string[];
  /** Files staged without the build's change, whose work tree still holds it: `git add` must not take them again. */
  staged: string[];
  /** The side branch that holds the files where the build's change and a worker's could not be told apart. */
  side?: { ref: string; files: string[] };
}

/**
 * Take a build's own changes out of what a save of `dir` is about to commit (above). `pushSide` pushes a commit to a new
 * branch on origin and throws when it cannot; nothing in the work tree has changed by then.
 */
export async function takeOutBuildTemp(o: {
  dir: string;
  gitDir: string;
  branch: string;
  git: Git;
  identity: string[];
  pushSide: (sha: string, ref: string) => Promise<void>;
}): Promise<BuildTempResult | undefined> {
  const { git } = o;
  const must = async (args: string[], what: string, env?: NodeJS.ProcessEnv) => {
    const r = await git(args, env);
    if (r.code !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim()}`);
    return r.stdout;
  };
  const marker = path.join(o.gitDir, BUILD_TEMP_FILE);
  let build: BuildTemp | undefined;
  try {
    build = parseBuildTemp(fs.readFileSync(marker, 'utf8'));
  } catch {
    return undefined;
  }
  if (!build) return undefined;
  const running = await buildRuns(build);
  const declared = new Map(build.files.map((f) => [f.path, f]));
  const changed = (await must(['diff', 'HEAD', '--name-only', '-z', '--diff-filter=M', '--no-renames'], "listing the build's changes")).split('\0').filter(Boolean);

  const pure: string[] = [];
  const merged: { path: string; mode: string; blob: string }[] = [];
  const mixed: { path: string; mode: string; blob: string }[] = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-build-temp-'));
  try {
    for (const p of changed) {
      const f = declared.get(p);
      if (!f && !build.scopes.some((s) => p.startsWith(s))) continue;
      const [mode, , head] = (await must(['ls-tree', 'HEAD', '--', `:(literal)${p}`], `reading ${p} in HEAD`)).split(/\s+/);
      if (!mode?.startsWith('100') || !fs.lstatSync(path.join(o.dir, p)).isFile()) continue;
      const now = (await must(['hash-object', '-w', '--', p], `reading ${p}`)).trim();
      if (now === head) continue;
      if (f && now === f.after) {
        pure.push(p);
        continue;
      }
      const blob = f && (await withoutBuildChange(git, tmp, now, f));
      if (!blob) mixed.push({ path: p, mode, blob: now });
      else if (blob === head) pure.push(p);
      else merged.push({ path: p, mode, blob });
    }

    let side: BuildTempResult['side'];
    if (mixed.length) {
      // Named by what it holds, so the saves of a long build push the same edit once.
      const id = crypto.createHash('sha1').update(mixed.map((m) => `${m.blob} ${m.path}`).join('\n')).digest('hex').slice(0, 10);
      side = { ref: `ff-saved/${o.branch}-build-${id}`, files: mixed.map((m) => m.path) };
      if ((await git(['rev-parse', '-q', '--verify', `refs/remotes/origin/${side.ref}`])).code !== 0) {
        const env = { GIT_INDEX_FILE: path.join(tmp, 'index') };
        await must(['read-tree', 'HEAD'], 'preparing the side branch', env);
        for (const m of mixed) await must(['update-index', '--cacheinfo', `${m.mode},${m.blob},${m.path}`], `adding ${m.path} to the side branch`, env);
        const tree = (await must(['write-tree'], 'writing the side branch', env)).trim();
        const message = `FF Factory: files a build and a worker may both have changed on ${o.branch} (w11620)\n\nThe build's temporary settings and any edit of the worker's could not be told apart, so they are kept here and not on ${o.branch}.`;
        const sha = (await must([...o.identity, 'commit-tree', tree, '-p', 'HEAD', '-m', message], 'committing the side branch')).trim();
        await o.pushSide(sha, side.ref);
      }
    }

    const leftOut = [...pure, ...mixed.map((m) => m.path)];
    if (leftOut.length) await must([...(running ? ['reset', '-q', 'HEAD'] : ['checkout', 'HEAD']), '--', ...leftOut.map((p) => `:(literal)${p}`)], "leaving out the build's changes");
    for (const m of merged) {
      await must(['update-index', '--cacheinfo', `${m.mode},${m.blob},${m.path}`], `staging ${m.path}`);
      if (!running) await must(['checkout-index', '-f', '--', m.path], `taking the build's change out of ${m.path}`);
    }
    if (!running) fs.rmSync(marker, { force: true });
    return { running, leftOut, staged: merged.map((m) => m.path), ...(side ? { side } : {}) };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/** The blob of `now` with the change from `before` to `after` taken out, or undefined when a worker's edit overlaps it. */
async function withoutBuildChange(git: Git, tmp: string, now: string, f: { before: string; after: string }): Promise<string | undefined> {
  const names: string[] = [];
  for (const [name, blob] of [['now', now], ['after', f.after], ['before', f.before]]) {
    const r = await git(['cat-file', 'blob', blob]);
    // A file that is not text does not come through as it was.
    if (r.code !== 0 || /[\0\uFFFD]/.test(r.stdout)) return undefined;
    const at = path.join(tmp, name);
    fs.writeFileSync(at, r.stdout);
    names.push(at);
  }
  if ((await git(['merge-file', '-q', ...names])).code !== 0) return undefined;
  const w = await git(['hash-object', '-w', '--no-filters', '--', names[0]]);
  return w.code === 0 ? w.stdout.trim() : undefined;
}
