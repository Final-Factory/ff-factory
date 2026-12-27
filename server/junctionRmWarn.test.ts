// w6266 and w8067: the check for a Git Bash `rm -r` over a folder holding a junction (server/junctionRmWarn.ts): warned in
// w6266, refused in w8067 with config junctionRmFence "on". The parse runs everywhere; the walk and the guard run on Windows
// with a junction made by `cmd /c mklink /J` inside the test's own temp folder, its target there too. Nothing here runs rm:
// the guard only reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { firstLink, junctionRmLogLine, junctionRmMessage, junctionRmRefusal, junctionRmScan, junctionRmSignalLine, junctionRmUnfinishedNote, flatRmTargets, rmRecursiveTargets, shellString, shellTokens, structuredRmTargets, walkBudget } from './junctionRmWarn.ts';
import { buildOptions, type LaunchSpec } from './launch.ts';
import { Daemon, type Probes } from '../machine/daemon.ts';
import { sandboxGuard } from './guard.ts';

const win = process.platform === 'win32';
const env = { TMPDIR: '/v/ffw/tmp/ffa-1', HOME: '/c/Users/dev' };
const ctx = { cwd: 'V:/ffw/sandboxes/sb1', env };

test('w6266: the folders an rm -r names, in Windows form', () => {
  assert.deepEqual(rmRecursiveTargets('rm -rf "$TMPDIR/clone"', ctx), ['V:\\ffw\\tmp\\ffa-1\\clone']);
  assert.deepEqual(rmRecursiveTargets('rm -fr ${TMPDIR}/a b', ctx), ['V:\\ffw\\tmp\\ffa-1\\a', 'V:\\ffw\\sandboxes\\sb1\\b']);
  assert.deepEqual(rmRecursiveTargets('rm -R -- -odd', ctx), ['V:\\ffw\\sandboxes\\sb1\\-odd']);
  assert.deepEqual(rmRecursiveTargets('rm --recursive --force /v/ffw/tmp/x', ctx), ['V:\\ffw\\tmp\\x']);
  assert.deepEqual(rmRecursiveTargets('cd "$TMPDIR" && rm -rf leg-1; ls', ctx), ['V:\\ffw\\tmp\\ffa-1\\leg-1']);
  assert.deepEqual(rmRecursiveTargets('echo hi | /usr/bin/rm.exe -rf V:\\ffw\\tmp\\y', ctx), ['V:\\ffw\\tmp\\y']);
  // Not a recursive rm, or a path the text does not give: nothing to walk.
  assert.deepEqual(rmRecursiveTargets('rm -f "$TMPDIR/a.log"', ctx), []);
  assert.deepEqual(rmRecursiveTargets('rm -rf "$TMPDIR"/leg-*', ctx), []);
  assert.deepEqual(rmRecursiveTargets('rm -rf "$(cat $TMPDIR/p)" $OTHER/x /tmp/z', ctx), []);
  assert.deepEqual(rmRecursiveTargets('cmd //c "rd /s /q V:\\ffw\\tmp\\x"; git rm -r docs; echo rm -rf x', ctx), []);
});

test('w8067: an rm -r inside bash -c or sh -c is read too, in the same folder', () => {
  assert.deepEqual(rmRecursiveTargets('bash -c "rm -rf \\"$TMPDIR/a\\""', ctx), ['V:\\ffw\\tmp\\ffa-1\\a']);
  assert.deepEqual(rmRecursiveTargets("sh -c 'cd \"$TMPDIR\" && rm -r b'", ctx), ['V:\\ffw\\tmp\\ffa-1\\b']);
  assert.deepEqual(rmRecursiveTargets('cd "$TMPDIR" && /usr/bin/bash -lc "rm -fr c"', ctx), ['V:\\ffw\\tmp\\ffa-1\\c']);
  assert.deepEqual(rmRecursiveTargets(`bash -c "bash -c 'rm -rf d'"`, ctx), ['V:\\ffw\\sandboxes\\sb1\\d']);
  // A script run, or a -c string with no recursive rm: nothing.
  assert.deepEqual(rmRecursiveTargets('bash "$TMPDIR/leg.sh" rm -rf x', ctx), []);
  assert.deepEqual(rmRecursiveTargets('bash -c "rm -f a.log"', ctx), []);
  assert.equal(shellString(`"a \\"b\\" \\$c"`), 'a "b" $c');
  assert.equal(shellString(`'a "b" \\c'`), 'a "b" \\c');
});

test('w8074: an rm -r after a keyword, in brackets, behind a runner or in eval is read too', () => {
  const sb = (x: string) => 'V:\\ffw\\sandboxes\\sb1\\' + x;
  for (const [c, want] of [
    ['if true; then rm -rf a; fi', [sb('a')]],
    ['for x in 1; do rm -rf a; done', [sb('a')]],
    ['! rm -rf a', [sb('a')]],
    ['(rm -rf a)', [sb('a')]],
    ['{ rm -rf a; }', [sb('a')]],
    ['( cd sub && rm -rf a )', [sb('sub\\a')]],
    ['timeout 10 rm -rf a', [sb('a')]],
    ['nice -n 5 rm -rf a', [sb('a')]],
    ['env -i rm -rf a', [sb('a')]],
    ['sudo -u x rm -rf a', [sb('a')]],
    ['eval "rm -rf a"', [sb('a')]],
    ['timeout 10 rm -f a', []],
  ] as [string, string[]][])
    assert.deepEqual(rmRecursiveTargets(c, ctx), want, c);
});

test('w6266: the scan never throws and finds nothing where nothing is', () => {
  assert.deepEqual(junctionRmScan('rm -rf "$TMPDIR/does-not-exist-w6266"', ctx), { found: [], unfinished: [] });
  assert.deepEqual(junctionRmScan('git status', ctx), { found: [], unfinished: [] });
  assert.equal(junctionRmLogLine('s1', { found: [], unfinished: [] }), undefined);
  const line = junctionRmLogLine('s1', { found: [{ target: 'V:\\t', link: 'V:\\t\\j', lstatLink: false }], unfinished: ['V:\\u'] });
  assert.match(line!, /^junction rm \(w8067, warn\): s1 hit target="V:\\\\t" link="V:\\\\t\\\\j" lstatLink=false unfinished target="V:\\\\u"$/);
  const f = [{ target: 'V:\\t', link: 'V:\\t\\j', lstatLink: false }];
  assert.match(junctionRmLogLine('s1', { found: f, unfinished: [] }, true)!, /^junction rm \(w8067, refused\): s1 hit /);
  assert.match(junctionRmMessage(f), /the command still runs\).*cmd \/\/c rd \/\/s \/\/q "V:\\t"/);
  assert.match(junctionRmRefusal(f), /^Refused \(w8067\).*cmd \/\/c rd \/\/s \/\/q "V:\\t".*without this rm/);
  assert.match(junctionRmUnfinishedNote(['V:\\u']), /the command still runs\).*too big to check.*rd \/\/s \/\/q "V:\\u"/);
});

/** `root/target/keep.txt`, and `root/tree/` with `sub/x.txt` and a junction `tree/sub/j` -> `target`. */
function junctionTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6266-'));
  const target = path.join(root, 'target');
  const tree = path.join(root, 'tree');
  fs.mkdirSync(target);
  fs.mkdirSync(path.join(tree, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(target, 'keep.txt'), 'keep');
  fs.writeFileSync(path.join(tree, 'sub', 'x.txt'), 'x');
  const junction = path.join(tree, 'sub', 'j');
  execFileSync('cmd.exe', ['/c', 'mklink', '/J', junction, target], { stdio: 'ignore' });
  return { root, target, tree, junction, done: () => execFileSync('cmd.exe', ['/c', 'rd', '/s', '/q', root], { stdio: 'ignore' }) };
}

test('w6266: the walk finds a mklink /J junction by its folder entry, and stops at its budget', { skip: !win && 'mklink /J is Windows only' }, () => {
  const t = junctionTree();
  try {
    assert.deepEqual(firstLink(t.tree), { link: t.junction, done: true });
    assert.deepEqual(firstLink(t.junction), { link: t.junction, done: true }, 'the target itself a junction');
    assert.deepEqual(firstLink(t.target), { done: true }, 'no link: done, none found');
    assert.deepEqual(firstLink(t.tree, { maxEntries: 0 }), { done: false }, 'the entry budget');
    let clock = 0;
    assert.deepEqual(firstLink(t.tree, { now: () => (clock += 1000) }), { done: false }, 'the time budget');
    const scan = junctionRmScan(`rm -rf "${t.tree}"`, {});
    assert.equal(scan.found.length, 1);
    assert.equal(scan.found[0].link, t.junction);
    assert.ok(fs.existsSync(path.join(t.target, 'keep.txt')), 'the scan deleted nothing');
  } finally {
    t.done();
  }
});

test('w8067: the budget is per command, and a flat folder is read entry by entry within it', { skip: !win && 'mklink /J is Windows only' }, () => {
  const t = junctionTree();
  try {
    const flat = path.join(t.root, 'flat');
    fs.mkdirSync(flat);
    for (let i = 0; i < 200; i++) fs.writeFileSync(path.join(flat, `f${i}`), '');
    // One flat folder of 200 files stops at the entry budget, not after reading all 200.
    const b = walkBudget({ maxEntries: 50 });
    assert.deepEqual(firstLink(flat, {}, b), { done: false });
    assert.ok(b.entries <= 52, `read ${b.entries} entries`);
    // Two targets share one budget: the flat folder spends it, so the tree after it is unfinished, not walked afresh.
    const scan = junctionRmScan(`rm -rf "${flat}" "${t.tree}"`, { maxEntries: 150 });
    assert.deepEqual(scan, { found: [], unfinished: [flat, t.tree] });
    // The same tree first finds its junction within that budget.
    assert.equal(junctionRmScan(`rm -rf "${t.tree}" "${flat}"`, { maxEntries: 150 }).found[0]?.link, t.junction);
  } finally {
    t.done();
  }
});

const pre = (command: string, cwd: string) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'x', session_id: 's', transcript_path: '', cwd });
type Out = { hookSpecificOutput?: { permissionDecision?: string; additionalContext?: string } };

test('w6266: the guard lets an rm -r over a junction run, warns the agent and logs one line', { skip: !win && 'mklink /J is Windows only' }, async () => {
  const t = junctionTree();
  const lines: string[] = [];
  try {
    const g = sandboxGuard({ sandboxId: 'sb1', sandboxPath: t.root, protectedPaths: [], prBase: () => undefined, evidence: () => undefined, session: 'sess-1', junctionRmWarn: true, log: (l) => lines.push(l) });
    const run = async (c: string) => (await g(pre(c, t.root) as never, 'x', { signal: new AbortController().signal })) as Out;
    const r = await run('rm -rf tree');
    assert.equal(r.hookSpecificOutput?.permissionDecision, undefined, 'warn-only: no decision, the command runs');
    assert.match(r.hookSpecificOutput?.additionalContext ?? '', /holds a link.*rd \/\/s \/\/q "/);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^junction rm \(w8067, warn\): sess-1 hit target=.*lstatLink=(true|false)$/);
    // rd, rm of files and an rm -r of a folder with no link: no warning, no line.
    for (const c of [`cmd //c "rd /s /q ${t.tree}"`, 'rm -f tree/sub/x.txt', 'rm -rf target']) assert.deepEqual(await run(c), {}, c);
    assert.equal(lines.length, 1);
    assert.ok(fs.existsSync(path.join(t.target, 'keep.txt')));
  } finally {
    t.done();
  }
});

test('w8067: with the fence on, the guard refuses an rm -r over a junction, names rd and logs it refused', { skip: !win && 'mklink /J is Windows only' }, async () => {
  const t = junctionTree();
  const lines: string[] = [];
  try {
    const g = sandboxGuard({ sandboxId: 'sb1', sandboxPath: t.root, protectedPaths: [], prBase: () => undefined, evidence: () => undefined, session: 'sess-1', junctionRmWarn: true, junctionRmEnforce: true, log: (l) => lines.push(l) });
    const run = async (c: string) => (await g(pre(c, t.root) as never, 'x', { signal: new AbortController().signal })) as Out & { hookSpecificOutput?: { permissionDecisionReason?: string } };
    for (const c of ['rm -rf tree', `bash -c "rm -rf '${t.tree}'"`]) {
      const r = await run(c);
      assert.equal(r.hookSpecificOutput?.permissionDecision, 'deny', c);
      assert.match(r.hookSpecificOutput?.permissionDecisionReason ?? '', /^Refused \(w8067\).*rd \/\/s \/\/q "/, c);
    }
    assert.equal(lines.length, 2);
    assert.match(lines[0], /^junction rm \(w8067, refused\): sess-1 hit target=/);
    // rd, rm of files and an rm -r of a folder with no link still run, with nothing said.
    for (const c of [`cmd //c "rd /s /q ${t.tree}"`, 'rm -f tree/sub/x.txt', 'rm -rf target']) assert.deepEqual(await run(c), {}, c);
    assert.equal(lines.length, 2);
    assert.ok(fs.existsSync(path.join(t.target, 'keep.txt')));
  } finally {
    t.done();
  }
});

/**
 * Git for Windows' bash, where it is installed (not System32's WSL bash) and starts: under a worker's job it may not
 * (0xC0000142, measured on LothDesktop), and then the test skips.
 */
const gitBash = [process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe'), process.env.EXEPATH && path.join(process.env.EXEPATH, 'bash.exe')].find(
  (b) => b && win && fs.existsSync(b) && spawnSync(b, ['-c', 'echo ok'], { encoding: 'utf8', timeout: 20_000 }).stdout?.trim() === 'ok',
);

test('w8074: the rd command a refusal names, run in Git Bash, deletes only the folder with a space in its name and keeps the target', { skip: !gitBash && 'needs Git Bash that starts, on Windows' }, () => {
  const t = junctionTree();
  try {
    const spaced = path.join(t.root, 'a b');
    const sibling = path.join(t.root, 'a');
    fs.mkdirSync(sibling);
    fs.writeFileSync(path.join(sibling, 'keep.txt'), 'keep');
    fs.mkdirSync(spaced);
    execFileSync('cmd.exe', ['/c', 'mklink', '/J', path.join(spaced, 'j'), t.target], { stdio: 'ignore' });
    const scan = junctionRmScan(`rm -rf "${spaced}"`, { cwd: t.root });
    assert.equal(scan.found[0]?.target, spaced);
    const rd = /`(cmd \/\/c rd [^`]+)`/.exec(junctionRmRefusal(scan.found))![1];
    execFileSync(gitBash!, ['-c', rd], { stdio: 'ignore', cwd: t.root });
    assert.ok(!fs.existsSync(spaced), 'the named folder is gone');
    assert.ok(fs.existsSync(path.join(sibling, 'keep.txt')), 'the sibling without the space is kept');
    assert.ok(fs.existsSync(path.join(t.target, 'keep.txt')), "the junction's target is kept");
  } finally {
    t.done();
  }
});

test('w8083: a cd inside ( … ) ends at its ), a pipeline stage keeps no cd, and an unmatched ) forgets the folder', () => {
  const sb = (x: string) => 'V:\\ffw\\sandboxes\\sb1\\' + x;
  for (const [c, want] of [
    ['( cd X ); rm -rf j', [sb('j')]],
    ['(cd X) && rm -rf j', [sb('j')]],
    ['(cd X; rm -rf a); rm -rf b', [sb('X\\a'), sb('b')]],
    ['((cd X); rm -rf a); rm -rf b', [sb('a'), sb('b')]],
    ['( cd X ); cd Y; rm -rf j', [sb('Y\\j')]],
    ['{ cd X; }; rm -rf j', [sb('X\\j')]],
    ['cd X | cat; rm -rf j', [sb('j')]],
    ['echo "a)"; rm -rf j', [sb('j')]],
    // A ) with no ( : the command is read flat, as main read it (review w8116).
    ['x); rm -rf j; rm -rf /v/ffw/tmp/k', [sb('j'), 'V:\\ffw\\tmp\\k']],
    // A cd in eval's string changes this shell's folder: forgotten, not guessed.
    ['eval "cd X"; rm -rf j', []],
    ['eval "rm -rf a"; rm -rf j', [sb('a'), sb('j')]],
    ['eval "echo cd"; rm -rf j', [sb('j')]],
    // Review w8093 medium 1: a ) after a quoted last word closes the subshell too.
    ['(cd repo && git commit -m "msg"); rm -rf build', [sb('build')]],
    ["(cd 'sub'); (cd x); rm -rf y", [sb('y')]],
    ['(cd "a b"); rm -rf y', [sb('y')]],
    ['(echo ")"; cd x); rm -rf y', [sb('y')]],
    // Review w8093 medium 2: $(( … )), $( … ) and a function's () are no subshell brackets.
    ['for i in 1 2; do n=$((n+1)); done; rm -rf build', [sb('build')]],
    ['x=$((1+2)); cd sub; rm -rf y', [sb('sub\\y')]],
    ['cd sub; f() { :; }; rm -rf y', [sb('sub\\y')]],
    ['x="$(basename "$(pwd)")"; cd sub; rm -rf y', [sb('sub\\y')]],
    ['(( n++ )); cd sub; rm -rf y', [sb('sub\\y')]],
    // Review w8093 low: a cd in one pipeline stage does not reach the next stage.
    ['cd sub | rm -rf x', [sb('x')]],
    // Review w8109 medium: a pipeline inside a subshell; its reset stays at the subshell's level.
    ['(cd repo && git log | head -5); rm -rf build', [sb('build')]],
    ['(cd repo && git log | head -5; rm -rf a); rm -rf build', [sb('repo\\a'), sb('build')]],
    ['(cd repo | cat); rm -rf build', [sb('build')]],
    ['cd sub; (cd repo && ls | cat) && rm -rf b', [sb('sub\\b')]],
    // Review w8109 low 2: a subshell as a pipeline's stage keeps its own cd inside it (as main did).
    ['ls | (cd a; rm -rf b)', [sb('a\\b')]],
    ['ls | (cd a; rm -rf b) | cat; rm -rf c', [sb('a\\b'), sb('c')]],
    ['{ cd a; rm -rf b; } | cat; rm -rf c', [sb('a\\b'), sb('c')]],
    // Review w8109 low 3: separators and brackets inside $( ), <( ), >( ), arr=( ) and backquotes are not this shell's.
    ['cd a; x=$(cd c && pwd); rm -rf b', [sb('a\\b')]],
    ['cd a; arr=(1 2 3); rm -rf b', [sb('a\\b')]],
    ['cd a; cat <(cd c; ls); rm -rf b', [sb('a\\b')]],
    ['cd a; diff <(ls) <(ls c); rm -rf b', [sb('a\\b')]],
    ['cd a; tee >(cd c; cat) </dev/null; rm -rf b', [sb('a\\b')]],
    ['cd a; echo "$(echo ")")"; rm -rf b', [sb('a\\b')]],
    ['cd a; x=`cd c; pwd`; rm -rf b', [sb('a\\b')]],
    ["cd a; echo '$(' ; rm -rf b", [sb('a\\b')]],
    ['cd a 2>&1; rm -rf b &>/dev/null', [sb('a\\b')]],
    ['rm -rf b 2>/dev/null > log; rm -rf c 2> err', [sb('b'), sb('c')]],
    // Review w8116 A: a ( inside a word (extglob) is no subshell, and its ) closes none.
    ['cd a; (cd c; [[ q == @(q|z) ]] && rm -rf x)', [sb('a\\c\\x')]],
    ['cd a; [[ $x == @(y|z) ]] && rm -rf d', [sb('a\\d')]],
    ['cd a; (cd c; [[ q == !(z) || q == +(q) ]]; rm -rf x); rm -rf y', [sb('a\\c\\x'), sb('a\\y')]],
    // Review w8116 B: a case command's patterns end in a bare ), so the whole command is read flat, as main read it.
    ['cd a; (cd c; case q in q) : ;; esac; rm -rf d)', [sb('a\\c\\d')]],
    ['cd a; { cd c; case q in (q) : ;; esac; rm -rf d; }', [sb('a\\c\\d')]],
    // Main reads `case q in q) cd c` as one command whose verb is case: the cd in a branch is not seen (worker-fence.md).
    ['case q in q) cd c ;; esac; rm -rf d', [sb('d')]],
    // Review w8119: 3, a case after then, do or else is still a case (read flat).
    ['cd a; if :; then case q in q) : ;; esac; fi; (cd c); rm -rf y', [sb('a\\c\\y')]],
    ['cd a; for x in 1; do case q in q) : ;; esac; done; (cd c); rm -rf y', [sb('a\\c\\y')]],
    // 1, `=(`, `<(` and `>(` inside double quotes are text, so what follows is read;
    ['cd a; git commit -m "tests fail =("; rm -rf y', [sb('a\\y')]],
    ['cd a; echo "a <( b"; rm -rf y; echo ">(" ; rm -rf z', [sb('a\\y'), sb('a\\z')]],
    // 2, a ( that never closes (in a word, a substitution, $'…' or backquotes): read flat.
    ['cd a; echo ${x:-(}; rm -rf y', [sb('a\\y')]],
    ['cd a; (cd c); echo $(foo; rm -rf y', [sb('a\\c\\y')]],
    ['cd a; (cd c); echo `foo; rm -rf y', [sb('a\\c\\y')]],
    // Brackets that close nothing, the wrong kind, or are left open: read flat too.
    ['(cd c; rm -rf d }; rm -rf e', [sb('c\\d'), sb('c\\e')]],
    ['(cd c; rm -rf d', [sb('c\\d')]],
    // Review w8116 C: a function's definition runs nothing; calling one whose body ran cd forgets the folder.
    ['cd a; f() { cd c; }; rm -rf x', [sb('a\\x')]],
    ['cd a; function f { cd c; }; rm -rf x', [sb('a\\x')]],
    ['cd a; f () ( cd c ); rm -rf x', [sb('a\\x')]],
    ['cd a; f() { cd c; }; f; rm -rf x; rm -rf /v/ffw/tmp/k', ['V:\\ffw\\tmp\\k']],
    ['cd a; f() { echo hi; }; f; rm -rf x', [sb('a\\x')]],
    ['cd a; f() { rm -rf x; }; rm -rf y', [sb('a\\x'), sb('a\\y')]],
    // Review w8116 D: ANSI-C quoting keeps the quotes in step.
    ["cd a; echo $'it\\'s ('; rm -rf b", [sb('a\\b')]],
  ] as [string, string[]][])
    // The structured reading alone; where it gives up, main's flat one (review w8119: the guard checks both).
    assert.deepEqual(structuredRmTargets(c, ctx) ?? flatRmTargets(c, ctx), want, c);
});

test('w8083 (review w8109): on a real junction, a subshell stage still finds the junction, and so does what main read (review w8119)', { skip: !win && 'mklink /J is Windows only' }, () => {
  const t = junctionTree();
  try {
    const at = { cwd: t.root };
    // The junction is tree\sub\j: rm -rf j runs in t.root, where there is no j.
    // Review w8119: main's flat reading is checked too, so main's refusal here stays (tree\sub\j, which bash does not delete).
    assert.equal(junctionRmScan('(cd tree/sub && git log | head -5); rm -rf j', at).found[0]?.link, t.junction);
    assert.deepEqual(junctionRmScan('cd tree; x=$(cd sub && pwd); rm -rf j', at).found, []);
    assert.equal(junctionRmScan('ls | (cd tree; rm -rf sub)', at).found[0]?.link, t.junction);
    assert.equal(junctionRmScan('(cd tree/sub && ls | cat); cd tree && rm -rf sub', at).found[0]?.link, t.junction);
    // Review w8116: A, an extglob's ) closes no subshell (no false refusal of tree\j, none found where bash deletes);
    assert.deepEqual(junctionRmScan('cd tree/sub; (cd ..; [[ q == @(q|z) ]] && rm -rf j)', at).found, []);
    assert.equal(junctionRmScan('cd tree; (cd sub; [[ q == @(q|z) ]] && rm -rf j)', at).found[0]?.link, t.junction);
    // B, a case pattern's ) inside a subshell: read flat, so the junction is found;
    assert.equal(junctionRmScan('cd tree; (cd sub; case q in q) : ;; esac; rm -rf j)', at).found[0]?.link, t.junction);
    // C, a function body's cd has not run.
    assert.equal(junctionRmScan('cd tree/sub; f() { cd ..; }; rm -rf j', at).found[0]?.link, t.junction);
    // Review w8119: 1 and 2, what follows an unclosed `=(` in quotes or `${x:-(}` is still read, as main read it.
    assert.equal(junctionRmScan('cd tree/sub; git commit -m "tests fail =("; rm -rf j', at).found[0]?.link, t.junction);
    assert.equal(junctionRmScan('cd tree/sub; echo ${x:-(}; rm -rf j', at).found[0]?.link, t.junction);
    assert.equal(junctionRmScan('cd tree; if :; then case q in q) : ;; esac; fi; (cd sub); rm -rf j', at).found[0]?.link, t.junction);
    assert.ok(fs.existsSync(path.join(t.target, 'keep.txt')), 'the scan deleted nothing');
  } finally {
    t.done();
  }
});

test('w8083 (review w8119): on a fuzz corpus, every folder main\'s reading names is checked, and nothing throws', () => {
  const pieces = ['cd a', 'cd c', 'cd ..', '(', ')', '{', '}', ';', ' | ', ' && ', ' || ', '\n', 'rm -rf x', 'rm -rf y', 'rm -r "z q"',
    '"', "'", '`', '=(', '<(', '$(', '$((', "$'", '${x:-(}', '@(q|z)', 'case q in q)', ';;', 'esac', 'f()', 'function g', 'g',
    'then', 'do', 'else', 'fi', 'done', '#', '\\', '2>&1', '> log', 'eval "cd b; rm -rf w"', 'bash -c "cd d && rm -rf v"', 'x=$(cd e)'];
  let seed = 8119;
  const rnd = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let k = 0; k < 3000; k++) {
    const parts: string[] = [];
    for (let m = 1 + rnd(12); m > 0; m--) parts.push(pieces[rnd(pieces.length)]);
    const c = parts.join(rnd(2) ? ' ' : '');
    const got = new Set(rmRecursiveTargets(c, ctx));
    for (const p of flatRmTargets(c, ctx)) assert.ok(got.has(p), `${JSON.stringify(c)} misses ${p}, which main checks`);
  }
});

test('w8083: a drive root as the target gets no rd command, whose quoted backslash bash would read as \\"', () => {
  const found = [{ target: 'V:\\', link: 'V:\\j', lstatLink: false }];
  for (const text of [junctionRmRefusal(found), junctionRmMessage(found), junctionRmUnfinishedNote(['V:\\'])]) {
    assert.match(text, /drive's root|the folders on it you made/, text);
    assert.doesNotMatch(text, /"V:\\"/, text);
  }
  assert.match(junctionRmRefusal([{ target: 'V:\\ffw\\tmp\\x', link: 'V:\\ffw\\tmp\\x\\j', lstatLink: false }]), /cmd \/\/c rd \/\/s \/\/q "V:\\ffw\\tmp\\x"/);
  // Review w8124: a trailing separator (`rm -rf a/`) is dropped from the advice, whose `"…\"` bash would read as `\"`.
  const slash = [{ target: 'V:\\ffw\\tmp\\x\\', link: 'V:\\ffw\\tmp\\x\\j', lstatLink: false }];
  for (const text of [junctionRmRefusal(slash), junctionRmMessage(slash), junctionRmUnfinishedNote(['V:\\ffw\\tmp\\x\\'])]) {
    assert.match(text, /cmd \/\/c rd \/\/s \/\/q "V:\\ffw\\tmp\\x"/, text);
    assert.doesNotMatch(text, /\\"/, text);
  }
  assert.match(junctionRmRefusal(slash), /Remove-Item -LiteralPath "V:\\ffw\\tmp\\x" -Recurse/);
});

test('w8083 (review w8124): main\'s folders are walked first, so the structured reading\'s cannot spend the budget main had', { skip: !win && 'mklink /J is Windows only' }, () => {
  const t = junctionTree();
  try {
    // ./sub is big and holds no link (the structured reading's folder); tree\sub holds the junction (main's folder).
    fs.mkdirSync(path.join(t.root, 'sub'));
    for (let k = 0; k < 150; k++) fs.writeFileSync(path.join(t.root, 'sub', `f${k}.txt`), '');
    const cmd = '(cd tree); rm -rf sub';
    assert.deepEqual(rmRecursiveTargets(cmd, { cwd: t.root }), [path.join(t.tree, 'sub'), path.join(t.root, 'sub')]);
    const scan = junctionRmScan(cmd, { cwd: t.root, maxEntries: 100 });
    assert.equal(scan.found[0]?.link, t.junction, 'main found it within this budget, and so must the PR');
    assert.deepEqual(scan.unfinished, [path.join(t.root, 'sub')]);
  } finally {
    t.done();
  }
});

test('w8083 (review w8132): a long one-line prefix neither spends the walk\'s time nor reads in quadratic time', { skip: !win && 'mklink /J is Windows only' }, () => {
  const t = junctionTree();
  try {
    // 140 KB on one line, each `#` and `(` mid-word: the old wordStart ran a regex over the whole word per character.
    for (const prefix of ['echo ' + 'a#'.repeat(70_000), 'echo ' + 'a(b)'.repeat(35_000), 'echo ' + '{ x; } '.repeat(20_000)]) {
      const cmd = `${prefix}; rm -rf tree`;
      const t0 = Date.now();
      shellTokens(cmd);
      const ms = Date.now() - t0;
      assert.ok(ms < 150, `${prefix.slice(0, 12)}…: read in ${ms} ms`);
      const scan = junctionRmScan(cmd, { cwd: t.root });
      assert.equal(scan.found[0]?.link, t.junction, `${prefix.slice(0, 12)}…: main found it, and so must the PR`);
    }
  } finally {
    t.done();
  }
});

test('w8083 (review w8146): an eval of 200,000 newlines is read in linear time, and a cd after newlines and spaces is still seen', { skip: !win && 'mklink /J is Windows only' }, () => {
  const t = junctionTree();
  try {
    for (const gap of ['\n'.repeat(200_000), '\n '.repeat(100_000)]) {
      const cmd = `eval "${gap}rm -rf tree"`;
      const t0 = Date.now();
      const got = rmRecursiveTargets(cmd, { cwd: t.root });
      const ms = Date.now() - t0;
      // About 300 ms on LothDesktop; quadratic, the same 200,000 newlines took over 30 s (review w8146: 37 s).
      assert.ok(ms < 3000, `${JSON.stringify(gap.slice(0, 2))} × ${gap.length}: read in ${ms} ms`);
      assert.deepEqual(got, [t.tree]);
      assert.equal(junctionRmScan(cmd, { cwd: t.root }).found[0]?.link, t.junction);
    }
  } finally {
    t.done();
  }
  // The cd check still sees a cd after blank lines and indentation, and forgets the folder.
  const x = (c: string) => (structuredRmTargets(c, ctx) ?? []).some((p) => /[\\/]x$/.test(p));
  for (const c of ['eval "\n\n  cd b\nrm -rf a"; rm -rf x', 'eval "if true; then\n\t cd b; fi"; rm -rf x']) assert.equal(x(c), false, c);
  assert.equal(x('eval "echo hi"; rm -rf x'), true, 'no cd in the eval: x is read in this folder');
});

test('w8083 (review w8141): an eval of 80,000 rm targets still finds main\'s junction (no RangeError from a spread push)', { skip: !win && 'mklink /J is Windows only' }, () => {
  const t = junctionTree();
  try {
    // The junction is tree\sub\j: main reads `(cd sub)` as a cd that stays, so it names tree\sub\j (the structured
    // reading tree\j). Spreading the union (about twice main's list) into push() threw a RangeError, and the scan's catch
    // lost main's junction with it.
    const names = Array.from({ length: 80_000 }, (_, k) => (k === 0 ? 'j' : `x${k}`));
    const cmd = `eval "cd '${t.root.replace(/\\/g, '/')}/tree'; (cd sub); rm -rf ${names.join(' ')}"`;
    const flat = flatRmTargets(cmd, { cwd: t.root });
    assert.ok(flat.includes(t.junction), 'main names tree\\sub\\j');
    const got = rmRecursiveTargets(cmd, { cwd: t.root });
    assert.ok(got.length >= flat.length, `${got.length} targets`);
    const scan = junctionRmScan(cmd, { cwd: t.root });
    assert.equal(scan.found[0]?.link, t.junction, 'main found it, and so must the PR');
  } finally {
    t.done();
  }
});

test('w8083: the worker prompt\'s rd form, run in Git Bash, deletes only the folder with a space in its name and keeps the target', { skip: !gitBash && 'needs Git Bash that starts, on Windows' }, async () => {
  const { diskHygiene } = await import('./agents.ts');
  const form = /`(cmd \/\/c rd [^`]+)`/.exec(diskHygiene('win32'))![1];
  assert.equal(form, 'cmd //c rd //s //q "$(cygpath -w "$TMPDIR/<name>")"');
  const t = junctionTree();
  try {
    const spaced = path.join(t.root, 'a b');
    fs.mkdirSync(path.join(t.root, 'a'));
    fs.writeFileSync(path.join(t.root, 'a', 'keep.txt'), 'keep');
    fs.mkdirSync(spaced);
    execFileSync('cmd.exe', ['/c', 'mklink', '/J', path.join(spaced, 'j'), t.target], { stdio: 'ignore' });
    execFileSync(gitBash!, ['-c', form.replace('<name>', 'a b')], { stdio: 'ignore', env: { ...process.env, TMPDIR: t.root.replace(/\\/g, '/') } });
    assert.ok(!fs.existsSync(spaced), 'the named folder is gone');
    assert.ok(fs.existsSync(path.join(t.root, 'a', 'keep.txt')), 'the sibling without the space is kept');
    assert.ok(fs.existsSync(path.join(t.target, 'keep.txt')), "the junction's target is kept");
  } finally {
    t.done();
  }
});

test('w6266: a refusal wins over the warning, and the warning is off where it is not asked for', async () => {
  const lines: string[] = [];
  const g = sandboxGuard({ sandboxId: 'sb1', sandboxPath: 'C:/ffsb/sb1', protectedPaths: ['C:/Users/dev/games/MyGame'], prBase: () => undefined, evidence: () => undefined, junctionRmWarn: true, log: (l) => lines.push(l) });
  const r = (await g(pre('rm -rf /c/Users/dev/games/MyGame', 'C:/ffsb/sb1') as never, 'x', { signal: new AbortController().signal })) as Out;
  assert.equal(r.hookSpecificOutput?.permissionDecision, 'deny');
  assert.equal(r.hookSpecificOutput?.additionalContext, undefined);
  assert.equal(lines.length, 0);
  const off = sandboxGuard({ sandboxId: 'sb1', sandboxPath: 'C:/ffsb/sb1', protectedPaths: [], prBase: () => undefined, evidence: () => undefined, platform: 'linux', log: (l) => lines.push(l) });
  assert.deepEqual(await off(pre('rm -rf x', 'C:/ffsb/sb1') as never, 'x', { signal: new AbortController().signal }), {});
});

test('w6266: the warning line crosses as a junctionRm signal only when it is one, one line, capped', () => {
  const line = 'junction rm warn (w6266, warn): s1 hit target="V:\\t" link="V:\\t\\j" lstatLink=false';
  assert.equal(junctionRmSignalLine({ line }), line);
  assert.equal(junctionRmSignalLine({ line: `${line}\nforged` }), `${line} forged`);
  assert.equal(junctionRmSignalLine({ line: `${line}${'x'.repeat(5000)}` })!.length, 4000);
  for (const bad of [undefined, null, 'x', { line: 7 }, { line: 'something else' }]) assert.equal(junctionRmSignalLine(bad), undefined);
  // w6815: the remote branch delete audit line goes the same way (it was dropped here before, so it reached no log).
  // w8067: both outcomes of the enforce step's line cross too.
  for (const o of ['refused', 'warn']) assert.ok(junctionRmSignalLine({ line: `junction rm (w8067, ${o}): s1 hit target="V:\\t"` }));
  const audit = 'w6815 remote branch delete allowed: session=s1 sandbox=sb1 route=git-push repo=o/r branch=w1-a sha=' + 'a'.repeat(40);
  assert.equal(junctionRmSignalLine({ line: audit }), audit);
});

test("w11672: a real guard refusal's count line crosses as a junctionRm signal", async () => {
  const lines: string[] = [];
  const g = sandboxGuard({ sandboxId: 'sb1', sandboxPath: 'C:/ffsb/sb1', protectedPaths: [], session: '40ffdeed', prBase: () => undefined, evidence: () => undefined, log: (l) => lines.push(l), junctionRmWarn: false });
  const r = (await g(pre('powershell -c "Get-Process rustc | Stop-Process"', 'C:/ffsb/sb1') as never, 'x', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string } };
  assert.equal(r.hookSpecificOutput?.permissionDecision, 'deny');
  assert.deepEqual(lines, ['w11653 guard refusal [process-end] session 40ffdeed']);
  assert.equal(junctionRmSignalLine({ line: lines[0] }), lines[0]);
});

test('w6266: the daemon keeps a junctionRm signal in daemon.log and forwards it to the portal', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w6266-daemon-'));
  const probes = {
    stats: async () => ({}),
    usage: async () => ({ account: { email: 'someone@example.com', plan: 'Claude Max' }, reply: { subscription_type: 'max', rate_limits_available: false } }),
  } as unknown as Probes;
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'mx', token: 't', repoPath: root, appDir: root, tempDir: path.join(root, 'tmp'), maxEventsFile: null }, () => {
    throw new Error('no sessions here');
  }, probes);
  const inside = d as unknown as { events: import('node:events').EventEmitter; out: (m: unknown) => void };
  const sent: unknown[] = [];
  inside.out = (m) => sent.push(m);
  const logged: string[] = [];
  const realLog = console.log;
  console.log = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
  t.after(() => {
    console.log = realLog;
    d.shutdown();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const line = 'junction rm warn (w6266, warn): sess-1 hit target="V:\\t" link="V:\\t\\j" lstatLink=false';
  inside.events.emit('junctionRm', { info: { id: 'sess-1' } }, { line });
  inside.events.emit('junctionRm', { info: { id: 'sess-1' } }, { line: 'not a warning' });
  console.log = realLog;
  assert.equal(logged.filter((l) => l.includes('junction rm warn')).length, 1, logged.join('\n'));
  assert.ok(logged.some((l) => l.endsWith(line)));
  assert.ok(!logged.some((l) => l.includes('not a warning')));
  assert.deepEqual(sent.filter((m) => (m as { name?: string }).name === 'junctionRm')[0], { type: 'signal', name: 'junctionRm', sessionId: 'sess-1', arg: { line } });
});

test('w6266: the options a worker runs with send the guard\'s line to the sink the host gives, not to host.log', { skip: !win && 'mklink /J is Windows only' }, async () => {
  const t = junctionTree();
  const lines: string[] = [];
  try {
    const spec = { cwd: t.root, settingSources: ['user'], append: '', strictMcp: true, env: { CLAUDE_CODE_OAUTH_TOKEN: 'x' }, guard: { id: 'sb1', ownPath: t.root, protectedPaths: [] } } as unknown as LaunchSpec;
    const o = buildOptions(spec, {}, process.env, undefined, (l) => lines.push(l));
    const hook = o.hooks!.PreToolUse![0].hooks[0];
    const r = (await hook(pre('rm -rf tree', t.root) as never, 'x', { signal: new AbortController().signal })) as Out;
    assert.match(r.hookSpecificOutput?.additionalContext ?? '', /rd \/\/s \/\/q "/);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^junction rm \(w8067, warn\): .* hit target=/);
    // w8067: the portal's junctionRmFence "on" in the spec's guard refuses it; "warn" (above, and an older portal) warns.
    const on = buildOptions({ ...spec, guard: { ...spec.guard, junctionRmFence: 'on' } } as LaunchSpec, {}, process.env, undefined, (l) => lines.push(l));
    const r2 = (await on.hooks!.PreToolUse![0].hooks[0](pre('rm -rf tree', t.root) as never, 'x', { signal: new AbortController().signal })) as Out;
    assert.equal(r2.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(lines[1], /^junction rm \(w8067, refused\): /);
  } finally {
    t.done();
  }
});
