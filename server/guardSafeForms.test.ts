import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkShell, checkShellAsync, inNoRepository, refusalKind, rescueKept, sandboxGuard, type RescueProof, type ShellContext } from './guard.ts';
import { OWNER_ONLY_REPOS } from './githubAuthority.ts';
import { checkFfuSlotGitWrite, gitReadOnly, fullPath, isRescuePush, ownRescueBranch } from './ffuSlotGitGuard.ts';
import { withLiteralVars } from './shellLiterals.ts';
import { leftoversMain } from '../machine/leftovers.ts';

// w11653: safe commands the worker guards refused, let through by narrow rules, each beside what must stay refused.

const FF = 'https://github.com/Final-Factory/ff-factory.git';
const FFU = 'https://github.com/Final-Factory/ffu.git';
const SLOT = 'V:/w/ffu-sandboxes/slot1/ffu';
const PLAIN = 'V:/w/agent28';
const REPOS: Record<string, string> = { [SLOT]: FFU, 'V:/w/ff': FF, 'V:/w/ffu': FFU };
const SHA = 'a'.repeat(40);
const ctx = (o: Partial<ShellContext> = {}): ShellContext => ({
  cwd: PLAIN,
  gameRepos: ['https://github.com/example-org/example-game.git'],
  remotes: (dir) => {
    const url = REPOS[path.posix.normalize(dir.replace(/\\/g, '/'))];
    return url ? new Map([['origin', url]]) : undefined;
  },
  remoteRefs: (_u, refs) => new Map([[refs[0], SHA]]),
  branch: () => 'feature',
  env: { TMPDIR: 'V:/w/tmp/ffa-1' },
  ownerOnly: OWNER_ONLY_REPOS,
  shell: 'Bash',
  ffuSlots: () => [SLOT],
  noRepo: (d) => d === PLAIN,
  session: '40ffdeed',
  ...o,
});
const passes = (cmds: string[], o: Partial<ShellContext> = {}) => assert.deepEqual(cmds.map((c) => [c, checkShell(c, ctx(o))]).filter(([, r]) => r), []);
const refuses = (cmds: string[], o: Partial<ShellContext> = {}) => assert.deepEqual(cmds.filter((c) => !checkShell(c, ctx(o))), []);

test('w11653 item 1: a gh api header or path from a plain assignment passes', () => {
  passes([
    `H='Accept: application/vnd.github.raw'; gh api -H "$H" "repos/Final-Factory/ffu/contents/x"`,
    `H="Accept: application/vnd.github.raw"\ngh api -H "\${H}" repos/Final-Factory/ffu/contents/x | head -5`,
    `R=Final-Factory/ffu; gh api "repos/$R/pulls/5"`,
    `R=Final-Factory/ffu && N=5 && gh api repos/$R/pulls/$N --jq .title`,
    `set -euo pipefail; O=Final-Factory; echo hi; gh api "repos/$O/ffu/pulls"`,
    `R=Final-Factory/ffu; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
  ]);
});

test('w11653 item 1: the value is judged, so FF Factory and what cannot be read stay refused', () => {
  refuses([
    `R=Final-Factory/ff-factory; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `gh api -H "$H" -X PATCH "repos/Final-Factory/ff-factory/pulls/5" -f title=x`,
    `H='X-HTTP-Method-Override: PATCH'; gh api -H "$H" "repos/Final-Factory/ff-factory/pulls/5"`,
    `R=$(cat x); gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `R=Final-Factory/ffu; R=Final-Factory/ff-factory; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `R=Final-Factory/ffu; read R < x; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `R=Final-Factory/ffu; . ./x; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `R=Final-Factory/ffu; eval "$(cat x)"; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `R=Final-Factory/ffu; e\\val "$X"; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `R=Final-Factory/ffu & gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `false && R=Final-Factory/ffu; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `R=Final-Factory/ffu | cat; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `(R=Final-Factory/ffu); gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `if false; then R=Final-Factory/ffu; fi; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `R=Final-Factory/ffu gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `R='Final-Factory/ffu'; gh api -X PATCH 'repos/$R/pulls/5' -f title=x`,
    // Found by the independent review: each edited FF Factory's repository in a real bash while the guard read another.
    `R='Final-Factory/ffu/pulls/5?'; RX='Final-Factory/ff-factory/pulls/5?x'; gh api -X PATCH "repos/$RX:y" -f title=x`,
    `R=Final-Factory/ffu; RX=Final-Factory/ff-factory; gh api -X PATCH "repos/$RX:y/pulls/5" -f title=x`,
    `A='" "repos/Final-Factory/ffu/pulls/5'; gh api -X PATCH -f "title=$A" repos/Final-Factory/ff-factory/pulls/5`,
    ...[
      'printf -""v "R""1" Final-Factory/ff-factory;',
      'F=-v; P=R; printf "$F" "${P}1" Final-Factory/ff-factory;',
      'echo x\\ #; declare "R""1=Final-Factory/ff-factory"\n',
      'echo x\u00a0#; declare "R""1=Final-Factory/ff-factory"\n',
      'echo "${ . V:/w/x; }";',
      'echo "${(P)P::=Final-Factory/ff-factory}";',
      'echo "$P[R1=5]";',
      'Q=R1; : "${!Q:=x}";',
      'echo hi >$(. x);',
      'echo x | read R1;',
      'coproc x;',
    ].map((c) => `R1=Final-Factory/ffu; ${c} gh api -X PATCH "repos/$R1/pulls/5" -f title=x`),
    `R1=''; P=R; Q="\${P}1"; : "\${!Q:=-factory}"; gh api -X PATCH "repos/Final-Factory/ff$R1/pulls/5" -f title=x`,
    `P=../../ff-factory; gh api -X PATCH "repos/Final-Factory/ffu/$P/pulls/5" -f title=x`,
  ]);
});

test('w11666: a gh api read alone in a subshell, also in the background, takes the values set before it', () => {
  const R = 'R=Final-Factory/ffu; B=w1-x\n';
  passes([
    `${R}(gh api "repos/$R/compare/main...$B" --jq '"ahead \\(.ahead_by) behind \\(.behind_by)"') &`,
    `${R}(gh api "repos/$R/compare/main...$B" --jq .status) & (gh api "repos/$R/pulls/5") &\nwait`,
    `${R}( gh api "repos/$R/pulls/5" ); gh api "repos/$R/pulls/6"`,
    `${R}(gh api "repos/$R/pulls/5") && (gh api repos/$R/pulls/6) | head -5`,
  ]);
});

test('w11666: any other subshell, and a value the check cannot read, stay refused', () => {
  const R = 'R=Final-Factory/ffu; ';
  refuses([
    // A write, whichever way its flag is written, and FF Factory's own repository.
    ...['-X PATCH', '-XPATCH', '-iX PATCH', '"-X" PATCH', '--method PATCH', '-f title=x', '-F title=x', '--input x'].map((f) => `${R}(gh api ${f} "repos/$R/pulls/5") &`),
    'R=Final-Factory/ff-factory; (gh api -X PATCH "repos/$R/pulls/5" -f title=x) &',
    '(gh api -X PATCH "repos/Final-Factory/ff-factory/pulls/5" -f title=x) &',
    // The value is not certain.
    '(gh api "repos/$R/pulls/5") &',
    'R=$(cat x); (gh api "repos/$R/pulls/5") &',
    'R=Final-Factory/ffu & (gh api "repos/$R/pulls/5") &',
    '(R=Final-Factory/ffu; gh api "repos/$R/pulls/5") &',
    '(R=Final-Factory/ffu); (gh api "repos/$R/pulls/5") &',
    `${R}(read R < x; gh api "repos/$R/pulls/5") &`,
    `${R}(gh api "repos/$R/pulls/5"; gh api "repos/$R/pulls/6") &`,
    `${R}((gh api "repos/$R/pulls/5")) &`,
    `${R}(gh api "repos/$R/pulls/5") &> x`,
    `${R}(gh api "repos/$R/pulls/5") &| cat`,
    `${R}(gh api "repos/$R/pulls/5") > x &`,
    `${R}(gh api 'repos/$R/pulls/5') &`,
    // What follows a subshell is judged as before.
    `${R}(gh api "repos/$R/pulls/5") & R=Final-Factory/ff-factory; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
    `${R}(gh api "repos/$R/pulls/5"); eval "$(cat x)"; gh api -X PATCH "repos/$R/pulls/5" -f title=x`,
  ]);
});

test('w11653: withLiteralVars leaves every uncertain command as it was', () => {
  const same = [
    'A=x; printf -v A y; gh api "$A"',
    'A=x; declare A=y; gh api "$A"',
    'A=x; f() { :; }; gh api "$A"',
    'A=x; gh api "${A:-y}"',
    'A=x; gh api "$A[1]"',
    'A=x; gh api "$A:h"',
    'A=x; gh api "\\$A"',
    "A=x; gh api '$A'",
    'A=x; gh api "$(echo $A)"',
    "A='x y'; gh api $A",
    "A='*'; gh api $A",
    "A='a\nb'; gh api \"$A\"",
    "A='a\"b'; gh pr list \"$A\"",
    'A=x; gh pr merge "$A"',
    'IFS=x; A=x; gh api $A',
    'PATH=x; A=x; gh api $A',
    'path=x; gh api $path',
    'GH_REPO=x; gh api $GH_REPO',
    'A=x; : ${A:=y}; gh api $A',
    'A=x; gh api $A &',
    'gh api $A; A=x',
    'A=x; gh api $A$B[1]',
    'A="a b"; gh api "$A"',
    "A='; cd x ;'; gh api \"$A\"",
    'A=x; gh api x --input - <<E\n$A\nE',
    'A=x; # it\'s\ngh api $A',
    'A=x; gh ap\\\ni $A',
    'A==x; gh api $A',
    'A=a%2fb; gh api $A',
    'A=../x; gh api "$A"',
    "A='X-HTTP-Method-Override: PATCH'; gh api -H \"$A\" x",
    // Second review: a CR a shell off Windows keeps, a name zsh reads on past, a word zsh expands, a path inside a header.
    'A=x; echo x \\\r\nA=y; gh api "$A"',
    'A=x; gh api "$A"\r\n',
    'A=x; gh api "$A\u00e9"',
    'A=x; gh api $A\u00e9',
    'A=o/r:=ls; gh api $A',
    'A=-R; gh pr edit 5 --add-label "x $A o/r"',
    "A='Accept: x, -R'; gh api -H \"$A\" x",
    "A='Accept: repos/Final-Factory/ffu/pulls/5'; gh api -H \"$A\" x",
  ];
  for (const c of same) assert.equal(withLiteralVars(c), c);
  assert.equal(withLiteralVars('A=x; gh api "$A/${A}/$AB" \'$A\' $A'), 'A=x; gh api "x/x/$AB" \'$A\' x');
  assert.equal(withLiteralVars("H='Accept: b'; gh api -H \"$H\" y"), "H='Accept: b'; gh api -H \"Accept: b\" y");
  assert.equal(withLiteralVars('A=x; gh api $A | read B; A=y; gh api $A'), 'A=x; gh api x | read B; A=y; gh api $A');
  assert.equal(withLiteralVars("H='Accept: application/vnd.github+json, text/plain; q=0.5'; gh api -H \"$H\" y"), "H='Accept: application/vnd.github+json, text/plain; q=0.5'; gh api -H \"Accept: application/vnd.github+json, text/plain; q=0.5\" y");
  assert.equal(withLiteralVars('A=x\nA=y\ngh api \\\n  "$A" 2>&1 | head -5'), 'A=x\nA=y\ngh api \\\n  "y" 2>&1 | head -5');
});

// The bash that belongs to the git on PATH, never WSL's in System32.
const shell = (() => {
  if (process.platform !== 'win32') return 'bash';
  const top = path.resolve(spawnSync('git', ['--exec-path'], { encoding: 'utf8' }).stdout.trim(), '..', '..', '..');
  return [path.join(top, 'bin', 'bash.exe'), path.join(top, 'usr', 'bin', 'bash.exe')].find((b) => fs.existsSync(b));
})();

test('w11653: a filled-in value reads the same as the real shell gives it', { skip: !shell && 'no Git Bash beside git' }, () => {
  const bash = shell!;
  const cmds = [
    `H='Accept: a/b; q=1'; gh api -H "$H" "repos/o/r"`,
    `A=x B="y" C='$q'; gh api "$A-\${B}" $A/$A "$C" '$A' "it's $A"`,
    `A=x; gh api \\\n  "$A" '\\$A' --jq '.[] | "\\(.a)"'`,
    `A=1\nB=2 && gh api "a$A""$B"$A -f "x=\${A}"`,
    `A=a@b:c+e,f=g; gh api $A "$A"`,
  ];
  for (const c of cmds) {
    const run = (s: string) => spawnSync(bash, ['-s'], { input: `gh() { printf '<%s>' "$@"; }\n${s}\n`, encoding: 'utf8' }).stdout;
    const got = run(withLiteralVars(c));
    assert.ok(got.length > 5, c);
    assert.equal(got, run(c), c);
  }
});

test('w11653 item 2: gh pr edit with a plain repository variable passes; FF Factory and an unread one do not', () => {
  passes([
    `R=Final-Factory/ffu; gh pr edit 5 -R "$R" --body-file "$TMPDIR/b.md"`,
    `R='Final-Factory/ffu'\nN=5\ngh pr edit "$N" -R "$R" --title "a b"`,
    `gh pr edit "$N" -R Final-Factory/ffu --body-file "$F"`,
  ]);
  refuses([`R=Final-Factory/ff-factory; gh pr edit 5 -R "$R" --title x`, `gh pr edit 5 -R "$R" --title x`, `R=$(cat x); gh pr edit 5 -R "$R" --title x`]);
  const r = checkShell('gh pr edit 5 -R "$R" --title x', ctx()) ?? '';
  assert.match(r, /`gh pr edit <number> -R <owner>\/<repo> --body-file <file>`/);
  assert.equal(refusalKind(r), 'pr-edit-variable');
});

const WHERE = 'eval "$(ffu-slot where)"';

test('w11653 item 3: ff-pr push with $FFU_DIR passes from a folder in no repository', () => {
  passes([
    `${WHERE}; cd "$FFU_DIR" && ff-pr push`,
    `${WHERE}; cd "\${FFU_DIR}"; git push origin HEAD`,
    `${WHERE}; git -C "$FFU_DIR" push origin HEAD`,
    `${WHERE} && ff-pr push`,
    `eval "$(ffu-slot where --branch w1-x)"; ff-pr push --base main --title "x" --body-file "$TMPDIR/b.md"`,
  ]);
});

test('w11653 item 3: anywhere a failed line could reach another repository stays refused', () => {
  const cmds = [`${WHERE}; cd "$FFU_DIR" && ff-pr push; ff-pr push`, `${WHERE}; git push origin HEAD`];
  refuses(cmds, { cwd: 'V:/w/ff' });
  refuses(cmds, { noRepo: undefined });
  refuses(cmds, { env: { FFU_DIR: 'V:/w/ff' } });
  refuses(cmds, { env: { GIT_DIR: 'V:/w/ff/.git' } });
  refuses(cmds, { ffuSlots: () => [] });
  refuses([
    'cd "$FFU_DIR" && ff-pr push',
    // Found by the independent review: with no slot held, each pushed from another clone.
    ...['c""d docs; git push origin HEAD', 'c\\d docs && ff-pr push', 'git "-C" docs push origin HEAD', 'X=c; ${X}d docs; git push origin HEAD', 'rsync -a V:/w/ff/ .; ff-pr push', 'robocopy V:/w/ff . /e; ff-pr push', 'gh repo fork x/y --clone; ff-pr push', 'bash x.sh; ff-pr push', 'ff-pr push; ff-pr push', 'git push --repo=x origin HEAD', 'git push --receive-pack=x origin HEAD', 'ff-pr push "$(cd docs; git push)"'].map((c) => `${WHERE}; ${c}`),
    `cd V:/w/ff; ${WHERE}; git push origin HEAD`,
    `${WHERE}; cd V:/w/ff; git push origin HEAD`,
    `${WHERE}; cd $FFU_DIR; git push origin HEAD`,
    `${WHERE}; cd "$FFU_DIR/../ff"; git push origin HEAD`,
    `${WHERE}; git -C V:/w/ff push origin HEAD`,
    `${WHERE}; git clone ${FF} .; git push origin HEAD`,
    `${WHERE}; GIT_DIR=V:/w/ff/.git git push origin HEAD`,
    `${WHERE}; git push ${FF} HEAD`,
    `${WHERE}; gh pr merge 3 -R Final-Factory/ff-factory`,
  ]);
});

test('w11653 item 3: inNoRepository sees a clone, a worktree and a bare repository above the folder', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'w11653-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const sub = path.join(root, 'a', 'b');
  fs.mkdirSync(sub, { recursive: true });
  const base = await inNoRepository(root); // false only where the temp folder itself is in a clone
  assert.equal(await inNoRepository(sub), base);
  fs.writeFileSync(path.join(root, 'a', '.git'), 'gitdir: x');
  assert.equal(await inNoRepository(sub), false);
  fs.rmSync(path.join(root, 'a', '.git'));
  fs.writeFileSync(path.join(root, 'a', 'HEAD'), 'ref: x');
  fs.mkdirSync(path.join(root, 'a', 'objects'));
  assert.equal(await inNoRepository(sub), false);
  assert.equal(await inNoRepository(path.join(root, 'missing')), false);
  assert.equal(await inNoRepository('relative'), false);
  // The lookup answers later (never a blocking read in the daemon): the whole guard waits for it.
  const line = `${WHERE}; cd "$FFU_DIR" && ff-pr push`;
  assert.equal(await checkShellAsync(line, ctx({ noRepo: async () => true })), undefined);
  assert.ok(await checkShellAsync(line, ctx({ noRepo: async () => false })));
  assert.ok(await checkShellAsync(line, ctx({ noRepo: async () => Promise.reject(new Error('unread')) })));
});

const OWN = 'rescue/ffu-slot/slot2-40ffdeed-12345678';

test('w11653 item 5: a worker deletes its own rescue branch once the proof holds', async () => {
  const asked: string[] = [];
  const deletes: ShellContext['deletes'] = [];
  const o = { deletes, rescueProof: async (_d: string, url: string, b: string): Promise<RescueProof> => (asked.push(`${url} ${b}`), { sha: SHA, on: 'w1-x' }) };
  for (const c of [`cd V:/w/ffu && git push origin --delete ${OWN}`, `cd "V:/w/ffu" && git push origin --delete refs/heads/${OWN}`, `git -C V:/w/ffu push origin --delete ${OWN}`]) assert.equal(await checkShellAsync(c, ctx(o)), undefined, c);
  assert.deepEqual([...new Set(asked)], [`${FFU} ${OWN}`]);
  assert.deepEqual(deletes.map((d) => [d.branch, d.sha]), [[OWN, SHA]]);
});

test('w11653 item 5: no proof, another worker\'s, another prefix, another route or a second ref stays refused', async () => {
  const yes = { rescueProof: async (): Promise<RescueProof> => ({ sha: SHA, on: 'w1-x' }) };
  const at = 'cd V:/w/ffu && ';
  const other = 'rescue/ffu-slot/slot2-aaaaaaaa-12345678';
  for (const [c, o] of [
    [`${at}git push origin --delete ${OWN}`, {}],
    [`${at}git push origin --delete ${OWN}`, { rescueProof: async () => ({ why: 'not contained' }) }],
    [`${at}git push origin --delete ${OWN}`, { ...yes, session: undefined }],
    [`${at}git push origin --delete ${other}`, yes],
    [`${at}git push origin --delete rescue/x40ffdeedx`, yes],
    [`${at}git push origin --delete backup/slot2-40ffdeed-1`, yes],
    [`${at}git push origin --delete ${OWN} ${other}`, yes],
    [`${at}git push origin --delete ${OWN} w1-x`, yes],
    [`${at}git push origin --delete w1-x; git push origin --delete ${OWN}`, yes],
    [`${at}git push origin HEAD:w1-x --force; git push origin --delete ${OWN}`, yes],
    [`${at}git push ${FFU} --delete ${OWN}`, yes],
    [`git push origin --delete ${OWN}`, yes],
    // Found by the independent review: each moved the proof, or the push, after the proof was read.
    ...['gh pr merge 5 -R Final-Factory/ffu --squash --delete-branch', 'ff-pr merge 5', 'gh api -X DELETE repos/Final-Factory/ffu/git/refs/heads/side', 'git pu""sh origin --delete side', 'git remote set-url origin x', 'sleep 3600', 'git fetch origin', 'false && cd V:/w/ffu'].map((c) => [`${at}${c}; git push origin --delete ${OWN}`, yes]),
    [`${at}git push origin --delete ${OWN}; echo done`, yes],
    [`cd V:/w/ffu; git push origin --delete ${OWN}`, yes],
    [`cd V:/w/ffu && git -c remote.origin.pushurl=x push origin --delete ${OWN}`, yes],
    [`cd V:/w/ffu && GIT_DIR=x git push origin --delete ${OWN}`, yes],
    [`cd V:/w/ffu && echo rescue/other-11111111 | xargs git push origin --delete ${OWN}`, yes],
    [`cd V:/w/ffu && bash -c 'git push origin --delete ${OWN}'`, yes],
    [`cd V:/w/ffu && git push origin --delete ${OWN}`, { ...yes, env: { GIT_DIR: 'x' } }],
    [`cd V:/w/ffu && git push origin --delete ${OWN}`, { rescueProof: (async () => undefined) as never }],
    [`cd V:/w/ffu && git push origin --delete rescue/ffu-slot/slot1-11111111-bbbbbbbb/40ffdeed`, yes],
    // Second review: folders this guard and the shell read differently.
    [`cd "V:/w/ffu x" && git push origin --delete ${OWN}`, yes],
    [`cd 'V:/w/ffu x' && git push origin --delete ${OWN}`, yes],
    [`cd V:/w/link/../ffu && git push origin --delete ${OWN}`, yes],
    [`cd V:/w/ffu/x/.. && git push origin --delete ${OWN}`, yes],
    [`gh api -X DELETE repos/Final-Factory/ffu/git/refs/heads/${OWN}`, yes],
    [`cd V:/w/ff; git push origin --delete ${OWN}`, yes],
  ] as [string, Partial<ShellContext>][]) assert.ok(await checkShellAsync(c, ctx(o)), c);
  const r = (await checkShellAsync(`cd V:/w/ffu && git push origin --delete ${OWN}`, ctx({ rescueProof: async () => ({ why: 'not contained' }) }))) ?? '';
  assert.match(r, /not contained.*`git fetch origin` as a command of its own first.*`git push origin --delete refs\/heads\/rescue/);
  assert.equal(refusalKind(r), 'rescue-delete');
});

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', ['-c', 'user.email=t@users.noreply.github.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

test('w11653 items 5 and 6: a folder is written so that the guard and every shell read the same one', () => {
  const ok = (p: string, os: NodeJS.Platform) => new RegExp(`^${fullPath(os)}$`).test(p);
  for (const os of ['win32', 'darwin', 'linux'] as const) {
    for (const p of ['F:/w/a.b', '"F:/w/a"', "'F:/w/a'"]) assert.ok(ok(p, os), `${os} ${p}`);
    for (const p of ['F:/w/../a', '"F:/w/.."', '"F:/w a"', 'w/a', '~/a', '$X/a', '"F:/w/$X"', 'F:/w/{a,b}', 'F:/w/*', 'F:\\w', '"F:/w']) assert.ok(!ok(p, os), `${os} ${p}`);
    // `/tmp` is a mount in Git Bash, `/f/x` no folder in PowerShell.
    for (const p of ['/tmp/a', '/f/x', '"/usr/a"']) assert.equal(ok(p, os), os !== 'win32', `${os} ${p}`);
  }
});

test('w11653 item 5: rescueKept proves containment from the remote as it stands', async (t) => {
  // The git on the PATH: a Windows worker's account may not start the shell of the installed one, which a remote in a folder needs.
  const proof = (dir: string, url: string, branch: string) => rescueKept(dir, url, branch, undefined, 'git');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w11653-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const [remote, a, b] = ['r.git', 'a', 'b'].map((n) => path.join(root, n));
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'clone', '-q', remote, a);
  const commit = (dir: string, m: string) => (git(dir, 'commit', '-q', '--allow-empty', '-m', m), git(dir, 'rev-parse', 'HEAD'));
  commit(a, 'one');
  const kept = commit(a, 'two');
  git(a, 'push', '-q', 'origin', 'HEAD:main', `${kept}:refs/heads/${OWN}`);
  const lone = commit(a, 'three');
  git(a, 'push', '-q', 'origin', `${lone}:refs/heads/rescue/lone-40ffdeed`, `${lone}:refs/heads/backup/copy`, `${lone}:refs/heads/side`);
  git(a, 'fetch', '-q', 'origin');
  git(a, 'push', '-q', 'origin', `${lone}:refs/heads/Rescue-copy/x`);
  assert.deepEqual(await proof(a, remote, OWN), { sha: kept, on: 'main' });
  assert.deepEqual(await proof(a, remote, 'rescue/lone-40ffdeed'), { sha: lone, on: 'side' });
  // Another clone deletes the branch that kept it: this clone's tracking ref is stale and proves nothing; safety copies never do.
  git(root, 'clone', '-q', remote, b);
  git(b, 'push', '-q', 'origin', ':side');
  assert.match(JSON.stringify(await proof(a, remote, 'rescue/lone-40ffdeed')), /no other pushed branch/);
  assert.match(JSON.stringify(await proof(a, remote, 'rescue/gone')), /no branch of that name/);
  const later = commit(b, 'four');
  git(b, 'push', '-q', 'origin', `${later}:refs/heads/rescue/new-40ffdeed`);
  assert.match(JSON.stringify(await proof(a, remote, 'rescue/new-40ffdeed')), /does not have its commit/);
  assert.match(JSON.stringify(await proof(a, path.join(root, 'none.git'), OWN)), /one and the same address/);
  // A second push address (its branches could fake the proof), and a push address of its own.
  git(a, 'remote', 'set-url', '--add', '--push', 'origin', remote);
  assert.deepEqual(await proof(a, remote, OWN), { sha: kept, on: 'main' });
  git(a, 'remote', 'set-url', '--add', '--push', 'origin', path.join(root, 'fake.git'));
  assert.match(JSON.stringify(await proof(a, remote, OWN)), /one and the same address/);
  assert.match(JSON.stringify(await proof(a, path.join(root, 'fake.git'), OWN)), /one and the same address/);
  // Second review: git may take the address for another remote's name, or rewrite it once more; the push goes by the name.
  const fake = path.join(root, 'fake.git');
  git(root, 'clone', '-q', '--bare', remote, fake);
  git(b, 'push', '-q', fake, `${later}:refs/heads/side2`, `${later}:refs/heads/rescue/new-40ffdeed`);
  git(b, 'update-ref', 'refs/remotes/origin/side2', later);
  // As a file: address: git takes no remote name that starts with `/`, which a path does on macOS and Linux.
  const address = pathToFileURL(remote).href;
  git(b, 'remote', 'set-url', 'origin', address);
  git(b, 'config', `remote.${address}.url`, fake);
  assert.match(git(b, 'ls-remote', address), /side2/, 'the address alone reads the other repository');
  assert.match(JSON.stringify(await proof(b, address, 'rescue/new-40ffdeed')), /no other pushed branch/);
  git(b, 'remote', 'set-url', 'origin', path.join(root, 'none.git'));
  assert.match(JSON.stringify(await proof(b, path.join(root, 'none.git'), OWN)), /could not be read/);
});

test('w11653 item 6: format-patch reads only with --stdout; the rescue push has one form', () => {
  for (const args of [['a..b'], ['a..b', '>', 'x.patch'], ['a..b', '>x.patch', '2>', '/dev/null']]) assert.equal(gitReadOnly('format-patch', ['--stdout', ...args]), true, args.join(' '));
  for (const range of ['HEAD~1', `${SHA}..${SHA}`, 'origin/master..HEAD', 'HEAD^']) assert.equal(gitReadOnly('format-patch', ['--stdout', range]), true, range);
  // Second review: words a shell expands into options.
  for (const range of ['{HEAD~1,--no-stdout}', '$X', '$@', '@x', '`x`', '$(x)', '*', '"$X"']) assert.equal(gitReadOnly('format-patch', ['--stdout', range]), false, range);
  for (const args of [['a', '>', '--no-stdout'], ['a', '>', 'x', '--no-stdout'], ['a', 'b']]) assert.equal(gitReadOnly('format-patch', ['--stdout', ...args]), false, args.join(' '));
  for (const args of [['a..b'], ['--stdout', '-o', 'x', 'a..b'], ['--stdout', '-ox', 'a'], ['--stdout', '--output=x', 'a'], ['--stdout', '--output-directory', 'x'], ['--std', 'a'], ['--stdout', '--no-stdout', 'a'], ['--subject-prefix', '--stdout', 'a'], ['--stdout', '--no-stdout'], ['--stdout', 'a', '--no-stdout']]) assert.equal(gitReadOnly('format-patch', args), false, args.join(' '));
  assert.ok(ownRescueBranch(OWN, '40ffdeed'));
  for (const b of ['rescue/x40ffdeed', 'rescue/a/../40ffdeed', 'main', 'backup/40ffdeed', 'rescue/ffu-slot/slot1-11111111-bbbbbbbb/40ffdeed']) assert.ok(!ownRescueBranch(b, '40ffdeed'), b);
  const own = `push origin ${SHA}:refs/heads/${OWN}`;
  for (const c of [`git ${own}`, `git -C F:/s/ffu ${own}`, `cd "F:/s/ffu" && git ${own}`]) assert.ok(isRescuePush(c, '40ffdeed'), c);
  for (const rest of [['push', 'origin', `+${SHA}:refs/heads/${OWN}`], ['push', '--force', 'origin', `${SHA}:refs/heads/${OWN}`], ['push', '--no-verify', 'origin', `${SHA}:refs/heads/${OWN}`], ['push', 'origin', `HEAD:refs/heads/${OWN}`], ['push', 'origin', `:refs/heads/${OWN}`], ['push', 'origin', `${SHA}:refs/heads/main`], ['push', 'https://x/y', `${SHA}:refs/heads/${OWN}`], ['-c', 'core.hooksPath=x', 'push', 'origin', `${SHA}:refs/heads/${OWN}`]])
    assert.ok(!isRescuePush(`git ${rest.join(' ')}`, '40ffdeed'), rest.join(' '));
  // Second review: beside the push, each could turn the slot's own hook off.
  for (const c of [`unset FF_SESSION_ID; git ${own}`, `git() { :; }; git ${own}`, `git ${own}; git ${own}`, `export GIT_CONFIG_COUNT=1 && git ${own}`, `FF_SESSION_ID= git ${own}`, `git -c core.hooksPath=x ${own}`, `git ${own} && x`]) assert.ok(!isRescuePush(c, '40ffdeed'), c);
});

test('w11653 item 6: from a released slot only; a held one stays refused, by the guard and by the slot\'s own hook', (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'w11653-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const slot = path.join(root, 'ffu-sandboxes', 'slot1');
  const co = path.join(slot, 'ffu');
  const remote = path.join(root, 'r.git');
  fs.mkdirSync(co, { recursive: true });
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ffu-slot'), '#!/bin/sh\n');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(co, 'init', '-q', '-b', 'feat');
  git(co, 'remote', 'add', 'origin', remote);
  git(co, 'commit', '-q', '--allow-empty', '-m', 'one');
  const sha = git(co, 'rev-parse', 'HEAD');
  const hold = (holder: string) => fs.writeFileSync(path.join(slot, 'holder'), `holder ${holder}\nbranch feat\n`);
  const env = { PATH: [bin, '/usr/bin'].join(path.delimiter), TMPDIR: path.join(root, 'tmp') };
  const at = co.replace(/\\/g, '/');
  const judge = (cmd: string) => checkFfuSlotGitWrite(cmd, root, { root, session: '40ffdeed', env, mode: 'on' } as never);
  const own = `${sha}:refs/heads/${OWN}`;
  const push = `git -C ${at} push origin ${own}`;
  const hooks = path.resolve('machine/ffuSlotHooks').replace(/\\/g, '/');
  const real = (...args: string[]) => spawnSync('git', ['-c', `core.hooksPath=${hooks}`, ...args], { cwd: co, encoding: 'utf8', env: { ...process.env, FF_SESSION_ID: '40ffdeed' } });

  hold('othr2222');
  const held = judge(push) ?? '';
  assert.match(held, /which session othr2222 holds/);
  assert.notEqual(real('push', 'origin', own).status, 0, 'the hook refuses a held slot');

  hold('');
  assert.equal(judge(push), undefined);
  assert.equal(judge(`cd ${at} && git push origin ${own}`), undefined);
  assert.equal(judge(`git -C ${at} format-patch --stdout HEAD~1..HEAD > x.patch`), undefined);
  for (const c of [`git -C ${at} push origin feat`, `git -C ${at} push --force origin ${own}`, `GIT_SSH_COMMAND=x git -C ${at} push origin ${own}`, `unset FF_SESSION_ID; ${push}`, `git -C ${at} format-patch --stdout {HEAD~1,--no-stdout}`, `git -C ${at} format-patch HEAD~1`, `git -C ${at} commit -m x`]) {
    const r = judge(c) ?? '';
    assert.match(r, /which no session holds/, c);
    assert.match(r, /format-patch --stdout/);
    assert.equal(refusalKind(r), 'released-slot');
  }
  for (const spec of ['feat', `${sha}:refs/heads/main`, `${sha}:refs/heads/rescue/slot1-aaaaaaaa-1`, `HEAD:refs/heads/${OWN}`]) assert.notEqual(real('push', 'origin', spec).status, 0, spec);
  assert.notEqual(real('push', 'origin', own, `${sha}:refs/heads/rescue/two-40ffdeed`).status, 0, 'one branch a push');
  const ok = real('push', 'origin', own);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(git(remote, 'rev-parse', OWN), sha);
  // It stands now: moving it is no longer adding a copy.
  git(co, 'commit', '-q', '--allow-empty', '-m', 'two');
  assert.notEqual(real('push', 'origin', `${git(co, 'rev-parse', 'HEAD')}:refs/heads/${OWN}`).status, 0);
  assert.notEqual(real('push', 'origin', `:refs/heads/${OWN}`).status, 0);
});

test('w11653 item 4: ff-leftovers end <pid> ends that process of the session\'s own, and no other', async () => {
  let procs = [
    { pid: 300, ppid: 1, cmd: 'rustc a' },
    { pid: 301, ppid: 1, cmd: 'rustc b' },
    { pid: 400, ppid: 1, cmd: 'rustc other' },
  ];
  const owner = new Map([[300, 's1'], [301, 's1'], [400, 's2']]);
  const sent: number[] = [];
  const t = {
    platform: 'linux' as const,
    read: {
      procs: async () => procs,
      envs: async (pids: number[]) => new Map(pids.filter((p) => owner.has(p)).map((p) => [p, { session: owner.get(p)!, machine: 'm' }])),
      inspect: async (pids: number[]) => pids.map((pid) => ({ pid, startedAt: Date.now() - 60_000, cpuMs: 1 })),
    },
    signal: (pid: number) => {
      sent.push(pid);
      procs = procs.filter((p) => p.pid !== pid);
    },
    wait: async () => undefined,
  };
  const out: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  const run = async (...argv: string[]) => {
    out.length = 0;
    process.stdout.write = ((s: string) => (out.push(String(s)), true)) as typeof process.stdout.write;
    try {
      return await leftoversMain(argv, { FF_SESSION_ID: 's1', FF_MACHINE_ID: 'm' }, t as never);
    } finally {
      process.stdout.write = write;
    }
  };
  assert.equal(await run('end', '400'), 2);
  assert.match(out.join(''), /refused, and nothing was ended: pid 400/);
  assert.equal(await run('end', '300', '400'), 2);
  assert.equal(await run('end', 'rustc'), 2);
  assert.equal(await run('end', '-300'), 2);
  assert.deepEqual(sent, []);
  assert.equal(await run('end', '300'), 0);
  assert.deepEqual(sent, [300]);
  assert.match(out.join(''), /The rest of what your session started runs on/);
  assert.equal(await run('end'), 0);
  assert.deepEqual(sent, [300, 301]);
});

test('w11653 items 4 and 7: the refusals name the route, and each is counted in the log without its command', async () => {
  const lines: string[] = [];
  const g = sandboxGuard({ sandboxId: 'sb1', sandboxPath: 'C:/ffsb/sb1', protectedPaths: [], session: '40ffdeed', log: (l) => lines.push(l), junctionRmWarn: false, daemonReads: { dir: 'V:/w/daemon' } });
  const ask = async (command: string) => {
    const r = (await g({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'x', session_id: 's', transcript_path: '', cwd: 'C:/ffsb/sb1' } as never, 'x', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecisionReason?: string } };
    return r.hookSpecificOutput?.permissionDecisionReason ?? '';
  };
  assert.match(await ask('powershell -c "Get-Process rustc | Stop-Process" # hunter2'), /`ff-leftovers end <pid>` ends just that one/);
  const log = await ask('cd V:/w/daemon/logs && awk 1 daemon.log');
  const form = /`(tail -n 200 [^`]+)`/.exec(log)?.[1] ?? '';
  assert.equal(form, 'tail -n 200 "V:/w/daemon/logs/daemon.log"');
  assert.equal(await ask(form), '');
  assert.match(await ask('tail -n 200 "V:/w/daemon/daemon.json"'), /closed|Refused/);
  assert.deepEqual(lines.map((l) => /\[([\w-]+)\] session (\w+)$/.exec(l)?.slice(1)), [['process-end', '40ffdeed'], ['daemon-read', '40ffdeed'], ['daemon-read', '40ffdeed']]);
});
