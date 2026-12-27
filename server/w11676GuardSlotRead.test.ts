import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkShell, readRemotes, sandboxGuard, type RemotesUnread, type ShellContext } from './guard.ts';
import { agyShell, toolInputOf, toolNameOf } from './agyQuery.ts';
import { OWNER_ONLY_REPOS } from './githubAuthority.ts';

// w11676: a worker's push from the ffu build folder it holds, on Windows and on a computer whose git is slow for a moment.
const FF = 'https://github.com/Final-Factory/ff-factory.git';
const FFU = 'https://github.com/Final-Factory/ffu.git';
const SLOT = 'F:/w/ffu-sandboxes/slot2/ffu';
const FF_DIR = 'F:/w/ff';
const PLAIN = 'F:/w/agent3'; // no repository
const REPOS: Record<string, string> = { [SLOT]: FFU, [FF_DIR]: FF };
const at = (dir: string) => path.posix.normalize(dir.replace(/\\/g, '/')).replace(/^f:/, 'F:');
const remotes = (dir: string) => (REPOS[at(dir)] ? new Map([['origin', REPOS[at(dir)]]]) : undefined);
const base = { gameRepos: ['https://github.com/example-org/example-game.git'], ownerOnlyRepos: OWNER_ONLY_REPOS };
type Decision = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } | undefined;

/** What the guard answers for a command a Gemini worker sends, as agyQuery hands it over on `platform`. */
async function gemini(command: string, platform: NodeJS.Platform): Promise<string> {
  const guard = sandboxGuard({ sandboxId: 'agent3', sandboxPath: PLAIN, protectedPaths: [], ...base, remotes, branch: () => 'feature', remoteRefs: (_u: string, refs: string[]) => new Map([[refs[0], 'a'.repeat(40)]]), env: { TEMP: 'F:/w/tmp' } } as never);
  const call = { toolCallId: 't1', kind: 'execute', title: command, rawInput: { CommandLine: command, WaitMsBeforeAsync: 10000 } } as never;
  const name = toolNameOf(call);
  const shell = agyShell(name, platform);
  const r = (await guard({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: toolInputOf(call), cwd: PLAIN, ...(shell ? { shell } : {}) } as never, 't1', { signal: new AbortController().signal })) as Decision;
  return r?.hookSpecificOutput?.permissionDecision === 'deny' ? (r.hookSpecificOutput.permissionDecisionReason ?? 'denied') : '';
}

const forms = (dir: string) => {
  const back = dir.replace(/\//g, '\\');
  return [
    `cd ${dir}; ff-pr push`,
    `Set-Location "${dir}"; ff-pr push`,
    `Set-Location -Path '${dir}'; ff-pr push`,
    `cd ${back}; ff-pr push`,
    `cd "${back}"; ff-pr push`,
    `Set-Location "${back}"; git push origin HEAD`,
    `git -C "${back}" push origin HEAD`,
  ];
};

test('a Gemini worker on Windows pushes from its build folder, whichever way it writes the path', async () => {
  for (const c of forms(SLOT)) assert.equal(await gemini(c, 'win32'), '', c);
});

test('the same forms stay refused for FF Factory\'s own repository and for a folder that is no repository', async () => {
  for (const c of [...forms(FF_DIR), ...forms('F:/w/nothing')]) assert.match(await gemini(c, 'win32'), /w8934/, c);
});

test('only agy\'s shell on Windows is read as PowerShell', () => {
  assert.equal(agyShell('Bash', 'win32'), 'PowerShell');
  assert.equal(agyShell('Bash', 'darwin'), undefined);
  assert.equal(agyShell('Bash', 'linux'), undefined);
  assert.equal(agyShell('Edit', 'win32'), undefined);
});

const reply = (o: Partial<{ code: number; stdout: string; stderr: string; timedOut: boolean }>) => ({ code: 128, stdout: '', stderr: '', ...o });

test('a git that runs out of time is asked once more, with longer', async () => {
  const limits: number[] = [];
  const r = await readRemotes(SLOT, async (_a, ms) => {
    limits.push(ms);
    return limits.length === 1 ? reply({ code: -1, timedOut: true }) : reply({ code: 0, stdout: `origin\t${FFU} (fetch)\norigin\t${FFU} (push)\n` });
  });
  assert.deepEqual([...r.remotes!], [['origin', FFU]]);
  assert.equal(limits.length, 2);
  assert.ok(limits[1] > limits[0]);
});

test('why the remotes are unknown is kept: busy, broken, or no repository', async () => {
  const read = async (o: Parameters<typeof reply>[0]) => {
    let calls = 0;
    const r = await readRemotes(SLOT, async () => (calls++, reply(o)));
    assert.equal(r.remotes, undefined);
    return [r.unread?.busy, calls];
  };
  assert.deepEqual(await read({ code: -1, timedOut: true, stderr: 'git: no answer' }), [true, 2]);
  assert.deepEqual(await read({ code: -1, stderr: 'host probe thread ended' }), [true, 2]);
  assert.deepEqual(await read({ stderr: 'fatal: refused by FF Factory (w6632): the scan timed out' }), [true, 2]);
  assert.deepEqual(await read({ stderr: "fatal: detected dubious ownership in repository at 'F:/w'" }), [false, 1]);
  assert.deepEqual(await read({ code: -1, stderr: 'spawn git ENOENT' }), [false, 1]);
  assert.deepEqual(await read({ stderr: "fatal: cannot change to 'F:/w': Permission denied" }), [false, 1]);
  assert.deepEqual(await read({ stderr: "fatal: cannot change to 'F:/w': No such file or directory" }), [undefined, 1]);
  assert.deepEqual(await read({ stderr: 'fatal: not a git repository (or any of the parent directories): .git' }), [undefined, 1]);
});

test('an unread folder is refused, and a busy computer is told to run the same command again', () => {
  const refusal = (unread: RemotesUnread | undefined, cmd = `cd ${SLOT}; ff-pr push`) => checkShell(cmd, { ...base, cwd: PLAIN, remotes: () => undefined, unread: () => unread, branch: () => 'feature', env: {}, ownerOnly: OWNER_ONLY_REPOS } as ShellContext) ?? '';
  for (const cmd of [`cd ${SLOT}; ff-pr push`, `cd ${SLOT}; git push origin HEAD`]) {
    const busy = refusal({ busy: true, why: 'no answer' }, cmd);
    assert.match(busy, /w8934/);
    assert.match(busy, /run the same command again/);
    assert.doesNotMatch(busy, /not a git repo/);
  }
  const broken = refusal({ busy: false, why: 'fatal: detected dubious ownership' });
  assert.match(broken, /w8934/);
  assert.match(broken, /dubious ownership/);
  assert.doesNotMatch(broken, /same command again|not a git repo/);
  assert.match(refusal(undefined), /is not a git repo it could read/);
});

test('a build folder leased through another portal\'s daemon is judged by the repository in it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffslot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const made = (name: string, url: string) => {
    const dir = path.join(root, 'ffu-sandboxes', name, 'ffu');
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' });
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', url], { stdio: 'ignore' });
    return dir.replace(/\\/g, '/');
  };
  const slot = made('slot2', FFU);
  const own = made('slot3', FF);
  // The lease names a session this daemon never started.
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: { slot2: { session: 'another-portals-session' } } }));
  const guard = sandboxGuard({ sandboxId: 'agent3', sandboxPath: root, protectedPaths: [], ...base, workerRoot: root, session: 'mine', env: {} } as never);
  const run = async (command: string) => ((await guard({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: root } as never, 't', { signal: new AbortController().signal })) as Decision)?.hookSpecificOutput?.permissionDecisionReason ?? '';
  assert.doesNotMatch(await run(`cd "${slot}" && ff-pr push`), /w8934/);
  assert.match(await run(`cd "${own}" && ff-pr push`), /w8934/);
  assert.match(await run(`cd "${root}" && ff-pr push`), /is not a git repo it could read/);
});

test('the guard\'s own lookup carries git\'s reason into the refusal', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffslot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'broken').replace(/\\/g, '/');
  fs.mkdirSync(dir);
  execFileSync('git', ['-C', dir, 'init', '-q'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, '.git', 'config'), '[core\n');
  const guard = sandboxGuard({ sandboxId: 'agent3', sandboxPath: root, protectedPaths: [], ...base, env: {} } as never);
  const r = (await guard({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: `cd "${dir}" && ff-pr push` }, cwd: root } as never, 't', { signal: new AbortController().signal })) as Decision;
  assert.match(r?.hookSpecificOutput?.permissionDecisionReason ?? '', /w8934/);
  assert.match(r?.hookSpecificOutput?.permissionDecisionReason ?? '', /git could not read .*broken: /);
});
