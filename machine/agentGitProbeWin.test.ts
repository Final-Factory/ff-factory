/**
 * w11612, on Windows: what a Low worker can put in place of `cmd` and `bin` in the agents' Git (`<root>\tools\git`, theirs to
 * write), and the level a program there then starts at when a Medium daemon runs it. The daemon runs none agentGitProblem
 * (server/agentGit.ts) finds fault with. childFenceWin.test.ts runs this file under a daemon's token, with FF_W11612_FAT naming a
 * folder on a FAT volume (its files have no label), or '' where it could make none.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { agentGitDir, agentGitProblem, agentGitStamp, gitBashPath, gitExePath } from '../server/agentGit.ts';
import { lowStart } from '../server/lowStart.ts';
import { lowRunner } from '../server/lowRunTest.ts';
import { tmpDir } from '../server/testTmp.ts';

const FAT = process.env.FF_W11612_FAT;
const skip = FAT === undefined && 'childFenceWin.test.ts runs it, as a daemon';
const SYS = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const WHOAMI = path.join(SYS, 'whoami.exe');
const LEVELS: Record<string, string> = { '4096': 'low', '8192': 'medium', '8448': 'medium plus', '12288': 'high' };

const icacls = (...args: string[]) => execFileSync(path.join(SYS, 'icacls.exe'), args, { encoding: 'utf8', windowsHide: true });
const sha = (p: string) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
/** The level a program that prints its token's groups (whoami.exe) starts at from this process, or through the Low node `node`. */
const levelOf = (exe: string, node?: string): string => {
  const [cmd, ...args] = node ? lowStart(node, [exe, '/groups']) : [exe, '/groups'];
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  const n = /S-1-16-(\d+)/.exec(r.stdout ?? '')?.[1];
  return n ? (LEVELS[n] ?? n) : `did not start (${r.error?.message ?? `exit ${r.status}: ${r.stderr}`})`;
};

/** A scratch root whose agents' Git is Low, stamped, and whose git.exe and bash.exe say the level they run at. */
function rig(t: TestContext) {
  const dir = fs.realpathSync.native(tmpDir('w11612-', t));
  const root = path.join(dir, 'ffw');
  const git = agentGitDir(root);
  for (const exe of [gitExePath(git), gitBashPath(git)]) {
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.copyFileSync(WHOAMI, exe);
  }
  icacls(git, '/setintegritylevel', '(OI)(CI)low', '/T');
  fs.writeFileSync(agentGitStamp(root), JSON.stringify({ version: '1', git: sha(gitExePath(git)), bash: sha(gitBashPath(git)) }));
  /** A folder with its own git.exe and bash.exe; `level` is the files', the folder itself is Low when `low`. */
  const decoy = (name: string, low: boolean, level?: 'medium') => {
    const at = path.join(dir, name);
    fs.mkdirSync(at);
    if (low) icacls(at, '/setintegritylevel', '(OI)(CI)low');
    for (const n of ['git.exe', 'bash.exe']) {
      fs.copyFileSync(WHOAMI, path.join(at, n));
      if (level) icacls(path.join(at, n), '/setintegritylevel', level);
    }
    return at;
  };
  const run = lowRunner(path.join(dir, 'low'));
  const low = (line: string) => {
    const r = run(line);
    assert.equal(r.launch, undefined, r.out);
    return r;
  };
  return { git, decoy, low };
}

const measured = (t: TestContext, what: string) => t.diagnostic(`MEASURED ${what}`);

/** The Low worker puts a junction to `target` where `cmd` and `bin` were; the levels git.exe and bash.exe then start at. */
function swapped(t: TestContext, r: ReturnType<typeof rig>, what: string, target: string): { made: boolean; level?: string } {
  const out = ['cmd', 'bin'].map((n) => {
    const at = path.join(r.git, n);
    return r.low(`move "${at}" "${at}.old" && mklink /J "${at}" "${target}"`);
  });
  const made = out.every((o) => o.status === 0);
  const levels = made ? [gitExePath(r.git), gitBashPath(r.git)].map((exe) => levelOf(exe)) : [];
  measured(t, `${what}: ${made ? `junction made; git.exe and bash.exe start at ${levels.join(', ')}; ${agentGitProblem(r.git)}` : `junction refused (${out.map((o) => o.out.trim().split(/\r?\n/).at(-1)).join('; ')})`}`);
  return { made, level: levels[0] };
}

test("the agents' Git as installed runs at Low, and has no problem", { skip }, (t) => {
  const r = rig(t);
  assert.equal(levelOf(WHOAMI), 'medium', 'this process is not the daemon it stands in for');
  assert.equal(levelOf(gitExePath(r.git)), 'low');
  assert.equal(levelOf(gitBashPath(r.git)), 'low');
  assert.equal(agentGitProblem(r.git), undefined);
});

test('a Low worker cannot lead cmd and bin to a Medium folder', { skip }, (t) => {
  const r = rig(t);
  const { made } = swapped(t, r, 'a Medium folder', r.decoy('medium', false));
  assert.equal(made, false);
  assert.ok(agentGitProblem(r.git), 'cmd is gone');
});

test('a junction to a Low folder that holds a Medium program is refused', { skip }, (t) => {
  const r = rig(t);
  const { made, level } = swapped(t, r, 'a Low folder with a Medium program', r.decoy('mixed', true, 'medium'));
  assert.equal(made, true);
  assert.equal(level, 'medium', 'what the check is for');
  assert.match(agentGitProblem(r.git) ?? '', /through a link/);
});

test('swapped after the look, a Medium program still starts at Low through the Low node (w11616)', { skip }, (t) => {
  const r = rig(t);
  const node = path.join(path.dirname(path.dirname(path.dirname(r.git))), 'low-node.exe');
  fs.copyFileSync(process.execPath, node);
  icacls(node, '/setintegritylevel', 'low');
  assert.equal(levelOf(WHOAMI, node), 'low');
  assert.equal(agentGitProblem(r.git), undefined, 'the look finds nothing');
  const { made, level } = swapped(t, r, 'a swap between the look and the start', r.decoy('mixed', true, 'medium'));
  assert.equal(made, true);
  assert.equal(level, 'medium', 'started as it is');
  const through = [gitExePath(r.git), gitBashPath(r.git)].map((exe) => levelOf(exe, node));
  measured(t, `the same two programs through the Low node start at ${through.join(', ')}`);
  assert.deepEqual(through, ['low', 'low']);
});

test('a Medium program renamed into place is refused by its stamp', { skip }, (t) => {
  const r = rig(t);
  const from = r.decoy('mixed', true);
  fs.copyFileSync(path.join(SYS, 'hostname.exe'), path.join(from, 'git.exe'));
  icacls(path.join(from, 'git.exe'), '/setintegritylevel', 'medium');
  const at = gitExePath(r.git);
  const m = r.low(`move "${at}" "${at}.old" && move "${path.join(from, 'git.exe')}" "${at}"`);
  measured(t, `a Medium program renamed into cmd: ${m.status === 0 ? `done; its label: ${icacls(at).match(/Mandatory Label\\\S+ Mandatory Level/)?.[0] ?? 'none'}` : `refused (${m.out.trim()})`}; ${agentGitProblem(r.git)}`);
  assert.ok(agentGitProblem(r.git));
});

test('a junction to a FAT volume, whose files have no label, is refused', { skip: skip || (!FAT && 'no FAT volume could be made here') }, (t) => {
  const r = rig(t);
  const at = path.join(FAT!, `w11612-${process.pid}`);
  const wrote = r.low(`mkdir "${at}" && copy "${gitExePath(r.git)}" "${at}\\git.exe" && copy "${gitExePath(r.git)}" "${at}\\bash.exe"`);
  measured(t, `a Low worker's own copy onto the FAT volume: ${wrote.status === 0 ? 'written' : wrote.out.trim()}`);
  if (wrote.status !== 0) {
    fs.mkdirSync(at, { recursive: true });
    for (const n of ['git.exe', 'bash.exe']) fs.copyFileSync(WHOAMI, path.join(at, n));
  }
  swapped(t, r, 'a FAT volume', at);
  assert.ok(agentGitProblem(r.git));
});
