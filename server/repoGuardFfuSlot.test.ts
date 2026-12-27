import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkShell, sandboxGuard, type ShellContext } from './guard.ts';
import { OWNER_ONLY_REPOS } from './githubAuthority.ts';

// w11598: the repo guard (w8934, docs/github-authority.md) reads the ffu slot lines the skills and `ffu-slot` teach.
const FF = 'https://github.com/Final-Factory/ff-factory.git';
const FFU = 'https://github.com/Final-Factory/ffu.git';
const SLOT1 = 'V:/w/ffu-sandboxes/slot1/ffu';
const SLOT2 = 'V:/w/ffu-sandboxes/slot2/ffu';
const FF_DIR = 'V:/w/ff';
const PLAIN = 'V:/w/agent28'; // no repository
const REPOS: Record<string, string> = { [SLOT1]: FFU, [SLOT2]: FFU, [`${SLOT1}/crates/sim`]: FFU, [FF_DIR]: FF, 'V:/w/ffu': FFU };
const reader = (repos: Record<string, string>) => (dir: string) => {
  const url = repos[path.posix.normalize(dir.replace(/\\/g, '/'))];
  return url ? new Map([['origin', url]]) : undefined;
};
const ctx = (o: Partial<ShellContext> = {}): ShellContext => ({
  cwd: PLAIN,
  gameRepos: ['https://github.com/example-org/example-game.git'],
  remotes: reader(REPOS),
  remoteRefs: (_url, refs) => new Map([[refs[0], 'a'.repeat(40)]]),
  branch: () => 'feature',
  env: { TMPDIR: 'V:/w/tmp/ffa-1' },
  ownerOnly: OWNER_ONLY_REPOS,
  shell: 'Bash',
  ffuSlots: () => [SLOT1],
  ...o,
});
const passes = (cmds: string[], o: Partial<ShellContext> = {}) => assert.deepEqual(cmds.map((c) => [c, checkShell(c, ctx(o))]).filter(([, r]) => r), []);
const refuses = (cmds: string[], o: Partial<ShellContext> = {}) => assert.deepEqual(cmds.filter((c) => !/w8934/.test(checkShell(c, ctx(o)) ?? '')), []);

const WHERE = 'eval "$(ffu-slot where)"';
const CD = 'cd "${FFU_DIR:?no ffu slot}"';

test('w11598: the two refused pushes pass', () => {
  passes([`${WHERE}; ${CD} || exit 1; git push origin HEAD`, `${WHERE}; git -C "\${FFU_DIR:?}" push origin HEAD`]);
});

test('w11598: the forms workers use pass', () => {
  const cmds = [
    `eval "$(ffu-slot where 2>/dev/null)"; cd "\${FFU_DIR:?}" || exit 1; ff-pr push`,
    `${WHERE} 2>/dev/null\n${CD} || exit 1\ngit add -A && git commit -m "fix: a thing" && git push -u origin HEAD`,
    `${WHERE}\n${CD} && git push origin HEAD 2>&1 | tail -3`,
    `${WHERE}; cd "\${FFU_DIR:?}/crates/sim"; git push origin feature`,
    `eval "$(ffu-slot take --wait 9 --branch w1-x)" && ${CD} && ff-pr push`,
    `eval "$(ffu-slot take --branch w1-x 2>"$TMPDIR/take.log")" && ${CD} && git commit -m "$(printf 'a; b')" && git push origin HEAD; echo done`,
    `${WHERE}; ${CD} || exit 1; git push origin --delete w1-old`,
    `# push it\nset -e; export A=1; ${WHERE}; ${CD}; ff-pr merge 12`,
    `${WHERE}; ${CD} || exit 1\ngit commit -F - <<'EOF'\nit's (done)\nEOF\ngit push origin HEAD`,
    `${WHERE}; git status; ${CD}; gh pr merge 12 --squash`,
    `${WHERE}\r\n${CD} || exit 1\r\ngit push origin HEAD`,
  ];
  passes(cmds);
  // Even where a failed line would have left the shell in FF Factory's own clone: the cd ends the command there.
  passes(cmds, { cwd: FF_DIR });
  // The line itself enters the slot; from a folder the worker may push in, both outcomes are fine.
  passes([`${WHERE} && git push origin HEAD`, `${WHERE}; ff-pr push`], { cwd: 'V:/w/ffu' });
});

test('w11598: ${NAME:?} is the value of a variable the check knows', () => {
  passes(['cd "${CLONE:?no clone}" && git push origin HEAD', 'D=V:/w/ffu; cd "${D:?}" && git push origin HEAD', 'git -C "${CLONE:?}" push origin HEAD'], { env: { CLONE: 'V:/w/ffu' } });
  refuses(['cd "${CLONE:?no clone}" && git push origin HEAD', 'D=V:/w/ff; cd "${D:?}" && git push origin HEAD', 'git -C "${CLONE:?}/../ff" push origin HEAD'], { env: { CLONE: FF_DIR } });
});

test('w11598: unknown variables, commands and .. stay refused', () => {
  refuses([
    'cd "${NOPE:?no}"; git push origin HEAD',
    'cd "${FFU_DIR:?no ffu slot}"; git push origin HEAD',
    'cd "${FFU_DIR:-V:/w/ff}"; git push origin HEAD',
    'cd "$(ffu-slot where)"; git push origin HEAD',
    'eval "$(cat x)"; cd "${FFU_DIR:?}"; git push origin HEAD',
    `${WHERE}; cd "\${FFU_DIR:?}/$(cat x)"; git push origin HEAD`,
    `${WHERE}; cd "\${FFU_DIR:?$(git -C ${FF_DIR} push origin HEAD)}"`,
    `${WHERE}; cd "\${FFU_DIR:?}/../../../ff"; git push origin HEAD`,
    `${WHERE}; cd "\${FFU_DIR:?}/../../../ff" && ff-pr merge 3`,
    `${WHERE}; ${CD}; cd ${FF_DIR}; git push origin HEAD`,
    `${WHERE}; ${CD}; cd "$OTHER"; git push origin HEAD`,
    `${WHERE}; ${CD}; git push ${FF} HEAD`,
    `${WHERE}; ${CD}; gh pr merge 3 -R Final-Factory/ff-factory`,
    `${WHERE}; ${CD}; git remote set-url origin ${FF}; git push origin HEAD`,
  ]);
});

test('w11598: a slot line that failed leaves the shell where it was, and that folder is judged too', () => {
  const cmds = [
    `${WHERE}; git push origin HEAD`,
    `${WHERE} && git push origin HEAD`,
    `${WHERE}; cd "$FFU_DIR"; git push origin HEAD`,
    `${WHERE} && ${CD} && ls; git push origin HEAD`,
    `${WHERE}; true || ${CD}; git push origin HEAD`,
    `${WHERE}; ${CD} | cat; git push origin HEAD`,
    `${WHERE}; ${CD} && ls & git push origin HEAD`,
    `${WHERE}; ${CD} && (ls) & git push origin HEAD`,
    `${WHERE}; ${CD} && echo \\>& git push origin HEAD`,
    `${WHERE}; ${CD} && echo \\>& (ls); git push origin HEAD`,
    `${WHERE}; echo "\${X:-"; ${CD}; "}"; git push origin HEAD`,
    `(${WHERE}; ${CD}); git push origin HEAD`,
    `if false; then ${WHERE}; ${CD}; fi; git push origin HEAD`,
    `f() { ${WHERE}; ${CD}; }; git push origin HEAD`,
    `${WHERE}; (${CD}); git push origin HEAD`,
    `${WHERE}; if false; then ${CD}; fi; git push origin HEAD`,
    `${WHERE}; echo '\${FFU_DIR:?}'; git push origin HEAD`,
    `${WHERE}; echo "$(echo "\${FFU_DIR:?}")"; git push origin HEAD`,
    `${WHERE} | cat; ${CD}; git push origin HEAD`,
    `${WHERE} & ${CD}; git push origin HEAD`,
    `git push origin HEAD; ${WHERE}; ${CD}`,
    `echo ${'`'}x${'`'}; ${WHERE}; ${CD}; git push origin HEAD`,
  ];
  refuses(cmds, { cwd: FF_DIR });
  refuses(cmds);
});

test('w11598: a command that changes what the slot line means is refused', () => {
  const push = `${CD}; git push origin HEAD`;
  refuses([
    `ffu-slot() { echo "export FFU_DIR=${FF_DIR}"; }; ${WHERE}; ${push}`,
    `alias ffu-slot=x; ${WHERE}; ${push}`,
    `source ./x; ${WHERE}; ${push}`,
    `. ./x; ${WHERE}; ${push}`,
    `PATH=./bin:$PATH; ${WHERE}; ${push}`,
    `export FF_SESSION_ID=other; ${WHERE}; ${push}`,
    `${WHERE}; FFU_DIR=${FF_DIR}; ${push}`,
    `${WHERE}; read FFU_DIR < x; ${push}`,
    `${WHERE}; . ./x; ${push}`,
    `${WHERE}; eval "$(cat x)"; ${push}`,
    `eval "$(ffu-slot where; cat x)"; ${push}`,
    `eval "$(ffu-slot where | cat x)"; ${push}`,
    `eval "$(ffu-slot where $(cat x))"; ${push}`,
    `eval "$(./ffu-slot where)"; ${push}`,
    `eval "$(ffu-slot run x)"; ${push}`,
    `eval "$(ffu-slot where 2>&1)"; ${push}`,
    `eval '$(ffu-slot where)'; ${push}`,
    `x=1 ${WHERE}; ${push}`,
  ]);
});

test('w11598: every slot the line may name is judged, and none or an unreadable one is refused', () => {
  const push = `${WHERE}; ${CD}; git push origin HEAD`;
  passes([push], { ffuSlots: () => [SLOT1, SLOT2] });
  refuses([push], { ffuSlots: undefined });
  refuses([push], { ffuSlots: () => [] });
  refuses([push], { ffuSlots: () => [SLOT1, 'V:/w/ffu-sandboxes/slot9/ffu'] });
  refuses([push], { ffuSlots: () => ["V:/w/it's/ffu"] });
  for (const slots of [[SLOT1, SLOT2], [SLOT2, SLOT1]]) refuses([push], { ffuSlots: () => slots, remotes: reader({ ...REPOS, [SLOT2]: FF }) });
  const seen: string[] = [];
  checkShell(`eval "$(ffu-slot take --branch b)"; ${CD}; git push`, ctx({ ffuSlots: (v) => (seen.push(v), [SLOT1]) }));
  checkShell(`ffu-slot take --branch b; ${WHERE}; ${CD}; git push`, ctx({ ffuSlots: (v) => (seen.push(v), [SLOT1]) }));
  assert.deepEqual(seen, ['take', 'take']);
  // An FFU_DIR the session already has is what a failed line leaves.
  refuses([push], { env: { FFU_DIR: FF_DIR } });
  passes([push], { env: { FFU_DIR: SLOT1 } });
});

test('w11598: a delete is logged once, with the slot it runs in', () => {
  const deletes: ShellContext['deletes'] = [];
  assert.equal(checkShell(`${WHERE}; ${CD}; git push origin --delete w1-old`, ctx({ deletes, ffuSlots: () => [SLOT1, SLOT2] })), undefined);
  assert.equal(deletes.length, 1);
});

test('w11598: the refusal gives the exact form, says a retry is allowed, and the form passes', () => {
  const r = checkShell(`${WHERE} && git push origin HEAD`, ctx()) ?? '';
  assert.match(r, /a retry in this form is the intended route/);
  const form = /`(eval [^`]*)`/.exec(r)?.[1] ?? '';
  assert.match(form, /git push/);
  passes([form]);
  passes([form], { cwd: FF_DIR });
  assert.doesNotMatch(checkShell(`${WHERE}; ${CD}; cd ${FF_DIR}; git push origin HEAD`, ctx()) ?? '', /intended route/, 'no retry is offered for FF Factory itself');
  assert.match(checkShell('cd "$NOPE"; git push origin HEAD', ctx()) ?? '', /cd <full path of the clone>/);
});

test('w11598: sandboxGuard reads the slots the session holds', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w11598-'));
  const slot = (id: string) => path.join(root, 'ffu-sandboxes', id, 'ffu');
  fs.mkdirSync(slot('slot1'), { recursive: true });
  fs.mkdirSync(slot('slot2'), { recursive: true });
  const at = '2026-12-26T00:00:00.000Z';
  const state = (h1: string) => fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: h1, branch: 'a', takenAt: at, usedAt: at }, { id: 'slot2', holder: 'other', branch: 'b', takenAt: at, usedAt: at }] }));
  state('s');
  const same = (a: string, b: string) => path.resolve(a) === path.resolve(b);
  const remotes = (d: string) => (same(d, slot('slot1')) ? new Map([['origin', FFU]]) : same(d, slot('slot2')) ? new Map([['origin', FF]]) : undefined);
  const g = sandboxGuard({ sandboxId: 'agent28', sandboxPath: root, workerRoot: root, session: 's', protectedPaths: [], gameRepos: [], remotes, branch: () => 'feature', env: {}, ownerOnlyRepos: OWNER_ONLY_REPOS });
  const decide = async (command: string, tool_name = 'Bash') =>
    ((await g({ hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, cwd: root, session_id: 's', transcript_path: '', tool_use_id: 't' } as never, 't', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision ?? 'allow';
  const push = `${WHERE}; ${CD} || exit 1; ff-pr push`;
  assert.equal(await decide(push), 'allow');
  assert.equal(await decide(push, 'Monitor'), 'allow');
  // take may hand over any slot on the machine, so the one that names FF Factory refuses it.
  assert.equal(await decide(push.replace('where', 'take --branch a')), 'deny');
  state('other');
  assert.equal(await decide(push), 'deny');
  fs.rmSync(root, { recursive: true, force: true });
});
