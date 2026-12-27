/**
 * w11642: the portal's deploy, VM set-up and project set-up scripts talk to GitHub through a step that takes the vault's
 * token first (server/githubStep.ts; github_step in deploy/vm/guest/lib.sh), not with the computer's own login. This reads
 * every such script and fails on a git command that reaches a remote, a gh command or a use of gh's stored login that is not
 * such a step. A use that must stay goes in ALLOWED with its reason; one that is gone must leave it.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { firstToken, parseOptions } from './instance/new.ts';
import { instanceToken } from './instance/update-all.ts';

const ROOT = path.resolve(import.meta.dirname, '..');

const ALLOWED: { file: string; has: string; why: string }[] = [
  { file: 'deploy/vm/guest/fffctl', has: 'gh auth login --hostname', why: 'fffctl gh-login: gives a new VM its first login, before its vault has a token; the logged fallback after that' },
  { file: 'deploy/vm/guest/fffctl', has: 'gh auth setup-git', why: 'fffctl gh-login, as above' },
  { file: 'deploy/vm/guest/fffctl', has: 'gh auth status --hostname github.com 2>&1', why: 'fffctl gh-login, as above: shows whose login it is' },
  { file: 'deploy/vm/guest/fffctl', has: 'gh auth status --hostname github.com >/dev/null', why: 'fffctl state only reports whether that login is there' },
  { file: 'deploy/vm/guest/fffctl', has: 'gh-login) shift; cmd_gh_login', why: "fffctl's command table" },
  { file: 'deploy/vm/guest/install.sh', has: 'gh-login', why: 'the to-do list of a new VM names fffctl gh-login' },
  { file: 'deploy/vm/host/answers.sh', has: 'Install without GitHub for now', why: 'the question a first install asks; there is no vault yet' },
  { file: 'deploy/vm/host/guest.sh', has: 'gh-login', why: 'first-time set-up: the host hands the new VM its login; there is no vault yet' },
  { file: 'scripts/instance/new.ts', has: "const cloneArgs = ['clone'", why: 'the arguments of the step below it: github(...)' },
  { file: 'scripts/instance/update-all.ts', has: "d.git(i.app, ['fetch'", why: "realDeps' git makes every fetch a githubStepSync" },
  { file: 'scripts/instance/update-all.ts', has: "d.git(selfDir, ['fetch'", why: "realDeps' git makes every fetch a githubStepSync" },
  { file: 'scripts/instance/update-all.ts', has: "{ step: `${own?.name", why: "the step's own name, in that githubStepSync" },
  { file: 'server/setup.ts', has: "const args = ['clone'", why: 'the arguments of the step below it: mustGithub(...)' },
  { file: 'server/baseCloneRemoval.ts', has: "['git', 'ls-remote',", why: 'fffctl base-clone check|save|remove, run by hand (w11649): only asks GitHub which commits it has; its git starts as the portal account through safeGit, which takes every token out of the environment' },
  { file: 'scripts/update-steps.ps1', has: 'git @gitArgs', why: 'GitHubStep itself: plain git when server/githubStep.ts cannot run, and says so' },
  { file: 'scripts/republish-public.ps1', has: '', why: "run once by hand by the repositories' owner, who renames and creates repositories: no deploy, and no worker token may do it" },
];

function scripts(): string[] {
  const under = (dir: string) => (fs.readdirSync(path.join(ROOT, dir), { recursive: true, encoding: 'utf8' }) as string[]).map((f) => path.posix.join(dir, f.replaceAll('\\', '/')));
  return [...under('deploy/vm/guest'), ...under('deploy/vm/host'), ...under('scripts/instance'), ...fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => f.endsWith('.ps1')).map((f) => `scripts/${f}`), 'server/setup.ts', 'server/baseCloneRemoval.ts'].filter((f) => fs.statSync(path.join(ROOT, f)).isFile());
}

const REMOTE = '(?:clone|fetch|pull|push|ls-remote)';
const USES = [
  new RegExp(`\\bgit(?:_root|\\.exe)?['"]?,?\\s(?:[^;|&#]*[\\s'"(\\[])?${REMOTE}(?![\\w-])`), // git … fetch
  new RegExp(`\\[\\s*(?:'-C',[^\\]]*?,\\s*)?'${REMOTE}'`), // ['fetch', …]
  /(?:^|[\s;&|({'"`])gh(?:\.exe)?['"]?,?\s+\[?['"]?(?:auth|api|pr|repo|run|release|issue|workflow|secret)\b/,
  /gh-login\b|GH_CONFIG_DIR|\bhosts\.yml\b|git @\w+/,
];
const STEP = /\bgithub_step "|\b(?:github|mustGithub)\(|\bgithubStep(?:Sync)?\(|\bGitHubStep '/;
/** What only prints a command's name: a message, not a call. */
const MESSAGE = /\b(?:die|log|warn|echo|say|Tell|failed|push)\b\s*\(?\s*(?:"(?:[^"\\]|\\.)*"|`[^`]*`?|'[^']*')/g;

export function computerLoginUses(file: string, source: string): string[] {
  return source.split(/\r?\n/).filter((l) => {
    if (/^\s*(?:#|\/\/|\*|\/\*)/.test(l)) return false;
    const code = l.replace(MESSAGE, '');
    return !STEP.test(code) && USES.some((u) => u.test(code));
  }).map((l) => `${file}: ${l.trim()}`);
}

test('no deploy or set-up script uses a computer\'s own GitHub login outside a logged step, but for the listed ones', () => {
  const used = new Set<object>();
  const bad = scripts().flatMap((f) => computerLoginUses(f, fs.readFileSync(path.join(ROOT, f), 'utf8')).filter((l) => {
    const a = ALLOWED.filter((x) => x.file === f && l.includes(x.has));
    a.forEach((x) => used.add(x));
    return !a.length;
  }));
  assert.deepEqual(bad, [], `run it as a step that takes the vault's token first (github_step in lib.sh, server/githubStep.ts), or list it in ALLOWED with its reason:\n${bad.join('\n')}`);
  assert.deepEqual(ALLOWED.filter((a) => !used.has(a)), [], 'listed, but not there any more: take it out');
});

test('the check sees the ways these scripts are written', () => {
  for (const l of ['as_fff git -C "$BASE_PATH" fetch --prune origin', 'git_root clone --bare "$U" "$R"', 'x || git pull', "Step 'git fetch' { git fetch origin }", "sh('git', ['clone', '--quiet', url, dir])", "d.git(dir, ['fetch', 'origin'])", "run('git', ['-C', base, 'push'])", 'n=$(gh api repos/x/y)', "spawnSync('gh', ['pr', 'list'])", 'GH_CONFIG_DIR=/x gh_thing'])
    assert.equal(computerLoginUses('f', l).length, 1, l);
  for (const l of ['# git fetch origin', 'die "git fetch of $U failed"', 'github_step "app: fetch" git_root -C "$REPO" fetch origin', 'git -C "$x" status', "  Step 'git fetch' { GitHubStep 'git fetch' @('fetch', 'origin') }", 'git_root -C "$new" config remote.origin.fetch x'])
    assert.deepEqual(computerLoginUses('f', l), [], l);
});

test("new.ts: a new portal has no vault: the reason is given, and only a vault that is named is used", () => {
  const read = (config: string | undefined) => ({ label: `from ${config}`, env: {} });
  const none = firstToken(undefined, read);
  assert.match('missing' in none ? none.missing : '', /^first-time set-up: this portal has no vault yet/);
  assert.deepEqual(firstToken('/p/config.json', read), { label: 'from /p/config.json', env: {} });
  const o = parseOptions(['--name', 'a', '--project', 'A', '--repo', 'r', '--port', '8800', '--dir', '/d', '--vault-from', '/p/config.json']);
  assert.equal(o.vaultFrom, path.resolve('/p/config.json'));
});

test('update-all: an instance\'s own vault; for the updater, the first in the list with a token', () => {
  const read = (config: string | undefined) => (config?.includes('b') ? { label: 'b', env: {} } : { missing: `none in ${config}` });
  const at = (name: string) => ({ name, dir: `/${name}`, config: `/${name}.json` }) as never;
  assert.deepEqual(instanceToken([at('a')], {}, read), { missing: 'none in /a.json' });
  assert.deepEqual(instanceToken([at('a'), at('b')], {}, read), { label: 'b', env: {} });
  assert.deepEqual(instanceToken([], {}, read), { missing: 'no portal is in the instance list' });
});
