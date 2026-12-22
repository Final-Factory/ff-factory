import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

type PlatformPath = typeof path.posix;
import { EVIDENCE_REFRESH_COOLDOWN_MS, EVIDENCE_REFRESH_OP, evidenceGated, evidenceRefreshRpcHandler, installPythonShim, isSharedWorkerClaudeDir, repointPythonShim, repointPythonShims, rpcRefreshEvidenceSync, trustedGh, updateEvidencePlugin, useDaemonGh, evidencePython, evidenceVerdict, fetchHudData, findPrEvidence, portalPrEvidence, type GitRun } from '../machine/evidenceGate.ts';
import { DaemonRpc, makeToken, RPC_ENV, TOKEN_ENV } from '../machine/daemonRpc.ts';
import crypto from 'node:crypto';
import { prMain, type PrDeps, type Ran } from '../machine/prFlow.ts';
import { ghMerge } from './blockerWatch.ts';
import { checkShell, type EvidenceResolver } from './guard.ts';
import { tmpDir } from './testTmp.ts';

/**
 * w3088: no merge path skips the game repo's Evidence check. #3180 (w3080, the rejoin census fix) merged on green CI with its
 * section failing: the worker ran `pr_evidence.py --pr 3180` without --repo (a usage error, exit 2), and `ff-pr merge` in the
 * same command merged. Now `ff-pr merge`, the merge-on-green pilot (ghMerge) and a raw `gh pr merge` in the guard each run
 * `pr_evidence.py --repo <repo> --pr <n>` and refuse on anything but exit 0, naming the failing lines.
 *
 * The outputs below are what ff-agents 1.34.12's pr_evidence.py printed on BEAST, 2026-11-04: FAIL_3180 for #3180's body as
 * it merged (its edit history, 15:32Z: the `PAIR_RESULT` basis, `Determinism audit: PAIR_AUDIT`, no 'Not verified:' line;
 * the body itself is the plugin repo's fixture pr-3180-rejoin-ghost.md), PASS for its fixed body, USAGE for `--pr 3180`.
 */

const FAIL_3180 = `evidence-gate: FAIL (pr_evidence.py, ff-agents 1.34.12, the evidence-gate skill)
- 'A rejoin with a queued ghost no longer forks': the basis starts with MEASURED or SOURCED in capitals and a colon, then says how or where ('MEASURED: ui_layout.py check at 1280x720'), not 'PAIR_RESULT'
- no 'Not verified:' line: name what you could not check, or write 'nothing'
- 'Determinism audit' does not give the number of heartbeats compared
`;
const PASS = 'evidence-gate: PASS (pr_evidence.py, ff-agents 1.34.12, the evidence-gate skill)\n';
const UNCOVERED = 'PASS: no game code or assets changed, so no Evidence section is needed\n';
const USAGE = `usage: pr_evidence.py [-h] [--repo REPO] [--pr PR] [--comment]
                      [--body-file BODY_FILE] [--files-file FILES_FILE]
pr_evidence.py: error: give --repo and --pr, or --body-file, or --audit
`;

const SHA = 'a'.repeat(40);
const GAME = 'https://github.com/Final-Factory/FinalFactory/pull/3180';

function fake(url: string, evidence: Ran | undefined, script: string | null = 'pe.py'): PrDeps & { ran: string[]; said: string } {
  const ran: string[] = [];
  const d = {
    ran,
    said: '',
    run: (cmd: string, args: string[]): Ran => {
      const line = [cmd, ...args].join(' ');
      ran.push(line);
      if (line.startsWith('gh pr view')) return { code: 0, out: JSON.stringify({ number: Number(url.split('/').pop()), url, headRefOid: SHA, mergeable: 'MERGEABLE', state: 'OPEN', baseRefName: 'master' }), err: '' };
      if (line.startsWith('gh run list')) return { code: 0, out: JSON.stringify([{ databaseId: 1, workflowName: 'Test in editmode', status: 'completed', conclusion: 'success' }]), err: '' };
      if (cmd === 'py') return evidence ?? { code: 0, out: PASS, err: '' };
      return { code: 0, out: '', err: '' };
    },
    write: (s: string) => void (d.said += s),
    sleep: () => {},
    evidenceScript: () => script ?? undefined,
    python: 'py',
  };
  return d;
}
const merged = (d: { ran: string[] }) => d.ran.some((l) => l.startsWith('gh pr merge'));

test("w3088: ff-pr merge refuses #3180's old body on green CI, naming each failing line", () => {
  const d = fake(GAME, { code: 1, out: FAIL_3180, err: '' });
  assert.equal(prMain(['merge', '--pr', '3180'], d), 1);
  assert.ok(d.ran.includes('py pe.py --repo Final-Factory/FinalFactory --pr 3180'), 'run with --repo and --pr, always both');
  assert.equal(merged(d), false, 'not merged');
  assert.match(d.said, /not merged: .*pull\/3180: the Evidence check refused it \(pr_evidence\.py --repo Final-Factory\/FinalFactory --pr 3180, exit 1\)/);
  assert.match(d.said, /not 'PAIR_RESULT'/);
  assert.match(d.said, /no 'Not verified:' line/);
  assert.match(d.said, /'Determinism audit' does not give the number of heartbeats compared/);
  assert.doesNotMatch(d.said, /evidence-gate: FAIL/, 'the reasons, not the header');
});

test('w3088: ff-pr merge merges a passing body, and a PR the script does not cover', () => {
  for (const out of [PASS, UNCOVERED]) {
    const d = fake(GAME, { code: 0, out, err: '' });
    assert.equal(prMain(['merge', '--pr', '3180'], d), 0, out);
    assert.ok(merged(d), out);
    assert.ok(d.ran.findIndex((l) => l.startsWith('py ')) < d.ran.findIndex((l) => l.startsWith('gh pr merge')), 'checked before the merge');
    assert.match(d.said, /Evidence: .*PASS/);
  }
});

test('w3088: a usage error, a gh failure, no python or no script is a refusal', () => {
  const usage = fake(GAME, { code: 2, out: '', err: USAGE });
  assert.equal(prMain(['merge', '--pr', '3180'], usage), 1);
  assert.equal(merged(usage), false);
  assert.match(usage.said, /usage error, exit 2/);
  assert.match(usage.said, /error: give --repo and --pr/);
  const gh = fake(GAME, { code: 1, out: '', err: 'pr_evidence: gh pr view 3180 failed: HTTP 502' });
  assert.equal(prMain(['merge', '--pr', '3180'], gh), 1);
  assert.match(gh.said, /HTTP 502/);
  const nopy = fake(GAME, { code: 127, out: '', err: 'spawnSync py ENOENT' });
  assert.equal(prMain(['merge', '--pr', '3180'], nopy), 1);
  assert.match(nopy.said, /could not run.*ENOENT/s);
  const none = fake(GAME, undefined, null);
  assert.equal(prMain(['merge', '--pr', '3180'], none), 1);
  assert.equal(merged(none), false);
  assert.match(none.said, /no pr_evidence\.py found/);
});

test('w3088: other repositories merge with no Evidence check', () => {
  const d = fake('https://github.com/Final-Factory/ff-factory/pull/7', { code: 1, out: FAIL_3180, err: '' });
  assert.equal(prMain(['merge', '--pr', '7'], d), 0);
  assert.ok(merged(d));
  assert.equal(d.ran.some((l) => l.startsWith('py ')), false);
  assert.equal(evidenceGated('final-factory/FINALFACTORY'), true);
  assert.equal(evidenceGated('Final-Factory/ffu'), true, 'ffu since w3098');
  assert.equal(evidenceGated('Final-Factory/final-factory-agents'), false);
});

/**
 * w3098: what ff-agents 1.34.15's pr_evidence.py printed on BEAST, 2026-11-04, for ffu #222 (R.S1, the dark-mode sky made by
 * `ffu-bake darksky`) with its 'Reference capture:' and 'Art language:' lines taken out (the plugin repo's fixture
 * ffu-222-dark-sky.md and .files; its body as merged passes).
 */
const FAIL_FFU_222 = `evidence-gate: FAIL (pr_evidence.py, ff-agents 1.34.15, the evidence-gate skill)
- art changed (crates/ffu-bake/src/darksky.rs, crates/ffu-bake/src/lib.rs, crates/ffu-bake/src/main.rs) and no 'Reference capture:' line: name the still or clip of the reference as a player sees it in the built game (its lighting, bloom, camera and placement), not its texture or model file or the source pack (checklists/visual.md 5o; Ben, w2895: "it doenst look right")
- no 'Art language:' line: say the two solid main colours and the one bright, bloomy HDR accent, and how they read on screen beside the game's own art (checklists/visual.md 5c; Ben, w2895: "they need to match my art style")
`;
const FFU = 'https://github.com/Final-Factory/ffu/pull/222';

test('w3098: ff-pr merge refuses an ffu art PR without its Reference capture and Art language lines, and merges it with them', () => {
  const bare = fake(FFU, { code: 1, out: FAIL_FFU_222, err: '' });
  assert.equal(prMain(['merge', '--pr', '222'], bare), 1);
  assert.ok(bare.ran.includes('py pe.py --repo Final-Factory/ffu --pr 222'));
  assert.equal(merged(bare), false);
  assert.match(bare.said, /not merged: .*ffu\/pull\/222/);
  assert.match(bare.said, /no 'Reference capture:' line/);
  assert.match(bare.said, /no 'Art language:' line/);
  const good = fake(FFU, { code: 0, out: PASS, err: '' });
  assert.equal(prMain(['merge', '--pr', '222'], good), 0);
  assert.ok(merged(good));
  const docs = fake('https://github.com/Final-Factory/ffu/pull/208', { code: 0, out: UNCOVERED, err: '' });
  assert.equal(prMain(['merge', '--pr', '208'], docs), 0, 'a docs-only ffu PR passes the script and merges');
  assert.ok(merged(docs));
});

test('w3088: evidenceVerdict passes exit 0 only; a FAIL names its reasons without the notes', () => {
  assert.deepEqual(evidenceVerdict(0, PASS, ''), { ok: true, lines: [PASS.trim()] });
  const v = evidenceVerdict(1, `${FAIL_3180}- note: could not ask GitHub for the released ff-agents version\n`, '');
  assert.equal(v.ok, false);
  assert.equal(v.lines.length, 3);
  assert.ok(v.lines.every((l) => l.startsWith('- ') && !l.startsWith('- note:')));
  assert.deepEqual(evidenceVerdict(2, '', USAGE).lines.slice(-1), ['pr_evidence.py: error: give --repo and --pr, or --body-file, or --audit']);
  assert.equal(evidenceVerdict(1, PASS, '').ok, false, 'the exit decides, not the text');
});

/** w3190: what gh answers the game repo's HUD pins fetch with (fetchHudData): the base branch, then each file's text. */
const PINS = '{"pins":[{"name":"Station Info","element":"StationInfo"}]}';
const ghSays = (args: string[]) => (args.includes('baseRefName') ? '{"baseRefName":"master"}' : args[0] === 'api' ? PINS : '');
const notHud = (c: string[]) => !(c[0] === 'gh' && (c.includes('baseRefName') || c[1] === 'api'));

test('w3088: the merge-on-green pilot refuses what the Evidence check fails, and merges what it passes', async () => {
  const runner = (evidence: { code: number; stdout: string; stderr: string }, calls: string[][]) => async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    return (cmd === 'gh' ? { code: 0, stdout: ghSays(args), stderr: '' } : evidence) as never;
  };
  const failed: string[][] = [];
  await assert.rejects(
    ghMerge('Final-Factory/FinalFactory#3180', SHA, runner({ code: 1, stdout: FAIL_3180, stderr: '' }, failed), () => 'pe.py'),
    (e: Error) => /not merged: the Evidence check refused it/.test(e.message) && /PAIR_RESULT/.test(e.message) && /no 'Not verified:' line/.test(e.message),
  );
  assert.deepEqual(failed.filter(notHud), [[evidencePython(), 'pe.py', '--repo', 'Final-Factory/FinalFactory', '--pr', '3180']], 'never merged');
  const usage: string[][] = [];
  await assert.rejects(ghMerge('Final-Factory/FinalFactory#3180', SHA, runner({ code: 2, stdout: '', stderr: USAGE }, usage), () => 'pe.py'), /usage error, exit 2/);
  assert.equal(usage.some((c) => c[2] === 'merge'), false);
  const none: string[][] = [];
  await assert.rejects(ghMerge('Final-Factory/FinalFactory#3180', SHA, runner({ code: 0, stdout: PASS, stderr: '' }, none), () => undefined), /no pr_evidence\.py found/);
  assert.deepEqual(none, []);
  const passed: string[][] = [];
  await ghMerge('Final-Factory/FinalFactory#3180', SHA, runner({ code: 0, stdout: PASS, stderr: '' }, passed), () => 'pe.py');
  assert.deepEqual(passed.at(-1), ['gh', 'pr', 'merge', '3180', '-R', 'Final-Factory/FinalFactory', '--merge', '--match-head-commit', SHA]);
  // w3098: ffu is checked too; another repository is not.
  const ffu: string[][] = [];
  await assert.rejects(ghMerge('Final-Factory/ffu#222', SHA, runner({ code: 1, stdout: FAIL_FFU_222, stderr: '' }, ffu), () => 'pe.py'), /no 'Art language:' line/);
  assert.deepEqual(ffu, [[evidencePython(), 'pe.py', '--repo', 'Final-Factory/ffu', '--pr', '222']], 'ffu: never merged');
  const ffuPass: string[][] = [];
  await ghMerge('Final-Factory/ffu#222', SHA, runner({ code: 0, stdout: PASS, stderr: '' }, ffuPass), () => 'pe.py');
  assert.deepEqual(ffuPass.at(-1), ['gh', 'pr', 'merge', '222', '-R', 'Final-Factory/ffu', '--merge', '--match-head-commit', SHA]);
  const other: string[][] = [];
  await ghMerge('Final-Factory/final-factory-agents#572', SHA, runner({ code: 1, stdout: FAIL_3180, stderr: '' }, other), () => undefined);
  assert.equal(other.length, 1, 'final-factory-agents: no Evidence check');
});

test('w3088: a raw gh pr merge (or the API merge) of a game repo PR is refused when its Evidence check refuses it', () => {
  const remotes = (dir: string) => (dir.replace(/\\/g, '/').toLowerCase() === 'c:/ffsb/sb1' ? new Map([['origin', 'https://github.com/Final-Factory/FinalFactory.git']]) : new Map([['origin', 'https://github.com/Final-Factory/ff-factory.git']]));
  const asked: (string | undefined)[] = [];
  const evidence: EvidenceResolver = (pr) => (asked.push(pr), pr === '3180' ? 'Not merged: the Evidence check refused it (pr_evidence.py --repo Final-Factory/FinalFactory --pr 3180, exit 1): - no \'Not verified:\' line' : undefined);
  const ctx = { cwd: 'C:/ffsb/sb1', gameRepos: ['https://github.com/Final-Factory/FinalFactory.git'], remotes, prBase: () => 'master', evidence };
  assert.match(checkShell('gh pr merge 3180 --merge', ctx) ?? '', /Evidence check refused it.*no 'Not verified:' line/);
  assert.match(checkShell('gh api -X PUT repos/Final-Factory/FinalFactory/pulls/3180/merge', ctx) ?? '', /Evidence check refused it/);
  assert.equal(checkShell('gh pr merge 3181 --merge', ctx), undefined, 'a passing PR merges');
  assert.equal(checkShell('gh pr view 3180', ctx), undefined, 'only a merge is checked');
  assert.equal(checkShell('cd C:/tmp/tools && gh pr merge 3180 --merge', ctx), undefined, 'another repo is not checked');
  assert.deepEqual(asked, ['3180', '3180', '3181']);
  // w3098: an ffu clone's merge, by its remote or by -R, is checked too (ffu-build-test merges with a raw gh pr merge).
  const ffuRemotes = (dir: string) => new Map([['origin', dir.includes('ffu') ? 'https://github.com/Final-Factory/ffu.git' : 'https://github.com/Final-Factory/ff-factory.git']]);
  const ffuAsked: (string | undefined)[] = [];
  const ffuEvidence: EvidenceResolver = (pr, repo) => (ffuAsked.push(`${repo ?? ''}#${pr}`), pr === '222' ? 'Not merged: the Evidence check refused it (pr_evidence.py --repo Final-Factory/ffu --pr 222, exit 1)' : undefined);
  const ffuCtx = { cwd: 'C:/tmp/ffu', gameRepos: ['https://github.com/Final-Factory/FinalFactory.git'], remotes: ffuRemotes, prBase: () => 'main', evidence: ffuEvidence };
  assert.match(checkShell('gh pr merge 222 --merge --match-head-commit abc', ffuCtx) ?? '', /Evidence check refused it/);
  assert.match(checkShell('cd C:/tmp/tools && gh pr merge 222 -R Final-Factory/ffu --merge', ffuCtx) ?? '', /Evidence check refused it/);
  assert.match(checkShell('gh api -X PUT repos/Final-Factory/ffu/pulls/222/merge', ffuCtx) ?? '', /Evidence check refused it/);
  assert.equal(checkShell('cd C:/tmp/tools && gh pr merge 222 --merge', ffuCtx), undefined, 'ff-factory is not checked');
  assert.deepEqual(ffuAsked, ['#222', 'Final-Factory/ffu#222', 'Final-Factory/ffu#222']);
});

test('w3088: findPrEvidence picks the newest copy by plugin.json version (sort -V, not by name)', () => {
  const home = '/h';
  const cache = path.join(home, '.claude', 'plugins', 'cache', 'final-factory-agents', 'ff-agents');
  const versions: Record<string, string> = { [path.join(cache, '1.34.9')]: '1.34.9', [path.join(cache, '1.34.12')]: '1.34.12', '/ffw/tools-medium/final-factory-agents/plugins/ff-agents': '1.34.10', '/ffw/tools/final-factory-agents/plugins/ff-agents': '9.9.9' };
  const script = (p: string) => path.join(p, 'skills', 'evidence-gate', 'pr_evidence.py');
  const deps = {
    env: { FF_WORKER_ROOT: '/ffw' },
    home,
    list: (d: string) => (d === cache ? ['1.34.9', '1.34.12'] : []),
    exists: (p: string) => Object.keys(versions).some((v) => script(v) === p),
    read: (p: string) => JSON.stringify({ version: versions[path.dirname(path.dirname(p))] }),
  };
  assert.equal(findPrEvidence(deps), script(path.join(cache, '1.34.12')));
  assert.equal(findPrEvidence({ ...deps, list: () => [] }), script('/ffw/tools-medium/final-factory-agents/plugins/ff-agents'));
  assert.equal(findPrEvidence({ ...deps, list: () => [], env: {} }), undefined);
  assert.equal(findPrEvidence({ ...deps, env: { FF_PR_EVIDENCE: '/x/pe.py' }, exists: (p) => p === '/x/pe.py' }), '/x/pe.py');
});

/**
 * w3110: the pilot's merge runs in the portal's process, on the portal VM, whichever machine the worker is on. The portal has
 * no plugin cache, no FF_SKILLS and no FF_WORKER_ROOT, so findLocalPrEvidence found nothing there and FinalFactory #3186,
 * #3187 and ffu #237 (2026-11-04, workers on BEAST) were refused on green with "no pr_evidence.py found". The portal now
 * keeps its own checkout of final-factory-agents (portalPrEvidence) and runs the script from it.
 */
test('w3110: the merge-on-green pilot on the portal runs pr_evidence.py from its own checkout: refuses a FAIL, merges a PASS', async (t) => {
  const dataDir = tmpDir('w3110-data-', t);
  const home = tmpDir('w3110-home-', t);
  const co = path.join(dataDir, 'tools', 'final-factory-agents');
  const script = path.join(co, 'plugins', 'ff-agents', 'skills', 'evidence-gate', 'pr_evidence.py');
  // The bug: the portal's own environment finds no script.
  assert.equal(findPrEvidence({ env: {}, home }), undefined);
  const gits: string[][] = [];
  let cloneWorks = true;
  const git: GitRun = async (cmd, args) => {
    gits.push(args.filter((a) => !a.startsWith('credential.') && a !== '-c'));
    if (args.includes('clone') && cloneWorks) {
      fs.mkdirSync(path.join(co, '.git'), { recursive: true });
      fs.mkdirSync(path.dirname(script), { recursive: true });
      fs.writeFileSync(script, '# pr_evidence.py');
      fs.mkdirSync(path.join(co, 'plugins', 'ff-agents', '.claude-plugin'));
      fs.writeFileSync(path.join(co, 'plugins', 'ff-agents', '.claude-plugin', 'plugin.json'), '{"version":"1.34.16"}');
    }
    return { code: args.includes('clone') && !cloneWorks ? 128 : 0, stdout: '', stderr: '' };
  };
  const portal = () => portalPrEvidence({ dataDir, run: git, env: {}, home });
  const runner = (evidence: { code: number; stdout: string; stderr: string }, calls: string[][]) => async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    return (cmd === 'gh' ? { code: 0, stdout: ghSays(args), stderr: '' } : evidence) as never;
  };

  // No checkout and the clone fails: still refused, never merged without the check.
  cloneWorks = false;
  const none: string[][] = [];
  await assert.rejects(ghMerge('Final-Factory/FinalFactory#3186', SHA, runner({ code: 0, stdout: PASS, stderr: '' }, none), portal), /no pr_evidence\.py found/);
  assert.deepEqual(none, []);

  cloneWorks = true;
  const failed: string[][] = [];
  await assert.rejects(ghMerge('Final-Factory/ffu#237', SHA, runner({ code: 1, stdout: FAIL_FFU_222, stderr: '' }, failed), portal), /no 'Art language:' line/);
  assert.deepEqual(failed, [[evidencePython(), script, '--repo', 'Final-Factory/ffu', '--pr', '237']], 'cloned, ran, never merged');
  assert.ok(gits.some((a) => a[0] === 'clone' && a.includes('https://github.com/Final-Factory/final-factory-agents.git') && a.at(-1) === co));

  // The next merge brings the checkout up to date (a stale copy FAILs every PR, w733), then merges on a PASS.
  const passed: string[][] = [];
  await ghMerge('Final-Factory/FinalFactory#3187', SHA, runner({ code: 0, stdout: PASS, stderr: '' }, passed), portal);
  assert.deepEqual(passed.filter(notHud)[0], [evidencePython(), script, '--repo', 'Final-Factory/FinalFactory', '--pr', '3187']);
  assert.deepEqual(passed.at(-1), ['gh', 'pr', 'merge', '3187', '-R', 'Final-Factory/FinalFactory', '--merge', '--match-head-commit', SHA]);
  assert.deepEqual(gits.slice(-2).map((a) => a.slice(2, 3)[0]), ['fetch', 'reset']);
});

test("w3110: a worker's own lookup (ff-pr merge, the guard) finds FF_SKILLS's script on BEAST (Windows) and on a Mac", () => {
  const cases: { P: PlatformPath; home: string; skills: string }[] = [
    { P: path.win32, home: 'C:\\Users\\rydin', skills: 'C:\\Users\\rydin\\.claude\\plugins\\cache\\final-factory-agents\\ff-agents\\1.34.16\\skills' },
    { P: path.win32, home: 'C:\\Users\\rydin', skills: 'F:/ffw/tools/final-factory-agents/plugins/ff-agents/skills' },
    { P: path.posix, home: '/Users/ben', skills: '/Users/ben/.claude/plugins/cache/final-factory-agents/ff-agents/1.34.16/skills' },
  ];
  for (const c of cases) {
    const want = c.P.join(c.skills, 'evidence-gate', 'pr_evidence.py');
    const found = findPrEvidence({ env: { FF_SKILLS: c.skills }, home: c.home, pathApi: c.P, list: () => [], exists: (p) => p === want, read: () => '{"version":"1.34.16"}' });
    assert.equal(found, want, c.skills);
  }
});

test("w3190: the portal's merge-on-green hands pr_evidence.py the game repo's HUD pins from the PR's base branch", async () => {
  // What pr_evidence.py (ff-agents 1.34.x, unity-ui ui_layout.hud_data) printed on the portal for #3229, outside a game checkout.
  const W2998 = 'hud-pins.json (or the clusters file) lives in the game repo at scripts/nightly/ui_layout/ (w2998): run inside a FinalFactory checkout, set FF_GAME_REPO, or pass --pins/--clusters';
  const calls: string[][] = [];
  let pinsRead = '';
  let base = 'master';
  let api = { code: 0, stdout: PINS, stderr: '' };
  const hudDirs: string[] = [];
  const run = async (cmd: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => {
    calls.push([cmd, ...args]);
    if (cmd === 'gh' && args.includes('baseRefName')) return { code: 0, stdout: JSON.stringify({ baseRefName: base }), stderr: '' } as never;
    if (cmd === 'gh' && args[0] === 'api') return api as never;
    if (cmd === 'gh') return { code: 0, stdout: '', stderr: '' } as never;
    // The script: as ui_layout.hud_data, FF_HUD_DATA first; without it (the portal's cwd is no game checkout) the w2998 stop.
    const dir = opts?.env?.FF_HUD_DATA;
    if (!dir || !fs.existsSync(path.join(dir, 'hud-pins.json'))) return { code: 1, stdout: '', stderr: W2998 } as never;
    pinsRead = fs.readFileSync(path.join(dir, 'hud-pins.json'), 'utf8');
    hudDirs.push(dir);
    return { code: 0, stdout: PASS, stderr: '' } as never;
  };

  // #3229 (w3156, the Power Distributor window): checked with master's pins, then merged.
  await ghMerge('Final-Factory/FinalFactory#3229', SHA, run, () => 'pe.py');
  assert.equal(pinsRead, PINS, "the script read the base branch's hud-pins.json");
  assert.deepEqual(hudDirs.filter((d) => fs.existsSync(d)), [], 'w6476: the fetched pins folder is gone once the script ran');
  assert.ok(calls.some((c) => c.join(' ') === `gh api -H Accept: application/vnd.github.raw+json repos/Final-Factory/FinalFactory/contents/scripts/nightly/ui_layout/hud-pins.json?ref=master`));
  assert.deepEqual(calls.at(-1), ['gh', 'pr', 'merge', '3229', '-R', 'Final-Factory/FinalFactory', '--merge', '--match-head-commit', SHA]);

  // Another base branch reads that branch's pins (a release branch's PR).
  base = 'release/1.0';
  calls.length = 0;
  await ghMerge('Final-Factory/FinalFactory#3230', SHA, run, () => 'pe.py');
  assert.ok(calls.some((c) => c.at(-1) === 'repos/Final-Factory/FinalFactory/contents/scripts/nightly/ui_layout/hud-pins.json?ref=release%2F1.0'));

  // Pins GitHub will not give: refused before the script, never merged, saying why.
  api = { code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' };
  calls.length = 0;
  await assert.rejects(ghMerge('Final-Factory/FinalFactory#3229', SHA, run, () => 'pe.py'), /could not run for Final-Factory\/FinalFactory#3229: scripts\/nightly\/ui_layout\/hud-pins\.json cannot be read .*HTTP 404/);
  assert.equal(calls.some((c) => c[0] !== 'gh' || c[2] === 'merge'), false);

  // ffu has no HUD pins: no fetch, the script runs as before.
  calls.length = 0;
  await ghMerge('Final-Factory/ffu#222', SHA, run, () => 'pe.py').catch(() => undefined);
  assert.equal(calls.some((c) => c[0] === 'gh' && c[1] === 'api'), false);
  assert.equal(await fetchHudData('Final-Factory/ffu', 222, run), undefined);
});

test('w4498: ff-pr push warns when the PR would fail the Evidence check at the merge, and stays quiet when it passes', () => {
  const head = <T extends { run: PrDeps['run'] }>(d: T): T => {
    const run = d.run;
    d.run = (cmd, args) => ([cmd, ...args].join(' ').startsWith('git rev-parse HEAD') ? { code: 0, out: `${SHA}\n`, err: '' } : [cmd, ...args].join(' ').startsWith('git branch --show-current') ? { code: 0, out: 'w4498-x\n', err: '' } : run(cmd, args));
    return d;
  };
  const failing = head(fake(GAME, { code: 1, out: 'evidence-gate: FAIL\n- no "## Evidence" section\n', err: '' }));
  assert.equal(prMain(['push'], failing), 0, 'a warning, not a refusal');
  assert.ok(failing.ran.includes('py pe.py --repo Final-Factory/FinalFactory --pr 3180'));
  assert.match(failing.said, /ff-pr: WARNING: the Evidence check refused it \(pr_evidence\.py --repo Final-Factory\/FinalFactory --pr 3180, exit 1\):\n {2}- no "## Evidence" section\n/);
  assert.match(failing.said, /"## Evidence" section \(a "Kind:" line, Kind: other .*"Not verified:" line\) with gh pr edit 3180 --body-file <f>/);
  const passing = head(fake(GAME, { code: 0, out: PASS, err: '' }));
  assert.equal(prMain(['push'], passing), 0);
  assert.doesNotMatch(passing.said, /WARNING/);
});

/**
 * w4926: what pr_evidence.py printed for w4873's version bump on LothDesktop, 2026-11-20: the machine's ff-agents was one
 * release behind, so ff-pr merge refused a PR whose Evidence was fine, until a hand-run plugin update. ff-pr now updates the
 * plugin, finds the script again and checks once more.
 */
const STALE_4873 = `evidence-gate: FAIL (pr_evidence.py, ff-agents 1.34.382, the evidence-gate skill)
- this pr_evidence.py is ff-agents 1.34.382, but 1.34.383 is released: its rules are older than the team's. Update it (\`claude plugin marketplace update final-factory-agents && claude plugin update ff-agents@final-factory-agents\`, or registerAgents.sh in your checkout) and run the newest copy, found with \`sort -V\` (checklists/merge.md)
`;

function staleFake(after: Ran, update: string | undefined = undefined) {
  const answers: Ran[] = [{ code: 1, out: STALE_4873, err: '' }, after];
  const d = fake(GAME, undefined);
  let script = 'pe.py';
  const updates: number[] = [];
  const run = d.run;
  d.run = (cmd, args) => (cmd === 'py' ? (d.ran.push([cmd, ...args].join(' ')), answers.length > 1 ? answers.shift()! : answers[0]) : run(cmd, args));
  d.evidenceScript = () => script;
  d.updatePlugin = () => {
    updates.push(1);
    if (!update) script = 'pe-new.py';
    return update;
  };
  return { d, updates };
}

test('w4926: a stale pr_evidence.py is updated and run again, and the merge goes on when the new copy passes', () => {
  const { d, updates } = staleFake({ code: 0, out: PASS, err: '' });
  assert.equal(prMain(['merge', '--pr', '3180'], d), 0);
  assert.equal(updates.length, 1, 'one plugin update');
  assert.ok(d.ran.includes('py pe.py --repo Final-Factory/FinalFactory --pr 3180'));
  assert.ok(d.ran.includes('py pe-new.py --repo Final-Factory/FinalFactory --pr 3180'), 'the newest copy, found again after the update');
  assert.ok(merged(d));
  assert.match(d.said, /ff-agents 1\.34\.382, but 1\.34\.383 is released: updating the plugin and checking again/);
  assert.match(d.said, /Evidence: .*PASS/);
});

test('w4926: after the update the new verdict stands: a real FAIL still refuses, and the retry happens once', () => {
  const real = staleFake({ code: 1, out: FAIL_3180, err: '' });
  assert.equal(prMain(['merge', '--pr', '3180'], real.d), 1);
  assert.equal(merged(real.d), false);
  assert.match(real.d.said, /no 'Not verified:' line/);
  const still = staleFake({ code: 1, out: STALE_4873, err: '' });
  assert.equal(prMain(['merge', '--pr', '3180'], still.d), 1);
  assert.equal(still.updates.length, 1, 'no loop');
  assert.equal(still.d.ran.filter((l) => l.startsWith('py ')).length, 2);
});

test('w4926: a failed plugin update refuses with the stale reason and says what the update said', () => {
  const { d } = staleFake({ code: 0, out: PASS, err: '' }, 'claude plugin update ff-agents@final-factory-agents: network unreachable');
  assert.equal(prMain(['merge', '--pr', '3180'], d), 1);
  assert.equal(merged(d), false);
  assert.match(d.said, /the plugin update failed: claude plugin update .*network unreachable/);
  assert.match(d.said, /but 1\.34\.383 is released/);
  assert.equal(d.ran.filter((l) => l.startsWith('py ')).length, 1);
});

test('w4926: other refusals never update the plugin', () => {
  const d = fake(GAME, { code: 1, out: FAIL_3180, err: '' });
  let updates = 0;
  d.updatePlugin = () => { updates++; return undefined; };
  assert.equal(prMain(['merge', '--pr', '3180'], d), 1);
  assert.equal(updates, 0);
});

test('w5836: a python shim runs python3 where a macOS or Linux machine has only python3, and nowhere else', { skip: process.platform === 'win32' && 'POSIX shim' }, (t) => {
  const dir = tmpDir('pyshim-', t);
  const bin = path.join(dir, 'bin');
  const usr = path.join(dir, 'usr');
  fs.mkdirSync(usr);
  const exe = (name: string, body: string) => {
    fs.writeFileSync(path.join(usr, name), `#!/bin/sh\n${body}\n`);
    fs.chmodSync(path.join(usr, name), 0o755);
  };
  exe('python3', 'echo "py3 $*"');
  const PATH = `${bin}:${usr}:/usr/bin:/bin`;
  // /usr/bin may hold a real python on the test machine: look only at bin and usr.
  const only = (p: string) => p.startsWith(usr) && fs.existsSync(p);
  assert.equal(installPythonShim(bin, `${bin}:${usr}`, 'linux', only), 'written');
  const r = spawnSync('python', ['pr_evidence.py', '--pr', '7'], { env: { PATH }, encoding: 'utf8' });
  assert.equal(r.stdout.trim(), 'py3 pr_evidence.py --pr 7', r.stderr);
  assert.equal(installPythonShim(bin, `${bin}:${usr}`, 'win32', only), 'none');
  exe('python', 'echo real');
  assert.equal(installPythonShim(bin, `${bin}:${usr}`, 'linux', only), 'removed');
  assert.ok(!fs.existsSync(path.join(bin, 'python')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w7004 step 4: trustedGh is the daemon\'s pinned gh once the daemon names it, and PATH\'s otherwise', () => {
  const before = trustedGh('V:\\nowhere', 'V:\\nowhere\\daemon');
  try {
    useDaemonGh('V:\\ffw\\tools\\gh\\bin\\gh.exe');
    assert.equal(trustedGh(), 'V:\\ffw\\tools\\gh\\bin\\gh.exe');
    assert.equal(trustedGh('V:\\nowhere', 'V:\\nowhere\\daemon'), 'V:\\ffw\\tools\\gh\\bin\\gh.exe');
  } finally {
    useDaemonGh(undefined);
  }
  assert.equal(trustedGh('V:\\nowhere', 'V:\\nowhere\\daemon'), before, 'unset again: PATH as before');
});

test('w7004 step 6d: a late hit points our python shim at the pinned python, never removes it, even when the pinned folder has its own python', () => {
  const bin = path.join(tmpDir('ffpyrepoint-'), 'shims');
  {
    const usr = '/usr/bin';
    const pinned = '/ffw/daemon/agent-python-3.13.17/bin';
    let runs = new Set([`${usr}/python3`]);
    const can = (p: string) => runs.has(p);
    const shim = path.join(bin, 'python');
    const read = () => fs.readFileSync(shim, 'utf8');
    assert.equal(installPythonShim(bin, `${bin}:${usr}`, 'linux', can), 'written', 'at start: python3 only');
    assert.match(read(), /exec "\/usr\/bin\/python3"/);
    // The pinned folder has python and python3 (uv's builds do): the start-time rule would remove the shim; this keeps it.
    runs = new Set([`${usr}/python3`, `${pinned}/python3`, `${pinned}/python`]);
    assert.equal(installPythonShim(bin, `${pinned}:${usr}`, 'linux', can), 'removed', 'what a rewrite with the start-time rule did');
    assert.equal(installPythonShim(bin, `${bin}:${usr}`, 'linux', (p) => p === `${usr}/python3`), 'written');
    assert.equal(repointPythonShim(bin, pinned, 'linux', can), 'written');
    assert.ok(fs.existsSync(shim), 'the shim stays: agents started before the hit have no pinned folder on PATH');
    assert.ok(read().includes(`exec "${pinned}/python3"`), read());
    // Only a plain python in the pinned folder: the shim runs it.
    runs = new Set([`${pinned}/python`]);
    assert.equal(repointPythonShim(bin, pinned, 'linux', can), 'written');
    assert.ok(read().includes(`exec "${pinned}/python"`), read());
    // Nothing runnable there, a shim that is not ours, no shim, or Windows: left as it is.
    runs = new Set();
    assert.equal(repointPythonShim(bin, pinned, 'linux', can), 'none');
    assert.ok(read().includes(`exec "${pinned}/python"`));
    runs = new Set([`${pinned}/python3`]);
    assert.equal(repointPythonShim(bin, pinned, 'win32', can), 'none');
    fs.writeFileSync(shim, '#!/bin/sh\nexec /opt/mine/python "$@"\n');
    assert.equal(repointPythonShim(bin, pinned, 'linux', can), 'none');
    assert.match(read(), /opt\/mine/, 'a person\'s own python is never touched');
    fs.rmSync(shim);
    assert.equal(repointPythonShim(bin, pinned, 'linux', can), 'none');
    assert.ok(!fs.existsSync(shim), 'no shim was written at start (the computer has python): none now');
  }
  // One folder that fails is logged, and the folders after it are still pointed.
  const done: string[] = [];
  const logs: string[] = [];
  repointPythonShims(['a', 'b', 'c'], '/p', (l) => logs.push(l), (b) => {
    if (b === 'b') throw new Error('EACCES');
    done.push(b);
  });
  assert.deepEqual(done, ['a', 'c']);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /shim in b .*EACCES/);
});

test('w7004 step 6e: a shim write after the pinned python is placed (the retry of a failed start write) points the shim at it and never removes it', () => {
  const bin = path.join(tmpDir('ffpyretry-'), 'shims');
  const usr = '/usr/bin';
  const pinned = '/ffw/daemon/agent-python-3.13.17/bin';
  let runs = new Set([`${usr}/python3`, `${pinned}/python3`, `${pinned}/python`]);
  const can = (p: string) => runs.has(p);
  const shim = path.join(bin, 'python');
  const read = () => fs.readFileSync(shim, 'utf8');
  // A python3-only computer, the pinned python placed with a python of its own: wanted, and it runs the pinned python3.
  assert.equal(installPythonShim(bin, usr, 'linux', can, pinned), 'written');
  assert.ok(read().includes(`exec "${pinned}/python3"`), read());
  assert.match(read(), /pinned python once placed \(w7004\)/, 'the comment says what it runs');
  // Written again (the retry each minute): still there, still the pinned one. Before, the pinned folder's python on the
  // PATH it was given removed it.
  assert.equal(installPythonShim(bin, usr, 'linux', can, pinned), 'written');
  assert.ok(read().includes(`exec "${pinned}/python3"`));
  // No pinned python yet: the computer's python3.
  assert.equal(installPythonShim(bin, usr, 'linux', can, undefined), 'written');
  assert.match(read(), /exec "\/usr\/bin\/python3"/);
  // Pinned folder with nothing runnable: the computer's python3.
  runs = new Set([`${usr}/python3`]);
  assert.equal(installPythonShim(bin, usr, 'linux', can, pinned), 'written');
  assert.match(read(), /exec "\/usr\/bin\/python3"/);
  // The computer gets a python of its own: removed, as before (the pinned folder comes before it on new agents' PATH).
  runs = new Set([`${usr}/python3`, `${usr}/python`, `${pinned}/python3`]);
  assert.equal(installPythonShim(bin, usr, 'linux', can, pinned), 'removed');
  assert.ok(!fs.existsSync(shim));
  assert.equal(installPythonShim(bin, usr, 'win32', can, pinned), 'none');
});

test('w9186: isSharedWorkerClaudeDir flags sandbox workers whose CLAUDE_CONFIG_DIR is unset or the shared worker folder', () => {
  assert.equal(isSharedWorkerClaudeDir({}), false, 'non-sandbox process');
  assert.equal(isSharedWorkerClaudeDir({ FF_SANDBOX_ID: 'slot1', FF_CLAUDE_WORKER_DIR: '/w/claude', CLAUDE_CONFIG_DIR: '/w/claude' }), true);
  assert.equal(isSharedWorkerClaudeDir({ FF_SANDBOX_ID: 'slot1', FF_WORKER_ROOT: '/w', CLAUDE_CONFIG_DIR: '/w/claude' }), true);
  assert.equal(isSharedWorkerClaudeDir({ FF_SANDBOX_ID: 'slot1', FF_CLAUDE_WORKER_DIR: '/w/claude' }), true, 'unset falls back to ~/.claude');
  assert.equal(isSharedWorkerClaudeDir({ FF_SANDBOX_ID: 'slot1', FF_CLAUDE_WORKER_DIR: '/w/claude', CLAUDE_CONFIG_DIR: '/w/claude/ff-slots/slot1' }), false, 'slot own home');
});

test('w9186: updateEvidencePlugin routes stale refresh through daemon RPC, never runs in-fence marketplace update against shared claude/plugins', () => {
  const rpcEnv = { FF_SANDBOX_ID: 'slot1', FF_CLAUDE_WORKER_DIR: '/w/claude', CLAUDE_CONFIG_DIR: '/w/claude', [RPC_ENV]: '/w/daemon/rpc/rpc.json', [TOKEN_ENV]: 'tok' };
  let localCalls = 0;
  const localUpdate = () => {
    localCalls++;
    return undefined;
  };

  // Daemon RPC succeeds: localUpdate is never called.
  assert.equal(updateEvidencePlugin(rpcEnv, 'linux', undefined, { rpcRefresh: () => 'ok', localUpdate }), undefined);
  assert.equal(localCalls, 0);

  // Daemon RPC fails: returns error, never falls back to in-fence update.
  const err = updateEvidencePlugin(rpcEnv, 'linux', undefined, { rpcRefresh: () => ({ error: 'network down' }), localUpdate });
  assert.match(err ?? '', /daemon evidence\/refresh: network down/);
  assert.equal(localCalls, 0);

  // Older daemon (404 / unsupported) with shared worker claude dir: refuses to hit Permission denied on shared claude/plugins.
  const unsup = updateEvidencePlugin(rpcEnv, 'linux', undefined, { rpcRefresh: () => 'unsupported', localUpdate });
  assert.match(unsup ?? '', /read-only under the fence/);
  assert.equal(localCalls, 0);

  // Older daemon (404 / unsupported) with slot's own writable home: falls back to localUpdate.
  const slotHomeEnv = { ...rpcEnv, CLAUDE_CONFIG_DIR: '/w/claude/ff-slots/slot1' };
  assert.equal(updateEvidencePlugin(slotHomeEnv, 'linux', undefined, { rpcRefresh: () => 'unsupported', localUpdate }), undefined);
  assert.equal(localCalls, 1);

  // Outside FF Factory (no daemon RPC, not a sandbox worker): uses localUpdate as before.
  assert.equal(updateEvidencePlugin({}, 'linux', undefined, { localUpdate }), undefined);
  assert.equal(localCalls, 2);

  // Sandbox worker without daemon RPC and with shared claude dir: skips in-fence refresh.
  const noRpcShared = { FF_SANDBOX_ID: 'slot1', FF_CLAUDE_WORKER_DIR: '/w/claude', CLAUDE_CONFIG_DIR: '/w/claude' };
  assert.match(updateEvidencePlugin(noRpcShared, 'linux', undefined, { localUpdate }) ?? '', /skipping in-fence plugin refresh/);
  assert.equal(localCalls, 2);
});

test('w9186: evidenceRefreshRpcHandler refreshes tools-medium/final-factory-agents, coalesces concurrent calls and respects cooldown', async () => {
  const root = tmpDir('ffev-');
  let now = 1_000_000;
  let calls = 0;
  const seen: string[] = [];
  const logs: string[] = [];
  const handler = evidenceRefreshRpcHandler({
    root,
    now: () => now,
    log: (l) => logs.push(l),
    refresh: async (co) => {
      calls++;
      seen.push(co);
      await new Promise((r) => setTimeout(r, 20));
      return undefined;
    },
  });
  const caller = { session: 's1', sandbox: 'slot1' };
  const [a, b] = await Promise.all([handler(caller, {}, new AbortController().signal), handler(caller, {}, new AbortController().signal)]);
  assert.equal(calls, 1, 'concurrent calls coalesce onto one fetch');
  assert.equal(seen[0], path.join(path.resolve(root), 'tools-medium', 'final-factory-agents'));
  assert.equal((a as { ok: boolean }).ok, true);
  assert.equal((b as { ok: boolean }).ok, true);

  // Within cooldown: cached, no second fetch.
  now += EVIDENCE_REFRESH_COOLDOWN_MS - 1;
  const c = (await handler(caller, {}, new AbortController().signal)) as { ok: boolean; cached?: boolean };
  assert.equal(c.ok, true);
  assert.equal(c.cached, true);
  assert.equal(calls, 1);

  // Past cooldown: fetches again.
  now += 2;
  await handler(caller, {}, new AbortController().signal);
  assert.equal(calls, 2);
  assert.ok(logs.some((l) => l.includes('evidence refresh: updated')));
});

test('w9186: --rpc-refresh CLI round-trips against DaemonRpc over localhost', async (t) => {
  const dir = tmpDir('ffevrpc-');
  const key = crypto.randomBytes(32);
  const infoFile = path.join(dir, 'rpc.json');
  let refreshed = 0;
  const rpc = new DaemonRpc({
    key,
    infoFile,
    handlers: {
      [EVIDENCE_REFRESH_OP]: evidenceRefreshRpcHandler({
        root: dir,
        refresh: async () => {
          refreshed++;
          return undefined;
        },
      }),
    },
  });
  await rpc.start();
  t.after(() => rpc.close());
  const env = { ...process.env, [RPC_ENV]: infoFile, [TOKEN_ENV]: makeToken(key, { session: 's1', sandbox: 'slot1' }) };
  // Spawn asynchronously so this process's DaemonRpc event loop can answer the child's HTTP request.
  const { spawn } = await import('node:child_process');
  const gate = path.resolve(import.meta.dirname, '..', 'machine', 'evidenceGate.ts');
  const nodeArgs = process.execArgv.filter((a) => /strip-types|transform-types/.test(a));
  const res = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, gate, '--rpc-refresh'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => resolve({ code, out, err }));
  });
  assert.equal(res.code, 0, res.err);
  assert.equal(res.out.trim(), 'ok');
  assert.equal(refreshed, 1);
  // Also verify rpcRefreshEvidenceSync's status-to-result mapping directly.
  assert.equal(rpcRefreshEvidenceSync(env, (() => ({ status: 0, stdout: 'ok\n', stderr: '' })) as unknown as typeof spawnSync), 'ok');
  assert.equal(rpcRefreshEvidenceSync(env, (() => ({ status: 4, stdout: '', stderr: '404' })) as unknown as typeof spawnSync), 'unsupported');
  assert.deepEqual(rpcRefreshEvidenceSync(env, (() => ({ status: 1, stdout: '', stderr: 'boom' })) as unknown as typeof spawnSync), { error: 'boom' });
});
