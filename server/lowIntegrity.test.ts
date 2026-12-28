import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NO_READ_UP, READ_BACK, currentAccount, ghConfigDirFor, hasAccountDirFull, hasLabel, isExplicitLow, isLabelledLow, isLabelledBelowMedium, isLabelledMedium, keepRunnerMedium, runnerStageCheck, labelLow, ownerGameDataLock, lowDiskImageWarning, lowDiskImages, toolsDiskPlan, labelNoReadUp, LowCopies, LOW_COPY_NAME, lowUnityJunctions, MEDIUM_TOOLS, pickEnv, PROBE_ENV_KEYS, isReadOnlyCopy, junctionLeadsTo, lockCopyScript, deleteFilesScript, deleteBatches, readOnlyGrants, type ExecSync, lowEnv, lowRunners, lowTargets, openKeptTools, lowUnityDir, NOT_MADE_CHILDREN, WORKER_CHILDREN, noReadUpTargets, onSystemDrive, openNoReadUp, strayLowServers, unlabelNoReadUp, credDeleteScript, deleteGenericCreds, NO_LABEL, type Exec } from '../machine/lowIntegrity.ts';
import { FENCE_READ_ALLOW } from './daemonReads.ts';
import { ensureDaemonOnlyDirs } from '../machine/readFence.ts';
import { probeFence, probeFenceAsync } from '../machine/fenceProbe.ts';
import { probeTranscriptLock, probeTranscriptLockAsync } from './transcriptLabels.ts';

/**
 * w5377: the Windows worker fence. What gets the Low label (and what must stay Medium: daemon, secrets, the daemon's
 * folder, the person's working files in repo), the environment a Low agent gets, and the w5347 compiler-server guard.
 */

/**
 * w6085 (item 4 of the w5838 reviews): every temp folder a test here makes is removed when the file's tests end, whether
 * the test passed or not; a test that removes its own first changes nothing.
 */
const made: string[] = [];
const tmpDir = (prefix: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const R = path.resolve('/ffw');
const kids = (...n: string[]) => n.map((name) => ({ name, dir: true }));
/** w6947: lowTargets' dirs less the worker children it makes because they are missing (and anything under one). */
const notMade = (dirs: string[], ...have: string[]) => {
  const fresh = WORKER_CHILDREN.filter((c) => !have.some((h) => h.toLowerCase() === c) && !NOT_MADE_CHILDREN.includes(c)).map((c) => path.join(R, c));
  return dirs.filter((d) => !fresh.some((f) => d === f || d.startsWith(f + path.sep)));
};

test('labels the root children except daemon, secrets and the daemon folder; of repo only .git', () => {
  const t = lowTargets({
    root: R,
    appDir: path.join(R, 'app', 'current'),
    children: [...kids('daemon', 'secrets', 'claude-medium', 'cache-medium', 'Sandboxes', 'repo', 'tmp', 'app', 'home'), { name: 'root.json', dir: false }],
    exists: () => true,
  });
  assert.deepEqual(notMade(t.dirs, 'Sandboxes', 'repo', 'tmp', 'home'), [path.join(R, 'Sandboxes'), path.join(R, 'repo', '.git'), path.join(R, 'tmp'), path.join(R, 'home')]);
  assert.deepEqual(t.files, []);
});

test('a bare repo, the store every sandbox is a worktree of, is labelled whole; an empty repo folder is not', () => {
  const head = path.join(R, 'repo', 'HEAD');
  const t = lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('repo', 'home'), exists: (p) => p === head });
  assert.deepEqual(notMade(t.dirs, 'repo', 'home'), [path.join(R, 'repo'), path.join(R, 'home')]);
  const none = lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('repo', 'home'), exists: () => false });
  assert.deepEqual(notMade(none.dirs, 'repo', 'home'), [path.join(R, 'home')]);
});

test('adds home when missing, extras outside the root, and files not already under a Low folder', () => {
  const app = path.resolve('/daemon');
  const slots = path.join(app, 'unity-slots');
  const t = lowTargets({
    root: R,
    appDir: app,
    children: kids('sandboxes'),
    extra: [path.join(R, 'sandboxes'), path.resolve('/other'), path.join(app, 'logs'), slots, undefined],
    files: [path.join(app, 'max-events.jsonl'), path.join(R, 'sandboxes', 'x.txt'), undefined],
    allowInAppDir: [slots],
    exists: () => false,
  });
  assert.deepEqual(notMade(t.dirs, 'sandboxes'), [path.join(R, 'sandboxes'), path.resolve('/other'), slots]);
  assert.ok(t.dirs.includes(path.join(R, 'home')), 'home is made');
  assert.deepEqual(t.files, [path.join(app, 'max-events.jsonl')]);
});

test("w6947: a root that started fenced gets every missing worker folder made and labelled Low (LothLaptop's V:\\ffw)", async () => {
  // LothLaptop, 2026-11-29: these were missing, and V:\ffw itself is Medium, so a Low worker could make none of them
  // (player_cache.py: WinError 5 on V:\ffw\player-cache; a slot player's every data write refused under gamedata).
  const lacking = ['agents', 'ffu-sandboxes', 'gamedata', 'gamedata-home', 'logs', 'player-cache', 'release-records'];
  const have = WORKER_CHILDREN.filter((c) => !lacking.includes(c) && !NOT_MADE_CHILDREN.includes(c));
  const t = lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('daemon', 'secrets', ...have), exists: () => false });
  for (const c of lacking) assert.ok(t.dirs.includes(path.join(R, c)), `${c} is made and labelled Low`);
  for (const c of WORKER_CHILDREN.filter((w) => !NOT_MADE_CHILDREN.includes(w))) assert.ok(t.dirs.includes(path.join(R, c)), `${c} is labelled Low`);
  // Never made: repo (the bare store), tools (the daemon's layout), sandboxes (its absence is a missing drive), the closed
  // folders, the daemon's folder in the root, and a root child an extra names (a sandboxes folder elsewhere in the root).
  const bare = lowTargets({ root: R, appDir: path.join(R, 'app'), children: [{ name: 'repo', dir: false }], extra: [path.join(R, 'sb')], exists: () => false });
  for (const c of [...NOT_MADE_CHILDREN, 'daemon', 'secrets', 'app', 'sb']) assert.ok(!bare.dirs.some((d) => d.toLowerCase() === path.join(R, c).toLowerCase()), `${c} is not made`);
  assert.deepEqual(NOT_MADE_CHILDREN, ['repo', 'sandboxes', 'tools']);
  assert.ok(bare.dirs.includes(path.join(R, 'player-cache')) && bare.dirs.includes(path.join(R, 'gamedata')));
  // labelLow makes each one on disk before it labels it.
  const dir = tmpDir('low-made-');
  const t2 = lowTargets({ root: dir, appDir: path.join(dir, 'daemon'), children: kids('home'), exists: (p) => fs.existsSync(p) });
  const label = new Map<string, string>();
  const exec: Exec = async (_c, args) => {
    if (args.length === 1) return { code: 0, stdout: `${args[0]} ${label.get(args[0]) ?? ''}`, stderr: '' };
    label.set(args[0], 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)');
    return { code: 0, stdout: '', stderr: '' };
  };
  assert.equal(await labelLow({ dirs: t2.dirs, files: [] }, exec, () => {}), true);
  for (const c of lacking) {
    assert.ok(fs.statSync(path.join(dir, c)).isDirectory(), `${c} exists`);
    assert.match(label.get(path.join(dir, c)) ?? '', /Low/, `${c} labelled Low`);
  }
  for (const c of NOT_MADE_CHILDREN) assert.ok(!fs.existsSync(path.join(dir, c)), `${c} not made`);
});

test("the agents' node stays Medium inside a Low tools folder, and only then (w5377)", () => {
  const t = lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('tools', 'tmp'), exists: () => true });
  assert.ok(t.dirs.includes(path.join(R, 'tools')));
  assert.deepEqual(t.medium, [path.join(R, 'tools', 'node')]);
  assert.deepEqual(lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('tmp'), exists: () => true }).medium, []);
});

test('w5717: given its children, tools turns Medium, each child folder but node is labelled Low on its own, and node keeps its path', () => {
  const tools = path.join(R, 'tools');
  const toolsChildren = [...kids('cargo', 'git', 'node', 'NODE-old', 'low', 'unity-low', 'uv', 'gh', 'agy', 'shellcheck', 'gitleaks', 'python', 'rust', 'final-factory-agents'), { name: 'git.json', dir: false }, { name: 'agy.json', dir: false }, { name: 'shellcheck.json', dir: false }, { name: 'gitleaks.json', dir: false }, { name: 'uv.json', dir: false }, { name: 'gh.json', dir: false }, { name: 'python.json', dir: false }, { name: 'rust.json', dir: false }];
  const t = lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('tools', 'tmp'), toolsChildren, exists: () => true });
  assert.ok(!t.dirs.includes(tools), 'tools is not labelled Low');
  for (const c of ['cargo', 'git', 'NODE-old', 'final-factory-agents']) assert.ok(t.dirs.includes(path.join(tools, c)), `${c} is labelled Low`);
  assert.ok(!t.dirs.includes(path.join(tools, 'node')) && !t.files.includes(path.join(tools, 'git.json')), 'node and the stamp are not');
  // w5838: the folders of programs the daemon runs (the Low copies, the Unity junctions, the shims) stay Medium too.
  // w7004 step 3a: so are the placed uv and gh (server/agentUvGh.ts), which Low agents run and no Low worker may write; their stamps stay Medium files.
  // w8273: and the placed agy (w8014 left it out, so every update replaced a copy the fence had labelled Low).
  // w8987: and the placed shellcheck and gitleaks, which joined the lists with their install.
  for (const c of ['low', 'unity-low', 'uv', 'gh', 'agy', 'shellcheck', 'gitleaks', 'python', 'rust']) assert.ok(!t.dirs.includes(path.join(tools, c)), `${c} is not labelled Low`);
  for (const f of ['uv.json', 'gh.json', 'agy.json', 'shellcheck.json', 'gitleaks.json', 'python.json', 'rust.json']) assert.ok(!t.files.includes(path.join(tools, f)), `${f} is not labelled Low`);
  // A walk during a placement leaves uv's and gh's stages and put-aside copies to inherit Medium; look-alikes are labelled Low.
  const passing = ['uv-0.13.10.part-1764000000000', 'uv-0.13.10.part', 'gh.old-1764000000000', 'gh-2.106.0.part-5', 'python-3.13.17.part-1764000000000', 'python.old-1764000000000', 'rust-1.94.0.part-1764000000000', 'rust.old-1764000000000', 'sccache-0.20.1.part-1764000000000', 'sccache.old-1764000000000', 'agy-1.5.23.part-1796407742544', 'agy.old-1796407742544', 'shellcheck-0.11.0.part-1796407742544', 'shellcheck.old-1796407742544', 'gitleaks-8.30.1.part-1796407742544', 'gitleaks.old-1796407742544'];
  const alike = ['uvx-0.13.10.part-1', 'ghost.old-1', 'agyx.old-1', 'shellcheckx.old-1', 'gitleaks2.old-1', 'uv.old-abc', 'git-2.56.1.part', 'pythonw.old-1', 'rustc.old-1', 'sccachex.old-1'];
  const w = lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('tools'), toolsChildren: kids(...passing, ...alike), exists: () => true });
  for (const c of passing) assert.ok(!w.dirs.includes(path.join(tools, c)) && !w.medium.includes(path.join(tools, c)), `${c} is left to inherit Medium`);
  for (const c of alike) assert.ok(w.dirs.includes(path.join(tools, c)), `${c} is labelled Low`);
  assert.deepEqual(t.medium, [tools, ...MEDIUM_TOOLS.map((c) => path.join(tools, c))]);
  assert.deepEqual(MEDIUM_TOOLS, ['node', 'low', 'unity-low', 'uv', 'gh', 'python', 'rust', 'sccache-0.20.1', 'agy', 'shellcheck', 'gitleaks', 'git-session'], 'w6101: shims left MEDIUM_TOOLS; the old folder is kept Medium only while it is there; w7004: the placed uv and gh joined it, and step 6 the agents\' python; w7864: the sccache Medium runners run; w8273: the placed agy; w8987: the placed shellcheck and gitleaks; w8269: the session Gits (server/sessionGit.ts)');
  // Without the list (a daemon from before w5717 never passes one): the old layout.
  const old = lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('tools'), exists: () => true });
  assert.ok(old.dirs.includes(tools));
  assert.deepEqual(old.medium, [path.join(tools, 'node')]);
  // No tools folder: nothing about it.
  assert.deepEqual(lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('tmp'), toolsChildren: kids('cargo'), exists: () => true }).medium, []);
});

test('w5717: the Mac and Linux fences are unchanged: tools stays one open child, and neither agent tool exists there', async () => {
  const { openChildren } = await import('../machine/lowIntegrity.ts');
  const { agentNodePathDir } = await import('./agentNode.ts');
  const { agentGitPathDir } = await import('./agentGit.ts');
  assert.ok(openChildren('/w').includes('tools'));
  for (const plat of ['darwin', 'linux'] as const) {
    assert.equal(agentNodePathDir('/w', plat, () => true), undefined, plat);
    assert.equal(agentGitPathDir('/w', plat, () => true), undefined, plat);
  }
});

test('w5717: labelLow gives a child of a Medium folder its own Low label, raises the folder after, and reads the child again', async () => {
  const dir = tmpDir('low-');
  const tools = path.join(dir, 'tools');
  const cargo = path.join(tools, 'cargo');
  const git = path.join(tools, 'git');
  const node = path.join(tools, 'node');
  for (const d of [cargo, git, node]) fs.mkdirSync(d, { recursive: true });
  // The old layout: tools Low on its own, cargo inheriting it, git already Low on its own, node Medium on its own.
  const label = new Map<string, string>([
    [tools, 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)'],
    [cargo, 'Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)'],
    [git, 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)'],
    [node, 'Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)'],
  ]);
  const calls: string[][] = [];
  const exec: Exec = async (_c, args) => {
    calls.push(args);
    if (args.length === 1) return { code: 0, stdout: `${args[0]} ${label.get(args[0]) ?? ''}`, stderr: '' };
    label.set(args[0], args[2].endsWith('low') ? 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)' : 'Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)');
    return { code: 0, stdout: '', stderr: '' };
  };
  const said: string[] = [];
  assert.equal(await labelLow({ dirs: [cargo, git], files: [], medium: [tools, node] }, exec, (l) => void said.push(l)), true);
  const sets = calls.filter((c) => c.length > 1).map((c) => `${path.basename(c[0])} ${c[2]}`);
  assert.deepEqual(sets, ['cargo (OI)(CI)low', 'tools (OI)(CI)medium'], 'cargo first, then tools; git and node untouched');
  assert.ok(calls.filter((c) => c.length === 1 && c[0] === cargo).length >= 2, 'cargo read again after tools rose');
  // A child that cannot be labelled holds its parent Low, so workers keep writing it.
  const stuck = new Map(label);
  stuck.set(tools, 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)');
  stuck.set(cargo, 'Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)');
  const bad: Exec = async (_c, args) => {
    if (args.length === 1) return { code: 0, stdout: `${args[0]} ${stuck.get(args[0]) ?? ''}`, stderr: '' };
    if (args[0] === cargo) return { code: 1, stdout: '', stderr: 'The media is write protected.' };
    stuck.set(args[0], 'set');
    return { code: 0, stdout: '', stderr: '' };
  };
  const said2: string[] = [];
  assert.equal(await labelLow({ dirs: [cargo], files: [], medium: [tools, node] }, bad, (l) => void said2.push(l)), false);
  assert.match(stuck.get(tools)!, /Low/, 'tools left Low');
  assert.ok(said2.some((l) => l.includes(`left ${tools} Low`)), said2.join('\n'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w5717: isExplicitLow tells a Low label of its own from an inherited one', () => {
  assert.ok(isExplicitLow('V:\\ffw\\tools\\cargo Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)'));
  assert.ok(!isExplicitLow('V:\\ffw\\tools\\cargo Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)'));
  assert.ok(!isExplicitLow('V:\\ffw\\tools Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)'));
});

test('CI runner folders are never labelled Low and are kept Medium where an earlier rollout labelled them (w5440)', () => {
  const t = lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('ffu-runners', 'tmp'), exists: () => true });
  assert.ok(!t.dirs.some((d) => d.toLowerCase().includes('ffu-runners')));
  assert.deepEqual(t.medium, [path.join(R, 'ffu-runners')]);
  const both = lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('tools', 'FFU-Runners'), exists: () => true });
  assert.deepEqual(both.medium, [path.join(R, 'tools', 'node'), path.join(R, 'FFU-Runners')]);
});

test("only the folders workers write are labelled Low; BEAST's instances, demos, portals and any new folder stay Medium (w5539)", () => {
  // BEAST's root on 2026-11-24 (ls F:\ffw), the folders the w5451 audit found labelled Low.
  const beast = kids('archives', 'ben-factory', 'cache', 'claude', 'daemon', 'demos', 'ffu-runners', 'ffu-sandboxes', 'gamedata', 'home', 'instances',
    'lens-factory', 'logs', 'max', 'migration', 'nightly-history', 'nightly', 'player-cache', 'players', 'release-records', 'repo', 'sandboxes',
    'scratch-slot3', 'scratch', 'secrets', 'seed', 'steam-lobby-gate', 'steam', 'test-history', 'tmp', 'tools', 'unity-slots', 'voice', 'some-new-portal');
  const t = lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: beast, exists: (p) => p === path.join(R, 'repo', 'HEAD') });
  // max: the old worker-writable Max events folder, unused since w5552 (the events file is the daemon's).
  const fenced = ['archives', 'ben-factory', 'demos', 'ffu-runners', 'instances', 'lens-factory', 'max', 'migration', 'scratch-slot3', 'some-new-portal',
    // steamcmd's folder and cached login are the daemon's alone (w5551).
    'steam',
    // The retired Steam lobby gate's folder (w11798): an existing one is kept Medium.
    'steam-lobby-gate'];
  for (const n of fenced) {
    assert.ok(!t.dirs.includes(path.join(R, n)), `${n} is not labelled Low`);
    assert.ok(t.medium.includes(path.join(R, n)), `${n} is kept Medium`);
  }
  for (const n of ['daemon', 'secrets']) assert.ok(!t.dirs.includes(path.join(R, n)) && !t.medium.includes(path.join(R, n)), `${n} is left alone`);
  for (const n of ['sandboxes', 'tmp', 'tools', 'claude', 'home', 'cache', 'players', 'nightly', 'logs', 'unity-slots', 'repo']) assert.ok(t.dirs.includes(path.join(R, n)), `${n} is labelled Low`);
  // A temp or sandboxes folder the config puts in another root child makes that child a worker one.
  const moved = lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: kids('sb', 'instances'), extra: [path.join(R, 'sb', 'sandboxes')], exists: () => true });
  assert.ok(moved.dirs.includes(path.join(R, 'sb')));
  assert.deepEqual(moved.medium, [path.join(R, 'instances')]);
});

test("lowRunners names each runner whose Runner.Worker.exe is labelled Low (BEAST's ffu runners, w5440)", async () => {
  const worker = (r: string) => path.join(R, 'ffu-runners', r, 'bin', 'Runner.Worker.exe');
  const exec: Exec = async (_c, args) => ({
    code: 0,
    stdout: args[0] === worker('ffu-beast-4') ? `${args[0]} Mandatory Label\\Low Mandatory Level:(I)(NW)` : `${args[0]} BUILTIN\\Users:(RX)`,
    stderr: '',
  });
  const list = (d: string) => (d === path.join(R, 'ffu-runners') ? ['cargo', 'ffu-beast-3', 'ffu-beast-4'] : []);
  const exists = (p: string) => p === worker('ffu-beast-3') || p === worker('ffu-beast-4');
  assert.deepEqual(await lowRunners(R, exec, { list, exists }), [worker('ffu-beast-4')]);
});

test('openKeptTools names what Low workers could still change of tools: Low, unread, or a link (w11555)', async () => {
  const root = tmpDir('w11555-tools-');
  const at = (n: string) => path.join(root, 'tools', n);
  assert.deepEqual(await openKeptTools(root, async () => ({ code: 0, stdout: '', stderr: '' })), [], 'nothing there yet');
  for (const n of ['node', 'low', 'uv', 'gh', 'git', 'git-session/old', 'git-session/new']) fs.mkdirSync(at(n), { recursive: true });
  fs.symlinkSync(at('git'), at('shims'), 'junction');
  const exec: Exec = async (_c, [p]) => ({ code: p === at('uv') ? 5 : 0, stdout: `${p} Mandatory Label\\${['low', 'git', 'git-session/old'].some((n) => p === at(n)) ? 'Low' : 'Medium'} Mandatory Level:(OI)(CI)(NW)`.replace(p === at('gh') ? /Mandatory.*Level/ : /$^/, 'Verbindliche Beschriftung\\Niedrige Verbindlichkeitsstufe'), stderr: '' });
  assert.deepEqual(await openKeptTools(root, exec), [at('low'), at('uv'), at('gh'), at('shims'), at('git-session/old')]);
});

test("keepRunnerMedium labels a moved runner folder that came in Low Medium, granting Full first when denied, and throws when it stays Low (BEAST's ffu-beast, w7229)", async () => {
  const dir = tmpDir('runner-medium-');
  fs.mkdirSync(path.join(dir, 'bin'));
  for (const e of ['Runner.Worker.exe', 'Runner.Listener.exe']) fs.writeFileSync(path.join(dir, 'bin', e), 'x');
  const world = (o: { low: boolean; deny?: boolean; sticks?: boolean }) => {
    let low = o.low;
    let denied = !!o.deny;
    const calls: string[] = [];
    const exec: Exec = async (_c, args) => {
      calls.push(args.slice(1).join(' ') || 'read');
      if (args[1] === '/grant') {
        denied = false;
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[1] === '/setintegritylevel') {
        if (denied) return { code: 5, stdout: '', stderr: `${args[0]}: Access is denied.` };
        if (!o.sticks) low = false;
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: `${args[0]} Mandatory Label\\${low ? 'Low' : 'Medium'} Mandatory Level:(I)(NW)`, stderr: '' };
    };
    return { exec, calls };
  };
  const medium = world({ low: false });
  assert.equal(await keepRunnerMedium(dir, medium.exec, 'BEAST\\rydin'), undefined);
  assert.deepEqual(medium.calls, ['read', 'read']);
  const low = world({ low: true });
  assert.match((await keepRunnerMedium(dir, low.exec, 'BEAST\\rydin'))!, /labelled .* Medium/);
  assert.deepEqual(low.calls, ['read', 'read', '/setintegritylevel (OI)(CI)medium', 'read', 'read']);
  const denied = world({ low: true, deny: true });
  assert.match((await keepRunnerMedium(dir, denied.exec, 'BEAST\\rydin'))!, /after giving BEAST\\rydin Full/);
  assert.ok(denied.calls.includes('/grant BEAST\\rydin:(OI)(CI)F'));
  await assert.rejects(keepRunnerMedium(dir, world({ low: true, sticks: true }).exec, 'BEAST\\rydin'), /still labelled Low/);
});

test('runnerStageCheck refuses a runner move staging folder a Low worker can write, or one icacls cannot read (w7229 review)', async () => {
  const say = (code: number, label: string): Exec => async (_c, args) => ({ code, stdout: `${args[0]} Mandatory Label\\${label} Mandatory Level:(OI)(CI)(NW)`, stderr: code ? 'Access is denied.' : '' });
  const plainFs = { stat: () => ({ isDirectory: () => true }), lstat: () => ({ isSymbolicLink: () => false }), realpath: (p: string) => p };
  await runnerStageCheck(path.join(R, 'tmp-daemon', 'runner-place'), say(0, 'Medium'), plainFs);
  await assert.rejects(runnerStageCheck(path.join(R, 'tmp', 'runner-place'), say(0, 'Low'), plainFs), /labelled Low/);
  await assert.rejects(runnerStageCheck(path.join(R, 'tmp-daemon', 'runner-place'), say(5, 'Medium'), plainFs), /could not read/);
});

test('runnerStageCheck walks every folder above the stage to the drive root, as keepPathEntry does (w7768 item 3)', async () => {
  const labels = new Map<string, string>([
    ['V:\\', 'Medium'],
    ['V:\\ffw', 'Medium'],
    ['V:\\ffw\\tmp-daemon', 'Medium'],
    ['V:\\ffw\\tmp-daemon\\runner-adopt-x', 'Medium'],
    ['V:\\low', 'Low'],
    ['V:\\low\\ffw', 'Medium'],
    ['V:\\low\\ffw\\tmp-daemon', 'Medium'],
    ['V:\\junction', 'Medium'],
    ['V:\\junction\\tmp-daemon', 'Medium'],
  ]);
  const asked: string[] = [];
  const exec: Exec = async (_c, args) => {
    asked.push(args[0]);
    const l = labels.get(args[0]);
    return l ? { code: 0, stdout: `${args[0]} BUILTIN\\Administrators:(F)\r\nMandatory Label\\${l} Mandatory Level:(OI)(CI)(NW)`, stderr: '' } : { code: 5, stdout: '', stderr: 'Access is denied.' };
  };
  const fsx = { stat: () => ({ isDirectory: () => true }), lstat: (p: string) => ({ isSymbolicLink: () => p === 'V:\\junction' }), realpath: (p: string) => p };
  await runnerStageCheck('V:\\ffw\\tmp-daemon\\runner-adopt-x', exec, fsx);
  assert.deepEqual(asked, ['V:\\ffw\\tmp-daemon\\runner-adopt-x', 'V:\\ffw\\tmp-daemon', 'V:\\ffw', 'V:\\']);
  // a Medium stage in a Medium folder under a Low one: the Low folder can rename the Medium one away
  await assert.rejects(runnerStageCheck('V:\\low\\ffw\\tmp-daemon', exec, fsx), /not safe from a Low worker: V:\\low is labelled Low/);
  // a junction on the way: refused, whatever its target's labels
  await assert.rejects(runnerStageCheck('V:\\junction\\tmp-daemon', exec, fsx), /V:\\junction is a link or junction/);
  // a folder above that icacls cannot read
  await assert.rejects(runnerStageCheck('V:\\unread\\tmp-daemon', exec, fsx), /icacls could not read V:\\unread\\tmp-daemon/);
  // the stage itself a link: refused (only a PATH entry may be one)
  await assert.rejects(runnerStageCheck('V:\\junction', exec, fsx), /V:\\junction is a link or junction/);
});

test('labelLow keeps a medium folder Medium only when it inherited Low, and a failure there leaves the fence on (w5377)', async () => {
  const dir = tmpDir('low-');
  const node = path.join(dir, 'node');
  const gone = path.join(dir, 'gone');
  fs.mkdirSync(node);
  const said: string[] = [];
  const { exec, calls } = icacls(new Set([node]));
  assert.equal(await labelLow({ dirs: [], files: [], medium: [node, gone] }, exec, (l) => void said.push(l)), true);
  assert.deepEqual(calls.filter((c) => c.length > 1), [[node, '/setintegritylevel', '(OI)(CI)medium']]);
  assert.ok(said.some((l) => l.includes('kept') && l.includes('Medium')));
  const already = icacls(new Set());
  await labelLow({ dirs: [], files: [], medium: [node] }, already.exec, () => {});
  assert.deepEqual(already.calls.filter((c) => c.length > 1), [], 'not Low: left alone');
  const bad = icacls(new Set([node]), node);
  assert.equal(await labelLow({ dirs: [], files: [], medium: [node] }, bad.exec, (l) => void said.push(l)), true);
  assert.ok(said.some((l) => l.includes('could not keep')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reads the Low label from icacls', () => {
  assert.ok(isLabelledLow('V:\\ffw\\tmp Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)'));
  assert.ok(!isLabelledLow('V:\\ffw\\tmp BUILTIN\\Administrators:(F)'));
});

test('review of #1850: a folder labelled Untrusted is below Medium too, and a Medium or unlabelled one is not', () => {
  assert.ok(isLabelledBelowMedium('V:\\ffw\\tmp Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)'));
  assert.ok(isLabelledBelowMedium('V:\\ffw\\tmp Mandatory Label\\Untrusted Mandatory Level:(OI)(CI)(NW)'));
  assert.ok(isLabelledBelowMedium('V:\\ffw\\tmp Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)'), 'inherited counts');
  assert.ok(!isLabelledBelowMedium('V:\\ffw\\tmp Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)'));
  assert.ok(!isLabelledBelowMedium('V:\\ffw\\tmp BUILTIN\\Administrators:(F)'));
});

const icacls = (labelled: Set<string>, fail?: string): { exec: Exec; calls: string[][] } => {
  const calls: string[][] = [];
  return {
    calls,
    exec: async (_cmd, args) => {
      calls.push(args);
      if (args.length === 1) return { code: 0, stdout: labelled.has(args[0]) ? 'Mandatory Label\\Low Mandatory Level' : '', stderr: '' };
      if (args[0] === fail) return { code: 5, stdout: '', stderr: 'Access is denied.' };
      labelled.add(args[0]);
      return { code: 0, stdout: '', stderr: '' };
    },
  };
};

test('labelLow labels only what is not Low yet, makes missing paths, and reports a failure', async () => {
  const dir = tmpDir('low-');
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  const f = path.join(dir, 'events.jsonl');
  const said: string[] = [];
  const { exec, calls } = icacls(new Set([a]));
  assert.equal(await labelLow({ dirs: [a, b], files: [f] }, exec, (l) => void said.push(l)), true);
  assert.ok(fs.existsSync(b) && fs.existsSync(f));
  assert.deepEqual(calls.filter((c) => c.length > 1), [[b, '/setintegritylevel', '(OI)(CI)low'], [f, '/setintegritylevel', 'low']]);
  const bad = icacls(new Set(), b);
  assert.equal(await labelLow({ dirs: [b], files: [] }, bad.exec, (l) => void said.push(l)), false);
  assert.ok(said.some((l) => l.includes('Access is denied')));
});

test('labelLow grants the account Full and labels again when the label is denied for want of WRITE_OWNER (BEAST, w5402)', async () => {
  const dir = tmpDir('low-');
  const a = path.join(dir, 'a');
  const f = path.join(dir, 'events.jsonl');
  const node = path.join(dir, 'node');
  fs.mkdirSync(node);
  const granted = new Set<string>();
  const calls: string[][] = [];
  const exec: Exec = async (_cmd, args) => {
    calls.push(args);
    if (args.length === 1) return { code: 0, stdout: args[0] === node ? 'Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)' : '', stderr: '' };
    if (args[1] === '/grant') {
      granted.add(args[0]);
      return { code: 0, stdout: 'processed file', stderr: '' };
    }
    return granted.has(args[0]) ? { code: 0, stdout: '', stderr: '' } : { code: 5, stdout: '', stderr: `${args[0]}: Access is denied.` };
  };
  const said: string[] = [];
  assert.equal(await labelLow({ dirs: [a], files: [f], medium: [node] }, exec, (l) => void said.push(l), 'BEAST\\rydin'), true);
  assert.deepEqual(
    calls.filter((c) => c[1] === '/grant'),
    [
      [a, '/grant', 'BEAST\\rydin:(OI)(CI)F'],
      [f, '/grant', 'BEAST\\rydin:F'],
      [node, '/grant', 'BEAST\\rydin:(OI)(CI)F'],
    ],
  );
  assert.ok(said.some((l) => l.includes(`labelled ${a} Low`)) && said.some((l) => l.includes(`kept ${node} Medium`)));
  // A denial the grant cannot cure (the grant is refused too) still fails, so the agents run unfenced.
  const none: Exec = async (_cmd, args) => (args.length === 1 ? { code: 0, stdout: '', stderr: '' } : { code: 5, stdout: '', stderr: 'Access is denied.' });
  assert.equal(await labelLow({ dirs: [a], files: [] }, none, () => {}, 'BEAST\\rydin'), false);
});

test('currentAccount names DOMAIN\\user as icacls takes it', () => {
  assert.equal(currentAccount({ USERDOMAIN: 'BEAST', USERNAME: 'rydin' }), 'BEAST\\rydin');
  assert.equal(currentAccount({ USERNAME: 'rydin' }), 'rydin');
  assert.equal(currentAccount({}), undefined);
});

/**
 * A fake icacls for LowCopies (w5838): remembers which files carry a Low label and which the read-only grants; a file
 * written after them (fs.writeFileSync) keeps its marks, as an NTFS write keeps its ACL, which is the case the hash catches.
 */
// The marks belong to the file, not its name: a copy removed and made again starts with none. Not the file id alone: Linux
// gives a new file the id of one just removed (CI, w5838). Its change time too, which a write also moves (NTFS keeps the
// DACL then; no test here needs it kept).
const markKey = (p: string) => {
  const st = fs.statSync(p, { bigint: true });
  return `${p}#${st.ino}#${st.ctimeNs}`;
};

// The one-call lock (lockCopyScript, w5904) is faked by path: what it locked, the `.part`, keeps it under the copy's name.
const icaclsSync = (o: { readOnlyFails?: boolean; lockFails?: boolean; running?: Set<string>; deleteFails?: Set<number>; dirLacksFull?: boolean } = {}): { exec: ExecSync; calls: string[][]; low: Set<string>; ro: Set<string>; locked: Set<string>; events: string[] } => {
  const calls: string[][] = [];
  const low = new Set<string>();
  const ro = new Set<string>();
  const locked = new Set<string>();
  const dirFull = new Set<string>();
  const events: string[] = [];
  return {
    calls,
    low,
    ro,
    locked,
    events,
    exec: (cmd, args) => {
      calls.push(args);
      if (cmd === 'powershell.exe') {
        const script = Buffer.from(args[args.length - 1], 'base64').toString('utf16le');
        // w6321: deleteFilesScript: each path goes, but one a live process runs (o.running), as Windows refuses that.
        if (script.includes('[System.IO.File]::Delete(')) {
          events.push('delete');
          // w6325: Windows refuses a command line past 32,767 characters, as spawnSync says it.
          if (['powershell.exe', ...args].join(' ').length > 32_767) return { code: null, stdout: '', stderr: 'spawnSync powershell.exe ENAMETOOLONG' };
          if (o.deleteFails?.has(events.filter((e) => e === 'delete').length)) throw new Error('spawnSync powershell.exe ETIMEDOUT');
          const list = /^\$p = @\((.*)\)$/m.exec(script)![1];
          const out = [...list.matchAll(/'((?:[^']|'')*)'/g)].map((m, i) => {
            const at = m[1].replace(/''/g, "'");
            if (o.running?.has(at)) return `err ${i} Access to the path '${at}' is denied.`;
            fs.rmSync(at, { force: true });
            return `gone ${i}`;
          });
          return { code: 0, stdout: out.join('\r\n'), stderr: '' };
        }
        const at = /\[FfLock\]::Set\('((?:[^']|'')*)'/.exec(script)![1].replace(/''/g, "'");
        events.push(`lock ${at}`);
        if (o.lockFails) return { code: 1, stdout: '', stderr: 'Add-Type failed' };
        locked.add(at.replace(/\.part$/, ''));
        return { code: 0, stdout: 'ok\r\n', stderr: '' };
      }
      const [path0, ...rest] = args;
      const f = markKey(path0);
      const isRo = ro.has(f) || locked.has(path0);
      const isLow = low.has(f) || locked.has(path0);
      if (!rest.length) {
        const isDir = fs.existsSync(path0) && fs.lstatSync(path0).isDirectory();
        const dirAce = isDir && (!o.dirLacksFull || dirFull.has(path0)) ? 'BEAST\\rydin:(OI)(CI)(F)\nLOTH2800\\loth:(OI)(CI)(F)\n' : '';
        return { code: 0, stdout: `${path0} ${isRo ? 'OWNER RIGHTS:(RX)' : 'BUILTIN\\Users:(I)(RX)'}\n${dirAce}${isLow ? 'Mandatory Label\\Low Mandatory Level:(NW)' : ''}`, stderr: '' };
      }
      events.push(`${rest[0]} ${path0}`);
      if (rest[0] === '/grant' && fs.existsSync(path0) && fs.lstatSync(path0).isDirectory()) {
        dirFull.add(path0);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (rest[0] === '/setintegritylevel') {
        if (ro.has(f)) return { code: 5, stdout: '', stderr: 'Access is denied.' };
        low.add(f);
        return { code: 0, stdout: '', stderr: '' };
      }
      if (o.readOnlyFails) return { code: 5, stdout: '', stderr: 'Access is denied.' };
      ro.add(f);
      return { code: 0, stdout: '', stderr: '' };
    },
  };
};

test('LowCopies names the copy by size and mtime, labels it Low and read-only, and removes older copies', () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'claude.exe');
  fs.writeFileSync(exe, 'v1');
  const f = icaclsSync();
  const copies = new LowCopies(root, () => {}, f.exec, 'BEAST\\rydin');
  const first = copies.make(exe);
  assert.ok(first && fs.existsSync(first) && path.basename(first).startsWith('claude-2-'));
  // w5904: the access list and the Low label in one call on the `.part`, before it has the copy's name; no icacls set.
  assert.deepEqual(f.events, [`lock ${first}.part`]);
  assert.ok(f.locked.has(first!));
  assert.equal(copies.check(first), first, 'an unchanged copy runs as it is');
  fs.writeFileSync(exe, 'v2 longer');
  const second = copies.make(exe)!;
  assert.notEqual(second, first);
  assert.deepEqual(fs.readdirSync(path.dirname(second)), [path.basename(second)]);
  assert.equal(copies.make(path.join(root, 'missing.exe')), undefined);
  assert.equal(copies.check(path.join(root, 'tools', 'low', 'not-ours.exe')), undefined, 'a path it did not make is never passed');
});

test('w10397: a Low copy checked off the loop is the one checked only while neither it nor its source is written', async () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'claude.exe');
  fs.writeFileSync(exe, 'the real claude');
  const copies = new LowCopies(root, () => {}, icaclsSync().exec, 'BEAST\\rydin');
  const copy = copies.make(exe)!;
  assert.ok(copy);
  const c = (await copies.checkAsync(copy))!;
  assert.equal(c.path, copy);
  assert.equal(copies.stillThe(c), true);
  fs.chmodSync(copy, 0o666);
  fs.writeFileSync(copy, 'the fake claude');
  assert.equal(copies.stillThe(c), false, 'a write of the same size shows');
  assert.equal(await copies.checkAsync(copy), undefined, 'made again: the start checks that one itself');
  const again = copies.check(copy)!;
  assert.equal(fs.readFileSync(again, 'utf8'), 'the real claude');
  const d = (await copies.checkAsync(again))!;
  assert.equal(copies.stillThe(d), true);
  fs.writeFileSync(exe, 'a newer claude, longer');
  assert.equal(copies.stillThe(d), false, 'a new source: the copy is an old one');
  assert.equal(await copies.checkAsync(path.join(root, 'not-ours.exe')), undefined);
});

test('w5838: a replaced Low copy is not run: check makes it again from its source, with a WARNING', () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'claude.exe');
  fs.writeFileSync(exe, 'the real claude');
  // Locked, and refused (the lock and icacls' grant both fail; hashed in full every time): both catch it.
  for (const readOnlyFails of [false, true]) {
    const said: string[] = [];
    const copies = new LowCopies(root, (l) => void said.push(l), icaclsSync({ readOnlyFails, lockFails: readOnlyFails }).exec, 'BEAST\\rydin');
    const copy = copies.make(exe)!;
    // A Low worker's program in its place (same size, so only the bytes tell).
    fs.writeFileSync(copy, 'the evil claude');
    const ran = copies.check(copy);
    assert.ok(ran, `readOnlyFails ${readOnlyFails}: still a copy to run`);
    assert.equal(fs.readFileSync(ran, 'utf8'), 'the real claude', 'the copy run has the source bytes again');
    assert.ok(said.some((l) => /WARNING/.test(l) && /made again/.test(l)), said.join('\n'));
    if (readOnlyFails) assert.ok(said.some((l) => /hashed in full before every run/.test(l)), said.join('\n'));
    // A copy replaced while the daemon was down is caught at make, too.
    fs.writeFileSync(copy, 'the evil claude');
    said.length = 0;
    assert.equal(fs.readFileSync(copies.make(exe)!, 'utf8'), 'the real claude');
    assert.ok(said.some((l) => /WARNING/.test(l) && /bytes differ/.test(l)), said.join('\n'));
  }
});

test('w5838: a replaced copy whose source is gone is not run', () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'node.exe');
  fs.writeFileSync(exe, 'node');
  const copies = new LowCopies(root, () => {}, icaclsSync().exec, 'BEAST\\rydin');
  const copy = copies.make(exe)!;
  fs.writeFileSync(copy, 'evil');
  fs.rmSync(exe);
  assert.equal(copies.check(copy), undefined);
});

test('w5838 review: what was planted in tools/low before it was Medium goes before any copy runs, with a WARNING each', () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'claude.exe');
  fs.writeFileSync(exe, 'the real claude');
  const dir = path.join(root, 'tools', 'low');
  fs.mkdirSync(path.join(dir, 'claude.exe.local'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'claude.exe.local', 'version.dll'), 'evil');
  fs.writeFileSync(path.join(dir, 'version.dll'), 'evil');
  fs.writeFileSync(path.join(dir, 'node-1-2.exe.part'), 'evil');
  fs.writeFileSync(path.join(dir, 'gh-10-20.exe'), "an earlier run's copy of another program: not planted, but old, so it goes too (w6321)");
  const said: string[] = [];
  const copy = new LowCopies(root, (l) => void said.push(l), icaclsSync().exec, 'BEAST\\rydin').make(exe)!;
  assert.deepEqual(fs.readdirSync(dir), [path.basename(copy)]);
  assert.equal(said.filter((l) => /WARNING: removed .*not a copy the daemon made/.test(l)).length, 3, said.join('\n'));
  assert.ok(LOW_COPY_NAME.test('node-1-2.exe') && LOW_COPY_NAME.test('node-1-2') && !LOW_COPY_NAME.test('node-1-2.exe.part') && !LOW_COPY_NAME.test('version.dll'));
});

test('w5838 review: a folder or unreadable file planted at the copy\'s own name is removed and the copy made', () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'claude.exe');
  fs.writeFileSync(exe, 'the real claude');
  const st = fs.statSync(exe);
  const at = path.join(root, 'tools', 'low', `claude-${st.size}-${Math.floor(st.mtimeMs)}.exe`);
  fs.mkdirSync(path.join(at, 'inside'), { recursive: true });
  const said: string[] = [];
  const copy = new LowCopies(root, (l) => void said.push(l), icaclsSync().exec, 'BEAST\\rydin').make(exe);
  assert.equal(copy, at);
  assert.equal(fs.readFileSync(copy!, 'utf8'), 'the real claude');
  assert.ok(said.some((l) => /WARNING/.test(l) && /cannot be read/.test(l)), said.join('\n'));
});

test('w5838 review: tools/unity-low keeps only the junctions it checked; a planted folder goes and a link never takes its target with it', async () => {
  const root = tmpDir('lowunity-');
  const dir = lowUnityDir(root);
  fs.mkdirSync(path.join(dir, '6000.9.9f1'), { recursive: true });
  fs.writeFileSync(path.join(dir, '6000.9.9f1', 'Unity.exe'), 'evil');
  const install = path.join(root, 'install', 'Editor');
  fs.mkdirSync(install, { recursive: true });
  fs.writeFileSync(path.join(install, 'Unity.exe'), 'the real Unity');
  fs.symlinkSync(install, path.join(dir, '6000.1.0f1'), 'junction');
  const said: string[] = [];
  const have = await lowUnityJunctions(root, [], async () => ({ code: 1, stdout: '', stderr: 'no' }), (l) => void said.push(l));
  assert.deepEqual(have, []);
  assert.deepEqual(fs.readdirSync(dir), [], said.join('\n'));
  assert.equal(fs.readFileSync(path.join(install, 'Unity.exe'), 'utf8'), 'the real Unity', 'what the link led to is untouched');
  assert.equal(said.filter((l) => /WARNING: removed/.test(l)).length, 2, said.join('\n'));
});

test('w5838 review: pickEnv keeps only the named keys, whatever their case', () => {
  assert.deepEqual(pickEnv(['PATH', 'USERPROFILE'], { Path: 'p', USERPROFILE: 'u', GH_TOKEN: 'secret' }), { Path: 'p', USERPROFILE: 'u' });
  assert.ok(!PROBE_ENV_KEYS.some((k) => /TOKEN|KEY|SECRET/i.test(k)));
});

test('w5838: isReadOnlyCopy wants the OWNER RIGHTS entry and nothing inherited', () => {
  assert.ok(isReadOnlyCopy('x OWNER RIGHTS:(RX)\n   BEAST\\rydin:(RX)\n   Mandatory Label\\Low Mandatory Level:(NW)'));
  assert.ok(!isReadOnlyCopy('x OWNER RIGHTS:(RX)\n   BUILTIN\\Users:(I)(RX)'));
  assert.ok(!isReadOnlyCopy('x BEAST\\rydin:(I)(F)'));
});

test('w5877: isReadOnlyCopy refuses an access list that still lets anyone but SYSTEM or Administrators write', () => {
  // What readOnlyGrants leaves, as icacls prints it (measured on BEAST, w5877).
  const ours = 'F:\\ffw\\tools\\low\\claude-1-2.exe BUILTIN\\Administrators:(F)\n   NT AUTHORITY\\SYSTEM:(F)\n   BEAST\\rydin:(RX)\n   OWNER RIGHTS:(RX)\n   Mandatory Label\\Low Mandatory Level:(NW)\n\nSuccessfully processed 1 files; Failed processing 0 files';
  assert.ok(isReadOnlyCopy(ours));
  // The reviewer's measured case: OWNER RIGHTS:(RX) set by a Low worker beside Everyone:(F), nothing inherited.
  assert.ok(!isReadOnlyCopy('F:\\x\\c.exe OWNER RIGHTS:(RX)\n   Everyone:(F)\n   Mandatory Label\\Low Mandatory Level:(NW)'));
  assert.ok(!isReadOnlyCopy(ours.replace('BEAST\\rydin:(RX)', 'BEAST\\rydin:(RX,W)')));
  assert.ok(!isReadOnlyCopy(ours.replace('BEAST\\rydin:(RX)', 'BEAST\\rydin:(M)')));
  // w5904's measured case: icacls prints `Rc` in mixed case, and WD is write data.
  assert.ok(!isReadOnlyCopy(ours.replace('   OWNER RIGHTS:(RX)', '   Everyone:(Rc,WD,AD,WA)\n   OWNER RIGHTS:(RX)')));
  // A line it cannot read is not read-only.
  assert.ok(!isReadOnlyCopy(ours.replace('   OWNER RIGHTS:(RX)', '   OWNER RIGHTS:(RX)\n   S-1-1-0:[odd]')));
});

test('w5904: a copy is never labelled Low while it is writable: one lock on the .part, or icacls with a WARNING', () => {
  const root = tmpDir('lowcopy-');
  try {
    const exe = path.join(root, 'claude.exe');
    fs.writeFileSync(exe, 'the real claude');
    const f = icaclsSync();
    const copy = new LowCopies(root, () => {}, f.exec, 'BEAST\\rydin').make(exe)!;
    assert.deepEqual(f.events, [`lock ${copy}.part`], 'no icacls label or grant once the lock took');
    // The script sets the access list and the label together, without inherited entries.
    const s = lockCopyScript("F:\\ffw\\tools\\low\\it's.exe.part");
    assert.match(s, /SetNamedSecurityInfoW\(path, 1, 0x80000014,/);
    assert.ok(s.includes('D:P(A;;0x1200a9;;;OW)(A;;0x1200a9;;;$sid)(A;;FA;;;SY)(A;;FA;;;BA)S:(ML;;NW;;;LW)'), s);
    assert.ok(s.includes("'F:\\ffw\\tools\\low\\it''s.exe.part'"), s);
    // Where the one call fails: icacls in two calls, said as a WARNING.
    const g = icaclsSync({ lockFails: true });
    const said: string[] = [];
    fs.writeFileSync(exe, 'the real claude, v2');
    const c2 = new LowCopies(root, (l) => void said.push(l), g.exec, 'BEAST\\rydin').make(exe)!;
    assert.deepEqual(g.events, [`lock ${c2}.part`, `/setintegritylevel ${c2}`, `/inheritance:r ${c2}`]);
    assert.ok(said.some((l) => /WARNING: could not lock the Low copy .* in one call/.test(l)), said.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w5877: a copy left by an earlier daemon run is never taken over, even with its source\'s bytes', () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'claude.exe');
  fs.writeFileSync(exe, 'the real claude');
  const first = new LowCopies(root, () => {}, icaclsSync().exec, 'BEAST\\rydin').make(exe)!;
  const before = fs.statSync(first, { bigint: true });
  // The next daemon run (a new LowCopies) finds it there, its bytes right but its access list a Low worker's.
  const f = icaclsSync();
  const said: string[] = [];
  const again = new LowCopies(root, (l) => void said.push(l), f.exec, 'BEAST\\rydin').make(exe)!;
  assert.equal(fs.readFileSync(again, 'utf8'), 'the real claude');
  const after = fs.statSync(again, { bigint: true });
  assert.ok(after.ino !== before.ino || after.birthtimeNs !== before.birthtimeNs, 'a new file, not the old one');
  assert.deepEqual(f.events, [`lock ${again}.part`], 'locked by this run');
  assert.ok(said.some((l) => /earlier daemon run; made again, never taken over/.test(l)), said.join('\n'));
});

/** w6321: Node 22's unlink as LothDesktop's daemon meets it on a read-only copy (OWNER RIGHTS:(RX)): EPERM. */
const nodeRefuses = (p: string) => {
  if (fs.existsSync(p)) throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${p}'`), { code: 'EPERM' });
};

test('w6321: 20 names taken by an earlier run that Node cannot remove are freed by File.Delete, in one call', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lowcopy-'));
  try {
    const exe = path.join(root, 'node.exe');
    fs.writeFileSync(exe, 'the real node');
    const st = fs.statSync(exe);
    const dir = path.join(root, 'tools', 'low');
    fs.mkdirSync(dir, { recursive: true });
    const stem = `node-${st.size}-${Math.floor(st.mtimeMs)}`;
    for (let n = 0; n < 20; n++) fs.writeFileSync(path.join(dir, `${stem}${n ? `-${n}` : ''}.exe`), 'the real node');
    // An older gh build's copies from an earlier run, and an older claude's: they go too, once a copy is made.
    fs.writeFileSync(path.join(dir, 'gh-1-2.exe'), 'old gh');
    fs.writeFileSync(path.join(dir, 'claude-3-4.exe'), 'old claude');
    const f = icaclsSync();
    const said: string[] = [];
    const copy = new LowCopies(root, (l) => void said.push(l), f.exec, 'BEAST\\rydin', undefined, nodeRefuses).make(exe);
    assert.equal(copy, path.join(dir, `${stem}.exe`), said.join('\n'));
    assert.deepEqual(fs.readdirSync(dir), [`${stem}.exe`], said.join('\n'));
    assert.equal(f.events.filter((e) => e === 'delete').length, 2, 'one call for the taken names, one for the old copies');
    assert.ok(!said.some((l) => /could not/.test(l)), said.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w6321: a copy a live process runs is never removed: its name is skipped and why is said, once for an old one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lowcopy-'));
  try {
    const exe = path.join(root, 'node.exe');
    fs.writeFileSync(exe, 'the real node');
    const st = fs.statSync(exe);
    const dir = path.join(root, 'tools', 'low');
    fs.mkdirSync(dir, { recursive: true });
    const stem = `node-${st.size}-${Math.floor(st.mtimeMs)}`;
    const busy = path.join(dir, `${stem}.exe`);
    const oldGh = path.join(dir, 'gh-1-2.exe');
    fs.writeFileSync(busy, 'the real node');
    fs.writeFileSync(oldGh, 'old gh');
    const f = icaclsSync({ running: new Set([busy, oldGh]) });
    const said: string[] = [];
    const copies = new LowCopies(root, (l) => void said.push(l), f.exec, 'BEAST\\rydin', undefined, nodeRefuses);
    const copy = copies.make(exe);
    assert.equal(copy, path.join(dir, `${stem}-1.exe`));
    assert.ok(fs.existsSync(busy) && fs.existsSync(oldGh), 'what runs stays');
    assert.ok(said.some((l) => l.includes(`could not remove ${busy} (Node: EPERM; File.Delete: Access to the path`)), said.join('\n'));
    assert.equal(said.filter((l) => l.includes(`kept the old Low copy ${oldGh}`)).length, 1, said.join('\n'));
    // The next make (a new node build): the old gh copy is not said again; once its process is gone, it goes.
    fs.writeFileSync(exe, 'the real node, v2');
    copies.make(exe);
    assert.equal(said.filter((l) => l.includes(`kept the old Low copy ${oldGh}`)).length, 1, said.join('\n'));
    f.events.length = 0;
    const g = icaclsSync();
    fs.writeFileSync(exe, 'the real node, v3');
    const c3 = new LowCopies(root, () => {}, g.exec, 'BEAST\\rydin', undefined, nodeRefuses).make(exe)!;
    assert.deepEqual(fs.readdirSync(dir), [path.basename(c3)]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w6321: making one program\'s copy keeps the copies this run made of the others', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lowcopy-'));
  try {
    const node = path.join(root, 'node.exe');
    const gh = path.join(root, 'gh.exe');
    fs.writeFileSync(node, 'node');
    fs.writeFileSync(gh, 'gh');
    const copies = new LowCopies(root, () => {}, icaclsSync().exec, 'BEAST\\rydin');
    const g = copies.make(gh)!;
    const n = copies.make(node)!;
    assert.ok(fs.existsSync(g) && fs.existsSync(n));
    assert.equal(copies.check(g), g);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w11175: old copies in use at the last make are tried again: never the current one, one just written, or any before the first make', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lowcopy-'));
  try {
    const node = path.join(root, 'node.exe');
    fs.writeFileSync(node, 'node');
    const dir = path.join(root, 'tools', 'low');
    const old = path.join(dir, 'claude-3-4.exe');
    const planted = path.join(dir, 'other.exe');
    const copies = new LowCopies(root, () => {}, icaclsSync().exec, 'BEAST\\rydin');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(old, 'old claude');
    const later = Date.now() + 2 * 3_600_000;
    assert.deepEqual(await copies.oldCopies(later), [], 'no copy made yet: which are current is not known');
    const current = copies.make(node)!;
    fs.writeFileSync(old, 'old claude');
    fs.writeFileSync(planted, 'x');
    assert.deepEqual(await copies.oldCopies(), [], 'written within the hour');
    assert.deepEqual(await copies.oldCopies(later), [old]);
    assert.deepEqual(await copies.retryOld(later), [old]);
    assert.deepEqual([old, current, planted].map((p) => fs.existsSync(p)), [false, true, true]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w8447: the uv copy the slot prune runs is not swept as planted by the next copy of another program', async () => {
  const root = tmpDir('lowcopy-');
  const uv = path.join(root, 'uv.exe');
  const node = path.join(root, 'node.exe');
  fs.writeFileSync(uv, 'uv');
  fs.writeFileSync(node, 'node');
  const said: string[] = [];
  const copies = new LowCopies(root, (l) => void said.push(l), icaclsSync().exec, 'BEAST\\rydin');
  const u = (await copies.makeAsync(uv))!;
  assert.ok(u && path.basename(u).startsWith('uv-'), said.join('\n'));
  const n = copies.make(node)!;
  assert.ok(fs.existsSync(n));
  assert.ok(fs.existsSync(u), `the uv copy is still there to run: ${said.join('\n')}`);
  assert.ok(!said.some((l) => l.includes('not a copy the daemon made')), said.join('\n'));
  assert.equal(copies.check(u), u);
  assert.equal(await copies.makeAsync(uv), u, 'the next prune runs the same copy');
});

test('w8447: a make that sweeps while the uv make waits on its prune\'s PowerShell delete leaves the uv copy it answers', async () => {
  const root = tmpDir('lowcopy-');
  const uv = path.join(root, 'uv.exe');
  const node = path.join(root, 'node.exe');
  fs.writeFileSync(uv, 'uv');
  fs.writeFileSync(node, 'node');
  const dir = path.join(root, 'tools', 'low');
  fs.mkdirSync(dir, { recursive: true });
  // BEAST: an earlier run's claude copy Node cannot remove, so every make's prune waits on a PowerShell delete.
  const old = path.join(dir, 'claude-367634080-1796467434400.exe');
  fs.writeFileSync(old, 'old claude');
  const eperm = (p: string) => {
    if (p === old) throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${p}'`), { code: 'EPERM' });
    fs.rmSync(p, { recursive: true, force: true });
  };
  const f = icaclsSync();
  let copies!: LowCopies;
  let meanwhile: string | undefined;
  const execAsync = async (cmd: string, args: string[]) => {
    if (cmd === 'powershell.exe' && !meanwhile && Buffer.from(args[args.length - 1], 'base64').toString('utf16le').includes('[System.IO.File]::Delete(')) meanwhile = copies.make(node);
    return f.exec(cmd, args);
  };
  copies = new LowCopies(root, () => {}, f.exec, 'BEAST\\rydin', undefined, eperm, execAsync);
  const u = (await copies.makeAsync(uv))!;
  assert.ok(meanwhile && fs.existsSync(meanwhile), 'the node make ran in the window');
  assert.ok(u && fs.existsSync(u), 'the uv copy answered is there to spawn');
});

test('w8447: an earlier run\'s uv copy goes as old, and this run\'s copy of a program not listed is never swept as planted', () => {
  const root = tmpDir('lowcopy-');
  const node = path.join(root, 'node.exe');
  const other = path.join(root, 'cmd.exe');
  fs.writeFileSync(node, 'node');
  fs.writeFileSync(other, 'cmd');
  const dir = path.join(root, 'tools', 'low');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'uvx-10-20.exe'), "an earlier run's copy");
  const said: string[] = [];
  const copies = new LowCopies(root, (l) => void said.push(l), icaclsSync().exec, 'BEAST\\rydin');
  const c = copies.make(other)!;
  const n = copies.make(node)!;
  assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(c), path.basename(n)].sort());
  assert.ok(!said.some((l) => l.includes('not a copy the daemon made')), said.join('\n'));
  assert.ok(LOW_COPY_NAME.test('uv-32770864-1795577970000.exe') && LOW_COPY_NAME.test('Node-1-2.exe') && !LOW_COPY_NAME.test('uv-1-2.exe.part'));
});

test('w6321: deleteFilesScript quotes each path and says gone or err by index', () => {
  const s = deleteFilesScript(["F:\\ffw\\tools\\low\\it's.exe", 'F:\\b\u2019+(New-Item pwn)+\u2018.exe']);
  assert.ok(s.includes("$p = @('F:\\ffw\\tools\\low\\it''s.exe','F:\\b\u2019\u2019+(New-Item pwn)+\u2018\u2018.exe')"), s);
  assert.ok(s.includes('"gone $i"') && s.includes('"err $i "'), s);
});

test('w6325: 150 old copies Node cannot remove all go, in batches that fit the command line', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lowcopy-'));
  try {
    const exe = path.join(root, 'node.exe');
    fs.writeFileSync(exe, 'the real node');
    const dir = path.join(root, 'tools', 'low');
    fs.mkdirSync(dir, { recursive: true });
    // LothDesktop-shaped names, long enough that one call for all of them would be refused.
    for (let n = 0; n < 150; n++) fs.writeFileSync(path.join(dir, `claude-367634080-1789${String(n).padStart(9, '0')}-${n % 20}.exe`), 'old claude');
    const f = icaclsSync();
    const said: string[] = [];
    const copy = new LowCopies(root, (l) => void said.push(l), f.exec, 'BEAST\\rydin', undefined, nodeRefuses).make(exe)!;
    assert.deepEqual(fs.readdirSync(dir), [path.basename(copy)], said.join('\n'));
    assert.ok(f.events.filter((e) => e === 'delete').length >= 8, 'at most 20 a call');
    assert.ok(!said.some((l) => /could not|kept/.test(l)), said.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w6325: a batch whose call fails keeps only its own copies, with that error, and the other batches still go', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lowcopy-'));
  try {
    const exe = path.join(root, 'node.exe');
    fs.writeFileSync(exe, 'the real node');
    const dir = path.join(root, 'tools', 'low');
    fs.mkdirSync(dir, { recursive: true });
    for (let n = 0; n < 60; n++) fs.writeFileSync(path.join(dir, `gh-${n}-1.exe`), 'old gh');
    const f = icaclsSync({ deleteFails: new Set([2]) });
    const said: string[] = [];
    const copies = new LowCopies(root, (l) => void said.push(l), f.exec, 'BEAST\\rydin', undefined, nodeRefuses);
    const copy = copies.make(exe)!;
    const left = fs.readdirSync(dir).filter((n) => n !== path.basename(copy));
    assert.equal(left.length, 20, 'only the failed batch stays');
    const kept = said.filter((l) => l.includes('kept the old Low copy'));
    assert.equal(kept.length, 20, said.join('\n'));
    assert.ok(kept.every((l) => l.includes('File.Delete: spawnSync powershell.exe ETIMEDOUT') && !l.includes('still running')), kept[0]);
    // The next make tries them again, and they go.
    fs.writeFileSync(exe, 'the real node, v2');
    const c2 = copies.make(exe)!;
    assert.deepEqual(fs.readdirSync(dir), [path.basename(c2)]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w6325: deleteBatches keeps each call inside the command line, even for long paths', () => {
  const long = Array.from({ length: 120 }, (_, n) => `V:\\ffw\\tools\\low\\${'x'.repeat(200)}-${n}.exe`);
  const b = deleteBatches(long);
  assert.equal(b.flat().length, 120);
  assert.ok(b.every((x) => x.length <= 20 && Buffer.from(deleteFilesScript(x), 'utf16le').toString('base64').length < 32_000), String(b.map((x) => x.length)));
});

test('w5877: a same-size rewrite with its times put back is still caught before the run', () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'claude.exe');
  fs.writeFileSync(exe, 'the real claude');
  const said: string[] = [];
  const copies = new LowCopies(root, (l) => void said.push(l), icaclsSync().exec, 'BEAST\\rydin');
  const copy = copies.make(exe)!;
  const st = fs.statSync(copy);
  fs.writeFileSync(copy, 'the evil claude');
  fs.utimesSync(copy, st.atime, st.mtime);
  const ran = copies.check(copy)!;
  assert.equal(fs.readFileSync(ran, 'utf8'), 'the real claude');
  assert.ok(said.some((l) => /WARNING/.test(l) && /made again/.test(l)), said.join('\n'));
});

test('w5877: when tools/low is not Medium, a DLL planted after make is swept before the next run, with a WARNING', () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'node.exe');
  fs.writeFileSync(exe, 'node');
  const dir = path.join(root, 'tools', 'low');
  const f = icaclsSync();
  const exec: ExecSync = (cmd, args) => (args.length === 1 && args[0] === dir ? { code: 0, stdout: `${dir} Mandatory Label\\Low Mandatory Level:(I)(OI)(CI)(NW)`, stderr: '' } : f.exec(cmd, args));
  const said: string[] = [];
  const copies = new LowCopies(root, (l) => void said.push(l), exec, 'BEAST\\rydin');
  const copy = copies.make(exe)!;
  assert.ok(said.some((l) => /WARNING: .* is not labelled Medium/.test(l)), said.join('\n'));
  fs.writeFileSync(path.join(dir, 'version.dll'), 'evil');
  assert.equal(copies.check(copy), copy);
  assert.ok(!fs.existsSync(path.join(dir, 'version.dll')), 'swept before the run');
});

test('w5877: a Unity junction with a Low label of its own is made again', async (t) => {
  const root = tmpDir('lowunity-');
  const dir = lowUnityDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const install = path.join(root, 'install', 'Editor');
  fs.mkdirSync(install, { recursive: true });
  fs.writeFileSync(path.join(install, 'Unity.exe'), 'the real Unity');
  const link = path.join(dir, '6000.1.0f1');
  fs.symlinkSync(install, link, 'junction');
  // Node reads a junction whose target it cannot parse (on BEAST, one into F: made from a sandbox reads `Global\F:\...`)
  // as a plain folder: junctionLeadsTo is false there and this case is never reached.
  try {
    fs.readlinkSync(link);
  } catch {
    t.skip("this volume's junctions cannot be read back by Node");
    return;
  }
  let made = 0;
  const said: string[] = [];
  const exec: Exec = async (cmd, args) => {
    if (cmd === 'icacls') return { code: 0, stdout: `${args[0]} Mandatory Label\\Low Mandatory Level:(NW)`, stderr: '' };
    made++;
    fs.symlinkSync(install, link, 'junction');
    return { code: 0, stdout: '', stderr: '' };
  };
  const have = await lowUnityJunctions(root, [{ version: '6000.1.0f1', bin: path.join(install, 'Unity.exe') }], exec, (l) => void said.push(l));
  assert.deepEqual(have, ['6000.1.0f1']);
  assert.equal(made, 1, said.join('\n'));
  assert.ok(said.some((l) => /WARNING: the Unity junction .* Low label of its own/.test(l)), said.join('\n'));
  assert.equal(fs.readFileSync(path.join(install, 'Unity.exe'), 'utf8'), 'the real Unity');
});

test('w5838: junctionLeadsTo compares where a junction leads, whatever its prefix or case', () => {
  const target = 'C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.19f1\\Editor';
  assert.ok(junctionLeadsTo('L', target, () => '\\\\?\\c:\\program files\\Unity\\Hub\\Editor\\6000.3.19f1\\Editor\\'));
  assert.ok(junctionLeadsTo('L', target, () => target));
  assert.ok(!junctionLeadsTo('L', target, () => 'F:\\ffw\\tmp\\evil\\Editor'));
  assert.ok(
    !junctionLeadsTo('L', target, () => {
      throw new Error('not a link');
    }),
  );
});

test('lowEnv moves APPDATA into the root and puts the agent Git first', () => {
  const git = path.join(R, 'tools', 'git');
  const e = lowEnv(R, git, 'Path', 'C:\\Windows');
  assert.equal(e.APPDATA, path.join(R, 'home', 'AppData', 'Roaming'));
  assert.equal(e.LOCALAPPDATA, path.join(R, 'home', 'AppData', 'Local'));
  assert.equal(e.CLAUDE_CODE_GIT_BASH_PATH, path.join(git, 'bin', 'bash.exe'));
  assert.equal(e.Path, [path.join(git, 'cmd'), path.join(git, 'usr', 'bin'), 'C:\\Windows'].join(path.delimiter));
  assert.deepEqual(Object.keys(lowEnv(R, undefined, 'Path', 'x')).sort(), ['APPDATA', 'LOCALAPPDATA']);
});

test("w5430: lowEnv points gh at the machine's own gh login, and ghConfigDirFor finds it", () => {
  const login = path.join(R, 'person', 'GitHub CLI');
  const e = lowEnv(R, undefined, 'Path', 'x', login);
  assert.equal(e.GH_CONFIG_DIR, login);
  assert.notEqual(path.dirname(e.GH_CONFIG_DIR), e.APPDATA, "the login is the daemon user's, not the moved APPDATA");
  const appdata = path.join(R, 'person');
  assert.equal(ghConfigDirFor({ APPDATA: appdata }, (p) => p === path.join(login, 'hosts.yml')), login);
  assert.equal(ghConfigDirFor({ APPDATA: appdata }, () => false), undefined, 'no hosts.yml: gh has no login here');
  assert.equal(ghConfigDirFor({ APPDATA: appdata, GH_CONFIG_DIR: 'X' }, () => false), 'X');
  assert.equal(ghConfigDirFor({}, () => true), undefined);
});

test('strayLowServers: a Low compiler server on the install path is ended, one through the junction or at Medium is not', () => {
  const junction = path.join(lowUnityDir(R), '6000.3.1f1', 'Data', 'DotNetSdkRoslyn', 'VBCSCompiler.dll');
  const servers = [
    { pid: 1, rid: 0x1000, dll: path.resolve('/Program Files/Unity/Hub/Editor/6000.3.1f1/Editor/Data/DotNetSdkRoslyn/VBCSCompiler.dll') },
    { pid: 2, rid: 0x1000, dll: junction },
    { pid: 3, rid: 0x2000, dll: path.resolve('/Program Files/Unity/x.dll') },
    { pid: 4, rid: 0x1000, dll: '' },
  ];
  assert.deepEqual(strayLowServers(servers, R), [1]);
});

test('w5546: No-Read-Up on the daemon folder, secrets and root.json; the worker reads in the daemon folder given back', () => {
  const app = path.join(R, 'daemon');
  const there = new Set([app, path.join(R, 'secrets'), path.join(R, 'root.json'), path.join(app, 'logs'), path.join(app, 'src'), path.join(app, 'sandboxes.json'), path.join(app, 'gh-app', 'sessions')]);
  const files = new Set([path.join(R, 'root.json'), path.join(app, 'sandboxes.json')]);
  const t = noReadUpTargets({ root: R, appDir: app, allowBack: FENCE_READ_ALLOW, extraBack: [path.join(app, 'gh-app', 'sessions')], stat: (p) => (there.has(p) ? (files.has(p) ? 'file' : 'dir') : undefined) });
  assert.deepEqual(t, [
    { path: app, sddl: NO_READ_UP.dir },
    { path: path.join(R, 'secrets'), sddl: NO_READ_UP.dir },
    { path: path.join(R, 'root.json'), sddl: NO_READ_UP.file },
    { path: path.join(app, 'logs'), sddl: READ_BACK.dir },
    { path: path.join(app, 'src'), sddl: READ_BACK.dir },
    { path: path.join(app, 'sandboxes.json'), sddl: READ_BACK.file },
    { path: path.join(app, 'gh-app', 'sessions'), sddl: READ_BACK.dir },
  ]);
  assert.equal(NO_READ_UP.dir, 'S:(ML;OICI;NWNR;;;ME)');
  assert.ok(!t.some((x) => /tokens\.json|hosts|daemon\.json/.test(x.path)));
});

test('w5546: labelNoReadUp skips the system drive and labels already set, sets the rest through SetNamedSecurityInfoW, and retries a WRITE_OWNER refusal after the grant', async () => {
  const calls: { cmd: string; args: string[] }[] = [];
  const t = [
    { path: 'C:\\ffw-anchor\\secrets', sddl: NO_READ_UP.dir },
    { path: 'F:\\ffw\\daemon', sddl: NO_READ_UP.dir },
    { path: 'F:\\ffw\\daemon\\src', sddl: READ_BACK.dir },
    { path: 'F:\\ffw\\root.json', sddl: NO_READ_UP.file },
  ];
  let first = true;
  const exec: Exec = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'icacls' && args.length === 1) return { code: 0, stdout: args[0].endsWith('src') ? `${args[0]} Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)` : '', stderr: '' };
    if (cmd === 'icacls') return { code: 0, stdout: '', stderr: '' };
    const script = Buffer.from(args[args.length - 1], 'base64').toString('utf16le');
    assert.match(script, /SetNamedSecurityInfoW\(path, 1, 0x10,/);
    const n = (script.match(/\[FfLabel\]::Set\(/g) ?? []).length;
    if (first) {
      first = false;
      assert.ok(script.includes("'F:\\ffw\\daemon', 'S:(ML;OICI;NWNR;;;ME)'") && script.includes("'F:\\ffw\\root.json', 'S:(ML;;NWNR;;;ME)'"));
      return { code: 0, stdout: 'ok 0\r\nerr 1 5\r\n', stderr: '' };
    }
    assert.equal(n, 1);
    return { code: 0, stdout: 'ok 0\r\n', stderr: '' };
  };
  const said: string[] = [];
  assert.equal(await labelNoReadUp(t, exec, (l) => void said.push(l), { account: 'me', systemDrive: (p) => p.startsWith('C:') }), true);
  assert.ok(said.some((l) => l.includes('C:\\ffw-anchor\\secrets') && l.includes('system drive')));
  assert.ok(!calls.some((c) => c.args.some((a) => a.startsWith('C:'))), 'nothing on C: is touched');
  assert.ok(calls.some((c) => c.cmd === 'icacls' && c.args[0] === 'F:\\ffw\\root.json' && c.args[1] === '/grant'));
  assert.equal(calls.filter((c) => c.cmd === 'powershell.exe').length, 2);
  const bad: Exec = async (cmd, args) => (cmd === 'icacls' ? { code: 0, stdout: '', stderr: '' } : { code: 1, stdout: '', stderr: 'boom' });
  assert.equal(await labelNoReadUp([t[1]], bad, () => {}, { systemDrive: () => false }), false);
});

test('w5546: hasLabel reads icacls for an explicit Medium label with or without NR; an inherited one does not count', () => {
  assert.equal(hasLabel('x Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW,NR)', NO_READ_UP.dir), true);
  assert.equal(hasLabel('x Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)', NO_READ_UP.dir), false);
  assert.equal(hasLabel('x Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)', READ_BACK.dir), true);
  assert.equal(hasLabel('x Mandatory Label\\Medium Mandatory Level:(I)(OI)(CI)(NW,NR)', NO_READ_UP.dir), false);
  assert.equal(hasLabel('x Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)', READ_BACK.dir), false);
  assert.equal(onSystemDrive('C:\\ffw', 'C:', (p) => p), true);
  assert.equal(onSystemDrive('F:\\ffw\\daemon', 'C:', () => 'C:\\ffw-anchor\\daemon'), true, 'a junction into C:');
  assert.equal(onSystemDrive('F:\\ffw\\daemon', 'C:', (p) => p), false);
});

test('w5546 lockout review B1, B3: off takes only the NR labels still there off again; a Dev Drive host secrets folder is closed', async () => {
  const there = new Set(['F:\\ffw\\daemon', 'F:\\ffw\\secrets', 'D:\\work\\ffw\\secrets', 'F:\\ffw\\root.json', 'F:\\ffw\\daemon\\logs']);
  const t = noReadUpTargets({ root: 'F:\\ffw', appDir: 'F:\\ffw\\daemon', allowBack: ['logs'], secrets: ['D:\\work\\ffw\\secrets'], stat: (p) => (there.has(p) ? (p.endsWith('.json') ? 'file' : 'dir') : undefined) });
  assert.ok(t.some((x) => x.path === 'D:\\work\\ffw\\secrets' && x.sddl === NO_READ_UP.dir), 'the host folder\'s secrets closed');
  const scripts: string[] = [];
  const exec: Exec = async (cmd, args) => {
    if (cmd === 'icacls') return { code: 0, stdout: args[0] === 'F:\\ffw\\daemon' ? `${args[0]} Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW,NR)` : `${args[0]} Mandatory Label\\Medium Mandatory Level:(I)(OI)(CI)(NW,NR)`, stderr: '' };
    scripts.push(Buffer.from(args[args.length - 1], 'base64').toString('utf16le'));
    return { code: 0, stdout: 'ok 0\r\n', stderr: '' };
  };
  assert.deepEqual(await openNoReadUp(t, exec, () => {}, { systemDrive: () => false }), ['F:\\ffw\\daemon'], 'only the explicit NR label; inherited ones go with it');
  assert.equal(scripts.length, 1);
  assert.ok(scripts[0].includes("'F:\\ffw\\daemon', 'S:(ML;OICI;NW;;;ME)'") && !scripts[0].includes('NWNR'), scripts[0]);
  const none: Exec = async (cmd) => (cmd === 'icacls' ? { code: 0, stdout: 'x Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)', stderr: '' } : assert.fail('nothing to set'));
  assert.deepEqual(await openNoReadUp(t, none, () => {}, { systemDrive: () => false }), [], 'never labelled: nothing walked');
});

test('w5557: the owner game folder lock reads back Medium, and says so when it is still Low or missing', async () => {
  const dir = 'C:\\Users\\p\\AppData\\LocalLow\\Never Games\\finalfactory';
  // icacls' own words (measured on LothDesktop for Low, w5333; Medium is the same line with "Medium").
  const medium = `${dir} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n    Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)\n`;
  const low = `${dir} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\n    Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)\n`;
  const exec = (out: string): Exec => async () => ({ code: 0, stdout: out, stderr: '' }) as never;
  assert.ok(isLabelledMedium(medium) && !isLabelledMedium(low));
  assert.match(await ownerGameDataLock(dir, exec(medium), () => true), /is Medium; a Low worker's write there is refused/);
  assert.match(await ownerGameDataLock(dir, exec(low), () => true), /is NOT Medium/);
  assert.match(await ownerGameDataLock(dir, exec(medium), () => false), /does not exist yet/);
});

test('w5557: labelLow keeps an inherited-Low owner game folder Medium when it is in the medium list', async () => {
  const dir = tmpDir('ownergd-');
  try {
    const calls: string[][] = [];
    const exec: Exec = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, stdout: args.length === 1 ? `${args[0]} Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)` : '', stderr: '' } as never;
    };
    assert.equal(await labelLow({ dirs: [], files: [], medium: [dir] }, exec, () => {}), true);
    assert.deepEqual(calls.find((c) => c.includes("/setintegritylevel")), ["icacls", dir, "/setintegritylevel", "(OI)(CI)medium"], JSON.stringify(calls));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w5731: a <root>/steam made after the start is labelled at the next labelling, and its secret files get NR of their own', async () => {
  // N1 of the #1237 review: the daemon labels only paths that exist. ensureDaemonOnlyDirs makes steam first (start and the
  // read-fence switch), so No-Read-Up is set on it before steamcmd's first install writes inside.
  const dir = tmpDir('w5731-');
  try {
    const root = path.join(dir, 'ffw');
    const app = path.join(root, 'daemon');
    fs.mkdirSync(path.join(app, 'logs'), { recursive: true });
    const steam = path.join(root, 'steam');
    assert.ok(!noReadUpTargets({ root, appDir: app, allowBack: [] }).some((t) => t.path === steam), 'no folder yet: no target');
    ensureDaemonOnlyDirs(root);
    assert.ok(fs.statSync(steam).isDirectory());
    assert.ok(!fs.existsSync(path.join(root, 'steam-lobby-gate')), 'only the daemon-only children are made');
    const t = noReadUpTargets({ root, appDir: app, allowBack: [] });
    assert.deepEqual(t.find((x) => x.path === steam), { path: steam, sddl: NO_READ_UP.dir });
    // The label is then set: labelNoReadUp's script names steam with the folder's NR label.
    const scripts: string[] = [];
    const exec: Exec = async (cmd, args) => {
      if (cmd === 'icacls') return { code: 0, stdout: '', stderr: '' };
      const s = Buffer.from(args[args.length - 1], 'base64').toString('utf16le');
      scripts.push(s);
      const n = (s.match(/\[FfLabel\]::Set\(/g) ?? []).length;
      return { code: 0, stdout: Array.from({ length: n }, (_, i) => `ok ${i}`).join('\r\n'), stderr: '' };
    };
    assert.equal(await labelNoReadUp(t, exec, () => {}, { systemDrive: () => false }), true);
    assert.ok(scripts.some((s) => s.includes(`'${steam}', '${NO_READ_UP.dir}'`)), scripts.join('\n'));
    ensureDaemonOnlyDirs(root); // again at every start: no error on an existing folder
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // N2: steam's secret files by name, with a file's NR label, when they are there; nothing else inside steam.
  const W = 'F:\\ffw';
  const files = new Set([W + '\\steam\\config.json', W + '\\steam\\steamcmd\\config\\config.vdf']);
  const bs = (x: string) => x.replace(/\//g, '\\');
  const stat = (x: string) => {
    const p = bs(x);
    return files.has(p) ? ('file' as const) : p === W + '\\steam' || p === W + '\\daemon' ? ('dir' as const) : undefined;
  };
  const t2 = noReadUpTargets({ root: W, appDir: W + '\\daemon', allowBack: [], stat });
  const inSteam = t2.filter((x) => bs(x.path).startsWith(W + '\\steam\\'));
  assert.deepEqual(inSteam.map((x) => [bs(x.path), x.sddl]).sort(), [...files].map((f) => [f, NO_READ_UP.file]).sort());
  // A file that kept an explicit Low label is not "already so", so it is labelled; one already NR is left alone.
  const vdf = t2.find((x) => bs(x.path).endsWith('config.vdf'))!;
  assert.equal(hasLabel(`${vdf.path} Mandatory Label\\Low Mandatory Level:(NW)`, vdf.sddl), false);
  assert.equal(hasLabel(`${vdf.path} Mandatory Label\\Medium Mandatory Level:(NW,NR)`, vdf.sddl), true);
});

test('w5749: labelNoReadUp with grant false sets the label but never grants, even after a WRITE_OWNER refusal', async () => {
  const calls: { cmd: string; args: string[] }[] = [];
  const exec: Exec = async (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === 'icacls') return { code: 0, stdout: '', stderr: '' };
    return { code: 0, stdout: 'err 0 5\r\n', stderr: '' };
  };
  const said: string[] = [];
  const ok = await labelNoReadUp([{ path: 'C:\\Users\\o\\.ssh', sddl: NO_READ_UP.dir }], exec, (l) => void said.push(l), { account: 'me', systemDrive: () => false, grant: false });
  assert.equal(ok, false);
  assert.ok(!calls.some((c) => c.cmd === 'icacls' && c.args.includes('/grant')), 'no grant on an owner folder');
  assert.equal(calls.filter((c) => c.cmd === 'powershell.exe').length, 1);
});

test('w5749: unlabelNoReadUp takes off only an explicit NR label, with the empty label SACL, and says a failure', async () => {
  const scripts: string[] = [];
  const icacls: Record<string, string> = {
    'C:\\o\\gh': 'C:\\o\\gh Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW,NR)',
    'C:\\o\\.ssh': 'C:\\o\\.ssh Mandatory Label\\Medium Mandatory Level:(I)(OI)(CI)(NW,NR)',
    'C:\\o\\plain': 'C:\\o\\plain BUILTIN\\Users:(RX)',
  };
  const exec: Exec = async (cmd, args) => {
    if (cmd === 'icacls') return { code: 0, stdout: icacls[args[0]] ?? '', stderr: '' };
    scripts.push(Buffer.from(args[args.length - 1], 'base64').toString('utf16le'));
    return { code: 0, stdout: 'ok 0\r\n', stderr: '' };
  };
  assert.deepEqual(await unlabelNoReadUp(Object.keys(icacls), exec, () => {}), ['C:\\o\\gh']);
  assert.equal(scripts.length, 1);
  assert.ok(scripts[0].includes("[FfLabel]::Set('C:\\o\\gh', 'S:')") || scripts[0].includes("'C:\\o\\gh', 'S:'"), scripts[0].slice(-300));
  assert.ok(!scripts[0].includes('.ssh') && !scripts[0].includes('plain'), 'an inherited or absent label is left alone');
  assert.equal(NO_LABEL, 'S:');
  const none: Exec = async () => ({ code: 0, stdout: '', stderr: '' });
  assert.deepEqual(await unlabelNoReadUp(['C:\\o\\plain'], none, () => {}), []);
  const said: string[] = [];
  const bad: Exec = async (cmd, args) => (cmd === 'icacls' ? { code: 0, stdout: icacls[args[0]] ?? '', stderr: '' } : { code: 0, stdout: 'err 0 5\r\n', stderr: '' });
  assert.equal(await unlabelNoReadUp(['C:\\o\\gh'], bad, (l) => void said.push(l)), undefined);
  assert.ok(said.some((l) => l.includes('C:\\o\\gh')));
});

test('w5749: deleteGenericCreds deletes generic entries with CredDeleteW, counts a missing one as done and names a failure', async () => {
  const script = credDeleteScript(['gh:github.com:', "o'k"]);
  assert.match(script, /CredDeleteW\(t, 1, 0\)/);
  assert.ok(script.includes("Del('gh:github.com:')") && script.includes("Del('o''k')"), 'targets are quoted for PowerShell');
  assert.ok(script.includes('1168'));
  const exec: Exec = async () => ({ code: 0, stdout: 'ok 0\r\ngone 1\r\nerr 2 5\r\n', stderr: '' });
  assert.deepEqual(await deleteGenericCreds(['a', 'b', 'c', 'd'], exec), { deleted: ['a'], failed: ['c', 'd'] });
  let ran = false;
  assert.deepEqual(await deleteGenericCreds([], async () => ((ran = true), { code: 0, stdout: '', stderr: '' })), { deleted: [], failed: [] });
  assert.equal(ran, false);
});

test("lowDiskImages names each virtual disk in a Low tools child, never node's, and the warning changes nothing (BEAST's ffu-sniper, w5948)", () => {
  const files: Record<string, string[]> = {
    [path.join(R, 'tools', 'wsl-ffu-sniper')]: ['ext4.vhdx'],
    [path.join(R, 'tools', 'node')]: ['disk.vhdx'],
    [path.join(R, 'tools', 'cargo')]: ['bin', 'notes.vhdx.txt'],
    [path.join(R, 'tools', 'old')]: ['Disk.VHD'],
  };
  const list = (d: string) => files[d] ?? [];
  const children = [
    { name: 'wsl-ffu-sniper', dir: true },
    { name: 'node', dir: true },
    { name: 'cargo', dir: true },
    { name: 'old', dir: true },
    { name: 'git.json', dir: false },
  ];
  assert.deepEqual(lowDiskImages(R, children, list), [path.join(R, 'tools', 'wsl-ffu-sniper', 'ext4.vhdx'), path.join(R, 'tools', 'old', 'Disk.VHD')]);
  assert.deepEqual(lowDiskImages(R, undefined, list), []);
  const w = lowDiskImageWarning(path.join(R, 'tools', 'wsl-ffu-sniper', 'ext4.vhdx'), R);
  assert.match(w, /^WARNING worker integrity: /);
  assert.match(w, /Nothing was changed/);
  assert.ok(w.includes(path.join(R, 'wsl', '<distro>')), w);
  assert.ok(w.includes(path.join(R, 'wsl', '<distro>', 'ext4.vhdx') + ' /setintegritylevel M'), w); // a same-volume move keeps the Low label (w5958)
});

test('w6085: when every name of a copy is held by a copy still running, make says so as a WARNING, naming them, and runs nothing', () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'node.exe');
  fs.writeFileSync(exe, 'the real node');
  const st = fs.statSync(exe);
  const dir = path.join(root, 'tools', 'low');
  fs.mkdirSync(dir, { recursive: true });
  const stem = `node-${st.size}-${Math.floor(st.mtimeMs)}`;
  // Twenty copies an earlier daemon run made, each still running (Windows refuses to remove a running program).
  const names = Array.from({ length: 20 }, (_, n) => path.join(dir, `${stem}${n ? `-${n}` : ''}.exe`));
  for (const p of names) fs.writeFileSync(p, 'the real node');
  const said: string[] = [];
  const busy = icaclsSync({ running: new Set(names) });
  assert.equal(new LowCopies(root, (l) => void said.push(l), busy.exec, 'BEAST\rydin', undefined, nodeRefuses).make(exe), undefined, 'no copy to run');
  const loud = said.filter((l) => /WARNING: no free name for the Low copy/.test(l));
  assert.equal(loud.length, 1, said.join('\n'));
  assert.match(loud[0], /all 20 names are taken/);
  for (const p of names) assert.ok(loud[0].includes(path.basename(p)), `it names ${path.basename(p)}`);
  assert.ok(said.some((l) => /WARNING: could not make a Low copy/.test(l)), said.join('\n'));
  // Once they exit, the next make takes a name.
  const again = new LowCopies(root, () => {}, icaclsSync().exec, 'BEAST\rydin', undefined, nodeRefuses).make(exe);
  assert.ok(again && fs.existsSync(again));
});

test('w6085: a tools/unity-low that cannot be read is said as a WARNING, and one not there yet is not', async () => {
  const root = tmpDir('lowunity-');
  const said: string[] = [];
  const denied = () => {
    throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' });
  };
  await lowUnityJunctions(root, [], async () => ({ code: 1, stdout: '', stderr: 'no' }), (l) => void said.push(l), denied);
  assert.equal(said.filter((l) => /WARNING: could not read .*unity-low to sweep it/.test(l)).length, 1, said.join('\n'));
  said.length = 0;
  const missing = () => {
    throw Object.assign(new Error('ENOENT: no such file or directory, scandir'), { code: 'ENOENT' });
  };
  await lowUnityJunctions(root, [], async () => ({ code: 1, stdout: '', stderr: 'no' }), (l) => void said.push(l), missing);
  assert.deepEqual(said, []);
});

// w5959: BEAST's layout before w6010's move, as w5870's worker measured it: F:\ffw\tools held cargo, git, node, low, shims
// and wsl-ffu-sniper, whose ext4.vhdx (the ffu-sniper WSL distro's disk, ~18 GB) was Low on its own child folder.
const SNIPER = { name: 'wsl-ffu-sniper', dir: true };
const BEAST_TOOLS = [{ name: 'cargo', dir: true }, { name: 'git', dir: true }, { name: 'node', dir: true }, { name: 'low', dir: true }, { name: 'shims', dir: true }, SNIPER, { name: 'git.json', dir: false }];
const sniperDisk = path.join(R, 'tools', 'wsl-ffu-sniper', 'ext4.vhdx');
const beastList = (d: string) => (d === path.join(R, 'tools', 'wsl-ffu-sniper') ? ['ext4.vhdx'] : d === path.join(R, 'tools', 'low') ? ['old.vhdx'] : []);
const beastTargets = (keep?: { children: string[]; disks: string[] }) =>
  lowTargets({ root: R, appDir: path.join(R, 'daemon'), children: [{ name: 'tools', dir: true }, { name: 'sandboxes', dir: true }], toolsChildren: BEAST_TOOLS, toolsKeepMedium: keep, exists: () => false });

test("w5959: toolsDiskLock warn (the default) keeps w5948's warning and labels ffu-sniper's tools child Low as before", () => {
  const disks = lowDiskImages(R, BEAST_TOOLS, beastList);
  assert.deepEqual(disks, [sniperDisk], 'tools/low is the daemon\'s own (MEDIUM_TOOLS), never named');
  for (const mode of [undefined, 'warn'] as const) {
    const plan = toolsDiskPlan(R, disks, mode);
    assert.deepEqual(plan.keep, { children: [], disks: [] }, String(mode));
    assert.equal(plan.lines.length, 1);
    assert.match(plan.lines[0], /^WARNING worker integrity: the virtual disk .*Nothing was changed/);
    assert.ok(plan.lines[0].includes('"toolsDiskLock": "on"'), plan.lines[0]);
    const t = beastTargets(plan.keep);
    assert.ok(t.dirs.includes(path.join(R, 'tools', 'wsl-ffu-sniper')), 'still Low');
    assert.ok(!t.medium.includes(sniperDisk));
  }
  // The same targets as a daemon that predates the switch computes.
  assert.deepEqual(beastTargets(toolsDiskPlan(R, disks, 'warn').keep), beastTargets(undefined));
});

test("w5959: toolsDiskLock on keeps ffu-sniper's tools child Medium, its disk after it, and every other child as it was", () => {
  const plan = toolsDiskPlan(R, lowDiskImages(R, BEAST_TOOLS, beastList), 'on');
  assert.deepEqual(plan.keep, { children: ['wsl-ffu-sniper'], disks: [sniperDisk] });
  assert.equal(plan.lines.length, 1);
  assert.match(plan.lines[0], /^WARNING worker integrity: kept .*wsl-ffu-sniper Medium \(daemon.json "toolsDiskLock": "on", w5959\)/);
  assert.match(plan.lines[0], /Workers can no longer write anything in/);
  assert.match(plan.lines[0], /machine_update tools_disk_lock warn/, 'the line names the way back');
  const t = beastTargets(plan.keep);
  const tools = path.join(R, 'tools');
  assert.deepEqual(t.dirs.filter((d) => d.startsWith(tools)).sort(), [path.join(tools, 'cargo'), path.join(tools, 'git')]);
  const m = t.medium.filter((d) => d.startsWith(tools));
  assert.deepEqual(m, [tools, ...MEDIUM_TOOLS.map((c) => path.join(tools, c)), path.join(tools, 'shims'), path.join(tools, 'wsl-ffu-sniper'), sniperDisk], 'tools first, the child after it, the disk last');
  // A disk lowDiskImages did not place in a kept child (a stale plan) is never labelled.
  assert.ok(!beastTargets({ children: [], disks: [sniperDisk] }).medium.includes(sniperDisk));
  // Two disks in one child are one line, one kept child.
  const two = toolsDiskPlan(R, [sniperDisk, path.join(R, 'tools', 'wsl-ffu-sniper', 'swap.vhdx')], 'on');
  assert.deepEqual(two.keep.children, ['wsl-ffu-sniper']);
  assert.equal(two.lines.length, 1);
  // No disk: nothing kept, nothing said.
  assert.deepEqual(toolsDiskPlan(R, [], 'on'), { keep: { children: [], disks: [] }, lines: [] });
});

test('w5959: labelLow raises the kept child and a disk Low on its own (a file label), and warn labels the child Low again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'low-disk-'));
  const tools = path.join(dir, 'tools');
  const cargo = path.join(tools, 'cargo');
  const sniper = path.join(tools, 'wsl-ffu-sniper');
  const disk = path.join(sniper, 'ext4.vhdx');
  for (const d of [cargo, sniper]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(disk, '');
  // After w5717's rollout: tools Medium, each child Low on its own; the disk Low on its own too (the worst case).
  const label = new Map<string, string>([
    [tools, 'Mandatory Label\\Medium Mandatory Level:(OI)(CI)(NW)'],
    [cargo, 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)'],
    [sniper, 'Mandatory Label\\Low Mandatory Level:(OI)(CI)(NW)'],
    [disk, 'Mandatory Label\\Low Mandatory Level:(NW)'],
  ]);
  const calls: string[][] = [];
  const exec: Exec = async (_c, args) => {
    calls.push(args);
    if (args.length === 1) return { code: 0, stdout: `${args[0]} ${label.get(args[0]) ?? ''}`, stderr: '' };
    const lvl = args[2].endsWith('low') ? 'Low' : 'Medium';
    label.set(args[0], `Mandatory Label\\${lvl} Mandatory Level:${args[2].startsWith('(OI)') ? '(OI)(CI)' : ''}(NW)`);
    return { code: 0, stdout: '', stderr: '' };
  };
  const said: string[] = [];
  assert.equal(await labelLow({ dirs: [cargo], files: [], medium: [tools, sniper, disk] }, exec, (l) => void said.push(l)), true);
  const sets = () => calls.filter((c) => c.length > 1).map((c) => `${path.basename(c[0])} ${c[2]}`);
  assert.deepEqual(sets(), ['wsl-ffu-sniper (OI)(CI)medium', 'ext4.vhdx medium'], 'the child a folder label, the disk a file label; cargo and tools untouched');
  assert.ok(said.includes(`worker integrity: kept ${sniper} Medium`), said.join('\n'));
  // The way back (toolsDiskLock warn): the child is a Low target again, right inside the Medium tools.
  calls.length = 0;
  assert.equal(await labelLow({ dirs: [cargo, sniper], files: [], medium: [tools] }, exec, () => {}), true);
  assert.deepEqual(sets(), ['wsl-ffu-sniper (OI)(CI)low']);
  assert.match(label.get(sniper)!, /Low/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w6417: the daemon makes Low copies on Windows with workerIntegrity low and a root, and nowhere else', async () => {
  const { lowCopiesWanted } = await import('../machine/lowIntegrity.ts');
  assert.equal(lowCopiesWanted({ workerIntegrity: 'low', root: 'V:\ffw' }, 'win32'), true);
  assert.equal(lowCopiesWanted({ workerIntegrity: 'low' }, 'win32'), false, 'no worker root');
  assert.equal(lowCopiesWanted({ root: 'V:\ffw' }, 'win32'), false, 'the fence is off');
  assert.equal(lowCopiesWanted({ workerIntegrity: 'low', root: '/ffw' }, 'linux'), false);
  assert.equal(lowCopiesWanted({ workerIntegrity: 'low', root: '/ffw' }, 'darwin'), false);
});

test('w6417: after a restart and a node reinstall, the new daemon run makes its node copy at the first ask', () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'node.exe');
  fs.writeFileSync(exe, 'node v22');
  const old = new LowCopies(root, () => {}, icaclsSync().exec, 'LOTH2800\loth').make(exe)!;
  // The update job reinstalls node (new bytes, new size and mtime) and the daemon restarts: a new LowCopies, nothing labelled
  // by this run yet. Its first ask (a players broker install, a slot cache tick) gets a copy of the new node.
  fs.writeFileSync(exe, 'node v24, reinstalled');
  fs.utimesSync(exe, new Date(), new Date(Date.now() + 60_000));
  const said: string[] = [];
  const copy = new LowCopies(root, (l) => void said.push(l), icaclsSync().exec, 'LOTH2800\loth').make(exe);
  assert.ok(copy, said.join('\n'));
  assert.notEqual(copy, old);
  assert.equal(fs.readFileSync(copy!, 'utf8'), 'node v24, reinstalled');
  assert.deepEqual(fs.readdirSync(path.dirname(copy!)), [path.basename(copy!)], "the earlier run's copy is removed");
});

test('w6417: the daemon makes its LowCopies at the first ask, never only after the start\'s labelling', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'machine', 'daemon.ts'), 'utf8');
  // LothDesktop, 2026-11-27: lowSetup labelled the shared-lock folders from 13:55 to past 14:25 UTC, and LowCopies was made
  // only after that, so every Low node copy asked for meanwhile was refused with "no Low node copy".
  const sets = [...src.matchAll(/this\.lowCopies\s*(\?\?=|=(?!=))/g)];
  assert.equal(sets.length, 1, 'LowCopies is made in one place, lowCopiesNow');
  const now = src.indexOf('private lowCopiesNow()');
  assert.ok(now >= 0 && sets[0].index! > now && sets[0].index! < src.indexOf('\n  }', now), 'and that place is lowCopiesNow');
  for (const m of ['private lowMake(', 'private lowCheck(']) {
    const at = src.indexOf(m);
    assert.ok(at >= 0, m);
    assert.match(src.slice(at, src.indexOf('\n  }', at)), /this\.lowCopiesNow\(\)/, `${m} goes through lowCopiesNow`);
  }
});

test('w6479: makeAsync runs the same programs in the same order as make, and makes the same copy', async () => {
  for (const o of [{}, { lockFails: true }, { readOnlyFails: true, lockFails: true }]) {
    const run = async (useAsync: boolean) => {
      const root = tmpDir('lowcopy-');
      const exe = path.join(root, 'claude.exe');
      fs.writeFileSync(exe, 'v1');
      fs.utimesSync(exe, 1_700_000_000, 1_700_000_000);
      // an earlier run's copy at the first name, and a stray beside it: both go
      const dir = path.join(root, 'tools', 'low');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'claude-2-1700000000000.exe'), 'v1');
      fs.writeFileSync(path.join(dir, 'planted.dll'), 'x');
      const f = icaclsSync(o);
      const said: string[] = [];
      const copies = new LowCopies(root, (l) => void said.push(l), f.exec, 'BEAST\\rydin');
      const copy = useAsync ? await copies.makeAsync(exe) : copies.make(exe);
      const rel = (s: string) => s.split(root).join('<root>');
      return { copy: copy && rel(copy), calls: f.calls.map((c) => c.map((x, i) => rel(c[i - 1] === '-EncodedCommand' ? Buffer.from(x, 'base64').toString('utf16le') : x))), said: said.map(rel), files: fs.readdirSync(dir).sort(), checked: copy ? copies.check(copy) === copy : undefined };
    };
    assert.deepEqual(await run(true), await run(false), JSON.stringify(o));
  }
});

test('w6479: a make while a makeAsync waits on its lock neither takes its name nor removes its .part, and both copies stay', async () => {
  const root = tmpDir('lowcopy-');
  const exe = path.join(root, 'node.exe');
  fs.writeFileSync(exe, 'node');
  const f = icaclsSync();
  let reached!: () => void;
  const atLock = new Promise<void>((r) => (reached = r));
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const execAsync = async (cmd: string, args: string[]) => {
    if (cmd === 'powershell.exe' && Buffer.from(args[args.length - 1], 'base64').toString('utf16le').includes('[FfLock]::Set(')) {
      reached();
      await gate;
    }
    return f.exec(cmd, args);
  };
  const copies = new LowCopies(root, () => {}, f.exec, 'BEAST\\rydin', undefined, undefined, execAsync);
  const pending = copies.makeAsync(exe);
  await atLock;
  const meanwhile = copies.make(exe)!;
  release();
  const made = (await pending)!;
  assert.ok(made && meanwhile && made !== meanwhile, 'two names');
  assert.ok(fs.existsSync(made) && fs.existsSync(meanwhile), 'neither removed the other');
  assert.equal(copies.check(made), made);
  assert.equal(copies.check(meanwhile), meanwhile);
  assert.ok(!fs.readdirSync(path.dirname(made)).some((n) => n.endsWith('.part')), 'no .part left');
});

test('w6479: probeFenceAsync answers as probeFence does, from the spawn thread', async () => {
  for (const argv of [[process.execPath, '-e', '0'], [process.execPath, '-e', 'process.stderr.write("no\\n"); process.exit(3)'], [path.join(os.tmpdir(), 'ff-no-such-program.exe')], []]) {
    const a = await probeFenceAsync(argv);
    const s = probeFence(argv);
    assert.equal(a.ok, s.ok, argv.join(' '));
    if (argv.length === 2 || /exit\(3\)/.test(argv.join(' '))) assert.equal(a.why, s.why);
    if (!a.ok) assert.ok(a.why, 'says why');
  }
  const ended = await probeFenceAsync([process.execPath, '-e', 'setTimeout(() => {}, 60_000)'], { timeoutMs: 300 });
  assert.equal(ended.ok, false);
});

test('w6479: probeTranscriptLockAsync answers what probeTranscriptLock does', async () => {
  const projects = tmpDir('lockprobe-');
  fs.mkdirSync(path.join(projects, 'p1'));
  fs.writeFileSync(path.join(projects, 'p1', 'a.jsonl'), '');
  assert.equal(await probeTranscriptLockAsync(process.execPath, projects), probeTranscriptLock(process.execPath, projects));
  assert.match(await probeTranscriptLockAsync(path.join(projects, 'missing.exe'), projects), /^probe failed: /);
});

test('w11516: lockCopyScript self-grants WRITE_OWNER while Medium on ERROR_ACCESS_DENIED (5) and place grants Full on tools/low', () => {
  const s = lockCopyScript("F:\\ff-wingman\\tools\\low\\claude-1-2.exe.part");
  assert.match(s, /SetNamedSecurityInfoW\(path, 1, 0x80000004,/);
  assert.ok(s.includes('if ($r -eq 5 -and [FfLock]::Grant('), s);
  assert.ok(s.includes('D:P(A;;FA;;;$sid)(A;;FA;;;SY)(A;;FA;;;BA)'), s);
  assert.ok(s.includes("if ($g) { 'granted' }"), s);

  // One-call lock succeeds after self-grant: place grants Full on tools/low for future WRITE_OWNER + FILE_DELETE_CHILD.
  const root = tmpDir('lowcopy-w11516-');
  try {
    const exe = path.join(root, 'claude.exe');
    fs.writeFileSync(exe, 'v1');
    const base = icaclsSync();
    const granted: string[][] = [];
    const exec: ExecSync = (cmd, args) => {
      if (cmd === 'powershell.exe') {
        const r = base.exec(cmd, args);
        return { ...r, stdout: 'ok\r\ngranted\r\n' };
      }
      if (cmd === 'icacls' && args[1] === '/grant') {
        granted.push(args);
        return { code: 0, stdout: '', stderr: '' };
      }
      return base.exec(cmd, args);
    };
    const said: string[] = [];
    const copy = new LowCopies(root, (l) => void said.push(l), exec, 'BEAST\\rydin').make(exe);
    assert.ok(copy);
    assert.deepEqual(granted, [[path.join(root, 'tools', 'low'), '/grant', 'BEAST\\rydin:(OI)(CI)F']]);
    // w11516: dir Full grant must happen BEFORE renameSync (when .part still exists and copy does not yet exist).
    assert.ok(!said.some((l) => /WARNING/.test(l)), said.join('\n'));
    assert.ok(said.some((l) => /gave BEAST\\rydin Full on .*tools[\\/]low.*FILE_DELETE_CHILD/.test(l)), said.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w11516: folderCheck grants Full on tools/low before sweep/rename, and place grants Full before renameSync', () => {
  // hasAccountDirFull accepts combined or split (F) + (OI) ACEs and rejects Missing, (M), (IO)-only, or (N).
  assert.equal(hasAccountDirFull('F:\\ffw\\tools\\low BEAST\\rydin:(I)(OI)(CI)(F)\n', 'BEAST\\rydin'), true);
  assert.equal(hasAccountDirFull('F:\\ffw\\tools\\low BEAST\\rydin:(I)(F)\n                 BEAST\\rydin:(I)(OI)(CI)(IO)(F)\n', 'BEAST\\rydin'), true);
  assert.equal(hasAccountDirFull('F:\\ff-wingman\\tools\\low BUILTIN\\Administrators:(I)(OI)(CI)(F)\n                        NT AUTHORITY\\Authenticated Users:(I)(M)\n', 'BEAST\\rydin'), false);
  assert.equal(hasAccountDirFull('F:\\ff-wingman\\tools\\low BEAST\\rydin:(OI)(CI)(M)\n', 'BEAST\\rydin'), false);
  assert.equal(hasAccountDirFull('F:\\ff-wingman\\tools\\low BEAST\\rydin:(OI)(CI)(IO)(F)\n', 'BEAST\\rydin'), false);
  assert.equal(hasAccountDirFull('F:\\ff-wingman\\tools\\low BEAST\\rydin:(F)\n', 'BEAST\\rydin'), false);

  // folderCheck grants Full on tools/low BEFORE sweep removes a stranded `.part` file.
  const root = tmpDir('lowcopy-w11516-dir-');
  try {
    const exe = path.join(root, 'claude.exe');
    fs.writeFileSync(exe, 'v1');
    const dir = path.join(root, 'tools', 'low');
    fs.mkdirSync(dir, { recursive: true });
    const strayPart = path.join(dir, 'claude-1-2.exe.part');
    fs.writeFileSync(strayPart, 'stranded');
    const base = icaclsSync({ dirLacksFull: true });
    let partExistedAtGrant = false;
    const exec: ExecSync = (cmd, args) => {
      if (cmd === 'icacls' && args[1] === '/grant' && args[0] === dir) partExistedAtGrant = fs.existsSync(strayPart);
      return base.exec(cmd, args);
    };
    const said: string[] = [];
    const copy = new LowCopies(root, (l) => void said.push(l), exec, 'BEAST\\rydin').make(exe);
    assert.ok(copy, said.join('\n'));
    assert.equal(partExistedAtGrant, true, 'tools/low got Full before sweep removed the stranded .part');
    assert.equal(fs.existsSync(strayPart), false, 'stranded .part was removed after tools/low got Full');
    assert.equal(base.events.filter((e) => e === `/grant ${dir}`).length, 1, 'granted once');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  // When place's lockCopyScript self-grants, tools/low gets Full BEFORE fs.renameSync(part, copy).
  const root2 = tmpDir('lowcopy-w11516-order-');
  try {
    const exe = path.join(root2, 'claude.exe');
    fs.writeFileSync(exe, 'v2');
    const dir = path.join(root2, 'tools', 'low');
    const base = icaclsSync();
    let partExistedAtGrant = false;
    let copyExistedAtGrant = false;
    const exec: ExecSync = (cmd, args) => {
      if (cmd === 'powershell.exe') return { ...base.exec(cmd, args), stdout: 'ok\r\ngranted\r\n' };
      if (cmd === 'icacls' && args[1] === '/grant' && args[0] === dir) {
        const names = fs.readdirSync(dir);
        partExistedAtGrant = names.some((n) => n.endsWith('.part'));
        copyExistedAtGrant = names.some((n) => n.endsWith('.exe'));
        return { code: 0, stdout: '', stderr: '' };
      }
      return base.exec(cmd, args);
    };
    const copy = new LowCopies(root2, () => {}, exec, 'BEAST\\rydin').make(exe);
    assert.ok(copy);
    assert.equal(partExistedAtGrant, true, '.part still existed when tools/low was granted Full');
    assert.equal(copyExistedAtGrant, false, 'copy was not renamed yet when tools/low was granted Full');
  } finally {
    fs.rmSync(root2, { recursive: true, force: true });
  }
});

test('w11516: fallback icacls grants Full on copy and tools/low when /setintegritylevel returns Access is denied, and logs err 5 over CLIXML', () => {
  const root = tmpDir('lowcopy-w11516-fb-');
  try {
    const exe = path.join(root, 'node.exe');
    fs.writeFileSync(exe, 'node-bytes');
    const base = icaclsSync();
    const fullCopies = new Set<string>();
    const dirGrants: string[][] = [];
    const exec: ExecSync = (cmd, args) => {
      if (cmd === 'powershell.exe') {
        return { code: 0, stdout: 'err 5\r\n', stderr: '#< CLIXML\r\n<Objs><AV>Preparing modules for first use.</AV></Objs>' };
      }
      if (cmd === 'icacls' && args[1] === '/setintegritylevel') {
        if (!fullCopies.has(args[0])) return { code: 5, stdout: '', stderr: `${args[0]}: Access is denied.` };
        return base.exec(cmd, args);
      }
      if (cmd === 'icacls' && args[1] === '/grant') {
        if (args[2] === 'BEAST\\rydin:F') fullCopies.add(args[0]);
        else dirGrants.push(args);
        return { code: 0, stdout: '', stderr: '' };
      }
      return base.exec(cmd, args);
    };
    const said: string[] = [];
    const copy = new LowCopies(root, (l) => void said.push(l), exec, 'BEAST\\rydin').make(exe);
    assert.ok(copy, said.join('\n'));
    assert.ok(fullCopies.has(copy!), 'copy was granted Full before retrying /setintegritylevel');
    assert.deepEqual(dirGrants, [[path.join(root, 'tools', 'low'), '/grant', 'BEAST\\rydin:(OI)(CI)F']]);
    assert.ok(said.some((l) => /could not lock the Low copy .* in one call \(err 5\)/.test(l)), said.join('\n'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
