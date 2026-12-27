import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkFfuSlotGitWrite, gitReadOnly } from './ffuSlotGitGuard.ts';
import { sandboxGuard } from './guard.ts';
import { MEDIUM_AGENT_VAR } from '../machine/mediumFolders.ts';

/**
 * w9993: a non-holder's `git checkout <rev>` in a held ffu slot rewrote the holder's files and index on beast (2026-12-19): the
 * slot's reference-transaction hook refused only the HEAD move, after the tree update. The PreToolUse guard now refuses it
 * before git runs. These tests use a fixture install folder with a real git checkout as slot1, never a real slot.
 */

const HOLDER = 'hold1111';
const OTHER = 'othr2222';

function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  return { code: r.status ?? 1, out: (r.stdout ?? '').trim(), err: r.stderr ?? '' };
}
function must(cwd: string, ...args: string[]) {
  const r = git(cwd, ...args);
  assert.equal(r.code, 0, `git ${args.join(' ')}: ${r.err}`);
  return r.out;
}

/** An install folder with ffu-sandboxes/slot1/ffu, held by HOLDER on branch feat, and an ffu-slot shim on the PATH. */
function machine(t: { after: (f: () => void) => void }, o: { repo?: boolean; holder?: string } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w9993-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const slot = path.join(root, 'ffu-sandboxes', 'slot1');
  const co = path.join(slot, 'ffu');
  fs.mkdirSync(co, { recursive: true });
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: o.holder ?? HOLDER, branch: 'feat', takenAt: 0 }] }));
  fs.writeFileSync(path.join(slot, 'holder'), `holder ${o.holder ?? HOLDER}\nbranch feat\n`);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ffu-slot'), '#!/bin/sh\n');
  const tmp = path.join(root, 'tmp', 'ffa-1');
  fs.mkdirSync(tmp, { recursive: true });
  const sandbox = path.join(root, 'sandboxes', 'agent-work', 'agent1');
  fs.mkdirSync(sandbox, { recursive: true });
  const env = { TMPDIR: tmp, HOME: path.join(root, 'home'), PATH: [bin, '/usr/bin'].join(path.delimiter), SLOT: co };
  if (o.repo) {
    must(co, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(co, 'a.txt'), 'main\n');
    must(co, 'add', '.');
    must(co, 'commit', '-qm', 'main');
    must(co, 'checkout', '-qb', 'feat');
    fs.writeFileSync(path.join(co, 'a.txt'), 'the holder\'s committed work\n');
    fs.writeFileSync(path.join(co, 'feat.rs'), '// feat\n');
    must(co, 'add', '.');
    must(co, 'commit', '-qm', 'feat');
    // the holder's work in progress: an edit and a new file
    fs.writeFileSync(path.join(co, 'feat.rs'), '// feat, being edited\n');
    fs.writeFileSync(path.join(co, 'wip.txt'), 'untracked\n');
  }
  return { root, co, sandbox, env, ctx: (session: string) => ({ env, root, session }) };
}

const fwd = (p: string) => p.replace(/\\/g, '/');
/** Git Bash's spelling of a Windows path (`/v/ffw/...`); a posix path stays as it is. */
const bashForm = (p: string) => fwd(p).replace(/^([A-Za-z]):/, (_m, d: string) => `/${d.toLowerCase()}`);

test('w9993: read-only git subcommands pass, writes and unknown ones do not', () => {
  for (const [sub, args] of [
    ['status', ['--short']], ['log', ['--oneline']], ['diff', []], ['show', ['HEAD']], ['fetch', ['origin']], ['rev-parse', ['HEAD']],
    ['branch', []], ['branch', ['--show-current']], ['branch', ['-a', '--contains', 'abc']], ['tag', []], ['tag', ['-l', 'v*']],
    ['stash', ['list']], ['stash', ['show', '-p']], ['worktree', ['list']], ['remote', ['-v']], ['remote', ['get-url', 'origin']],
    ['config', ['--get', 'user.name']], ['config', ['user.name']], ['config', ['get', 'user.name']], ['clean', ['-n']], ['apply', ['--check', 'x.patch']],
    ['checkout', ['-h']], [undefined, []], ['reflog', []], ['symbolic-ref', ['HEAD']],
  ] as const)
    assert.equal(gitReadOnly(sub, [...args]), true, `${sub} ${args.join(' ')}`);
  for (const [sub, args] of [
    ['checkout', ['main']], ['checkout', ['-q', '--detach', 'origin/main']], ['checkout', ['--', 'a.txt']], ['switch', ['main']], ['reset', ['--hard', 'main']],
    ['reset', []], ['restore', ['.']], ['stash', []], ['stash', ['pop']], ['stash', ['push', '-u']], ['clean', ['-fdx']], ['add', ['.']],
    ['commit', ['-m', 'x']], ['merge', ['main']], ['pull', []], ['rebase', ['main']], ['cherry-pick', ['abc']], ['rm', ['a.txt']], ['mv', ['a', 'b']],
    ['read-tree', ['main']], ['update-index', ['--refresh']], ['apply', ['x.patch']], ['branch', ['-D', 'x']], ['branch', ['newb']], ['tag', ['v1']],
    ['config', ['user.name', 'x']], ['remote', ['set-url', 'origin', 'x']], ['worktree', ['add', 'x']], ['sparse-checkout', ['set', 'x']], ['lfs', ['pull']],
    ['some-alias', []], ['symbolic-ref', ['HEAD', 'refs/heads/x']],
  ] as const)
    assert.equal(gitReadOnly(sub, [...args]), false, `${sub} ${args.join(' ')}`);
});

test('w9993: a non-holder\'s git write in a held slot is refused, in every path spelling and form', (t) => {
  const m = machine(t);
  const co = m.co;
  const elsewhere = path.join(m.root, 'tmp', 'ffa-1');
  const refused: [string, string | undefined][] = [
    // the beast incident, as typed
    [`cd ${fwd(co)} && git checkout -q --detach origin/main`, elsewhere],
    [`cd "${co}" && git checkout main`, elsewhere],
    [`cd ${bashForm(co)} && git switch main`, elsewhere],
    [`git -C ${fwd(co)} reset --hard origin/main`, elsewhere],
    [`git -C "${co}" restore --staged --worktree .`, elsewhere],
    [`git -C ${bashForm(co)} stash`, elsewhere],
    [`git -C ${fwd(path.dirname(co))} -C ffu checkout main`, elsewhere],
    [`git --git-dir=${fwd(co)}/.git --work-tree=${fwd(co)} checkout main -- a.txt`, elsewhere],
    [`GIT_WORK_TREE=${fwd(co)} git checkout main`, elsewhere],
    [`pushd ${fwd(co)} && git clean -fdx`, elsewhere],
    [`Set-Location ${co}; git reset --hard`, elsewhere],
    [`cd "$SLOT" && git checkout main`, elsewhere],
    [`cd ${fwd(path.dirname(co))} && cd ffu && git stash pop`, elsewhere],
    [`git status && git checkout main`, co],
    [`git checkout main`, path.join(co, 'crates')],
    [`echo go; git -c core.hooksPath=/dev/null checkout main`, co],
    [`git commit -am "checkout main" && git checkout main`, bashForm(co)],
  ];
  for (const [cmd, cwd] of refused) {
    const why = checkFfuSlotGitWrite(cmd, cwd, m.ctx(OTHER));
    assert.match(why ?? '', /ffu-slot: refused: `git [a-z]+` in ffu slot slot1 .*which session hold1111 holds.*w9993: refused before git runs/s, `${cmd} (cwd ${cwd})`);
  }
  // the holder runs the very same commands
  for (const [cmd, cwd] of refused) assert.equal(checkFfuSlotGitWrite(cmd, cwd, m.ctx(HOLDER)), undefined, `holder: ${cmd}`);
});

test('w9993: read-only git, git elsewhere, and a take of the session\'s own slot pass a non-holder', (t) => {
  const m = machine(t);
  const co = m.co;
  const elsewhere = path.join(m.root, 'tmp', 'ffa-1');
  for (const [cmd, cwd] of [
    [`cd ${fwd(co)} && git status --short && git log --oneline -5 && git diff HEAD~1 && git show HEAD --stat`, elsewhere],
    [`git -C ${fwd(co)} fetch origin && git -C ${fwd(co)} branch --show-current && git -C ${fwd(co)} stash list`, elsewhere],
    [`git status`, co],
    [`git checkout main`, elsewhere],
    [`git -C ${fwd(elsewhere)} reset --hard`, co],
    [`cd ${fwd(co)} && cd ${fwd(elsewhere)} && git checkout main`, elsewhere],
    [`eval "$(ffu-slot take --branch mine)" && git checkout -q mine`, co],
    [`cd "$UNSET_VAR" && git checkout main`, co],
    [`git log --grep "git checkout main" -- ${fwd(co)}`, elsewhere],
    [`echo "cd ${fwd(co)} && git checkout main"`, elsewhere],
    [`gh pr create --body "git -C ${fwd(co)} checkout main"`, elsewhere],
  ] as const)
    assert.equal(checkFfuSlotGitWrite(cmd, cwd, m.ctx(OTHER)), undefined, `${cmd} (cwd ${cwd})`);
});

test('w9993: a released slot is refused too; the escapes leave the command alone', (t) => {
  const freed = machine(t, { holder: '' });
  assert.match(checkFfuSlotGitWrite(`git -C ${fwd(freed.co)} checkout main`, freed.root, freed.ctx(OTHER)) ?? '', /which no session holds/);
  const m = machine(t);
  const cmd = `git -C ${fwd(m.co)} checkout main`;
  assert.equal(checkFfuSlotGitWrite(cmd, m.root, { ...m.ctx(OTHER), session: undefined }), undefined, 'no session');
  assert.equal(checkFfuSlotGitWrite(cmd, m.root, { ...m.ctx(OTHER), env: { ...m.env, [MEDIUM_AGENT_VAR]: 'on' } }), undefined, 'an agent outside the fences');
  assert.equal(checkFfuSlotGitWrite(cmd, m.root, { ...m.ctx(OTHER), env: { ...m.env, PATH: '' } }), undefined, 'no ffu-slot command');
  // a slot folder under another install's root is not this machine's slot
  const away = machine(t);
  assert.equal(checkFfuSlotGitWrite(`git -C ${fwd(away.co)} checkout main`, m.root, m.ctx(OTHER)), undefined, 'another root');
});

/** What a slot holds: HEAD, the branch, the index, the status, and every file's text. */
function snapshot(co: string) {
  const files = Object.fromEntries(['a.txt', 'feat.rs', 'wip.txt'].map((f) => [f, fs.existsSync(path.join(co, f)) ? fs.readFileSync(path.join(co, f), 'utf8') : null]));
  return { head: must(co, 'rev-parse', 'HEAD'), branch: must(co, 'branch', '--show-current'), index: must(co, 'ls-files', '-s'), status: must(co, 'status', '--porcelain=v1', '-uall'), stash: must(co, 'stash', 'list'), files };
}

test('w9993: through the whole guard, a non-holder\'s checkout, switch, reset --hard, restore and stash leave the held slot untouched; the holder\'s run', async (t) => {
  // each: the command a worker types (the guard judges it), the folder it types it in, and the git it runs when allowed
  const legs = (co: string, away: string): { name: string; cmd: string; cwd: string; run: string[]; changed: (s: ReturnType<typeof snapshot>) => boolean }[] => [
    { name: 'checkout --detach (the beast incident)', cmd: `cd ${fwd(co)} && git checkout -q --detach main`, cwd: away, run: ['checkout', '-q', '-f', '--detach', 'main'], changed: (s) => s.branch === '' && s.files['a.txt'] === 'main\n' },
    { name: 'switch', cmd: `git -C ${bashForm(co)} switch -f main`, cwd: away, run: ['switch', '-q', '-f', 'main'], changed: (s) => s.branch === 'main' },
    { name: 'reset --hard', cmd: `git -C "${co}" reset --hard main`, cwd: away, run: ['reset', '-q', '--hard', 'main'], changed: (s) => s.files['a.txt'] === 'main\n' && s.files['feat.rs'] === null },
    { name: 'restore', cmd: 'git restore --source main --staged --worktree a.txt', cwd: co, run: ['restore', '--source', 'main', '--staged', '--worktree', 'a.txt'], changed: (s) => s.files['a.txt'] === 'main\n' },
    { name: 'stash', cmd: `cd ${fwd(co)}; git stash`, cwd: away, run: ['stash', '-q'], changed: (s) => s.stash !== '' && s.files['feat.rs'] === '// feat\n' },
    { name: 'checkout -- <path>', cmd: `cd ${fwd(co)} && git checkout main -- a.txt`, cwd: away, run: ['checkout', 'main', '--', 'a.txt'], changed: (s) => s.files['a.txt'] === 'main\n' },
  ];
  for (const who of [OTHER, HOLDER]) {
    for (const leg of legs('', '')) {
      const m = machine(t, { repo: true });
      const l = legs(m.co, path.join(m.root, 'tmp', 'ffa-1')).find((x) => x.name === leg.name)!;
      const guard = sandboxGuard({ sandboxId: 'lothdesktop/agent1', sandboxPath: m.sandbox, protectedPaths: [], prBase: () => undefined, evidence: () => undefined, workerRoot: m.root, env: m.env, session: who, ffuSlotEnforce: true });
      const out = (await guard({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: l.cmd }, cwd: l.cwd, session_id: who, transcript_path: '' } as never, 'u', { signal: new AbortController().signal })) as {
        hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      };
      const denied = out.hookSpecificOutput?.permissionDecision === 'deny';
      const before = snapshot(m.co);
      if (!denied) must(m.co, ...l.run); // the harness runs what the guard lets through
      const after = snapshot(m.co);
      if (who === OTHER) {
        assert.equal(denied, true, `${l.name}: a non-holder is refused`);
        assert.match(out.hookSpecificOutput?.permissionDecisionReason ?? '', /session hold1111 holds/);
        assert.deepEqual(after, before, `${l.name}: index and tree untouched`);
      } else {
        assert.equal(denied, false, `${l.name}: the holder is not refused (${out.hookSpecificOutput?.permissionDecisionReason ?? ''})`);
        assert.ok(l.changed(after), `${l.name}: the holder's command ran: ${JSON.stringify(after)}`);
      }
    }
  }
});

test('w9993: read-only git by a non-holder still passes the whole guard', async (t) => {
  const m = machine(t, { repo: true });
  const guard = sandboxGuard({ sandboxId: 'lothdesktop/agent1', sandboxPath: m.sandbox, protectedPaths: [], prBase: () => undefined, evidence: () => undefined, workerRoot: m.root, env: m.env, session: OTHER, ffuSlotEnforce: true });
  for (const command of [`cd ${fwd(m.co)} && git status --short`, `git -C ${fwd(m.co)} log --oneline -3`, `git -C ${fwd(m.co)} diff main`, `git -C ${fwd(m.co)} show HEAD --stat`, `git -C ${fwd(m.co)} fetch origin`]) {
    const out = (await guard({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: m.sandbox, session_id: OTHER, transcript_path: '' } as never, 'u', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string } };
    assert.notEqual(out.hookSpecificOutput?.permissionDecision, 'deny', command);
  }
  // "warn" (ffuSlotEnforce off) is the escape
  const warn = sandboxGuard({ sandboxId: 'lothdesktop/agent1', sandboxPath: m.sandbox, protectedPaths: [], prBase: () => undefined, evidence: () => undefined, workerRoot: m.root, env: m.env, session: OTHER, ffuSlotEnforce: false });
  const out = (await warn({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `git -C ${fwd(m.co)} checkout main` }, cwd: m.sandbox, session_id: OTHER, transcript_path: '' } as never, 'u', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string } };
  assert.notEqual(out.hookSpecificOutput?.permissionDecision, 'deny');
});
