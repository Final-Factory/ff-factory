import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHECK_MS, LIGHT_DIR, LightFolders, onlyHere, unsavedWork, type GitRun } from '../machine/lightFolders.ts';
import { ancestorsKept, forgetAncestors, githubAsker, githubSlug, keepAncestorsIn, onGithub, type AskGithub, type GithubAnswer } from '../machine/onGithub.ts';
import { GITHUB_LATER, UNCHECKED } from '../shared/folderState.ts';
import { run } from './proc.ts';

beforeEach(() => {
  forgetAncestors();
});

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A light folder with a shallow clone of a remote whose branch `w770-work` is two commits past what the clone holds. */
function shallow(t: { after: (f: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-on-github-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'r.git');
  const full = path.join(root, 'full');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  for (const k of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) sh(bare, 'config', k, 'true');
  execFileSync('git', ['clone', '-q', bare, full], { stdio: 'ignore' });
  const commit = (dir: string, file: string): string => {
    fs.writeFileSync(path.join(dir, file), file);
    sh(dir, 'add', '.');
    sh(dir, 'commit', '-q', '-m', file);
    return sh(dir, 'rev-parse', 'HEAD');
  };
  sh(full, 'checkout', '-q', '-B', 'main');
  for (const f of ['one', 'two', 'three']) commit(full, f);
  sh(full, 'push', '-q', 'origin', 'main');
  const dir = path.join(root, LIGHT_DIR, 'agent1');
  const repo = path.join(dir, 'r');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['clone', '-q', '--depth=1', pathToFileURL(bare).href, repo], { stdio: 'ignore' });
  sh(repo, 'checkout', '-q', '-b', 'w770-work');
  const sha = commit(repo, 'mine');
  const calls: string[] = [];
  const pulls = new Map<string, number[]>();
  const gone = new Set<string>();
  /** GitHub, as measured on 2026-12-24: 422 for a commit it does not have, 404 where two share no history. */
  const github: AskGithub = async (p) => {
    calls.push(p);
    const known = (s: string) => {
      try {
        sh(bare, 'cat-file', '-e', `${s}^{commit}`);
        return true;
      } catch {
        return gone.has(s);
      }
    };
    const pr = /^repos\/o\/r\/commits\/(\w+)\/pulls/.exec(p);
    if (pr) return known(pr[1]!) ? { status: 200, body: (pulls.get(pr[1]!) ?? []).map((number) => ({ number })) } : { status: 422 };
    const [, tip, s] = /^repos\/o\/r\/compare\/(\w+)\.\.\.(\w+)\?/.exec(p)!;
    if (!known(s!)) return { status: 404 };
    const base = sh(bare, 'merge-base', tip!, s!);
    const ahead = Number(sh(bare, 'rev-list', '--count', `${tip}..${s}`));
    return { status: 200, body: { status: ahead ? 'diverged' : 'behind', ahead_by: ahead, merge_base_commit: { sha: base } } };
  };
  const ran: string[][] = [];
  const base: GitRun = async (cwd, a, env) => {
    ran.push(a);
    if (a[0] === 'remote' && a[1] === 'get-url') return { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' };
    return run('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...process.env, ...env } });
  };
  const withGithub = (ask: AskGithub, git = base): GitRun => Object.assign((...x: Parameters<GitRun>) => git(...x), { github: ask });
  const remove = (git: GitRun, o: { over?: true; retire?: boolean } = { over: true }, checkMs?: number) => new LightFolders({ root: () => root, git, places: async () => [], ...(checkMs === undefined ? {} : { checkMs }) }).remove('agent1', o);
  const objects = path.join(repo, '.git', 'objects');
  const files = () => fs.readdirSync(objects, { recursive: true }).map(String).sort();
  /** The branch as somebody pushed it on: `sha` is below its tip. */
  const pushOn = (branch = 'w770-work') => {
    sh(repo, 'push', '-q', pathToFileURL(bare).href, `HEAD:refs/heads/${branch}`);
    sh(full, 'fetch', '-q', 'origin');
    sh(full, 'checkout', '-q', '-B', branch, `origin/${branch}`);
    commit(full, 'later');
    sh(full, 'push', '-q', 'origin', branch);
  };
  return { root, bare, full, dir, repo, sha, commit, calls, pulls, github, base, withGithub, remove, files, pushOn, ran };
}
const over = () => ({ files: [], commits: [], commitCount: 0, made: [] });

for (const [name, o] of [['a finished worker\'s folder', { over: true }], ['a waiting worker\'s folder', { retire: true }], ['a plain delete', {}]] as const)
  test(`w11250: a commit below a branch's tip is saved, in a shallow clone too, and nothing is downloaded: ${name}`, async (t) => {
    const c = shallow(t);
    c.pushOn();
    await assert.rejects(c.remove(c.base, o), /delete refused/, 'git alone cannot tell');
    c.ran.length = 0;
    const before = c.files();
    assert.deepEqual(await onlyHere(c.dir, c.withGithub(c.github), over()), []);
    assert.deepEqual(c.files(), before);
    assert.match(await c.remove(c.withGithub(c.github), o), /^Deleted/);
    assert.ok(!c.ran.some((a) => a.includes('fetch')), 'no fetch');
  });

test('w11250: a branch of another name is found by the pull request, and by the request in its name', async (t) => {
  const c = shallow(t);
  c.pushOn('other');
  await assert.rejects(c.remove(c.withGithub(c.github)), /1 commit\(s\) its remotes do not have now/, 'nothing leads to it: it counts as unsaved');
  c.pulls.set(c.sha, [5]);
  sh(c.bare, 'update-ref', 'refs/pull/5/head', 'refs/heads/other');
  sh(c.bare, 'update-ref', '-d', 'refs/heads/other');
  assert.deepEqual(await onlyHere(c.dir, c.withGithub(c.github), over()), [], 'GitHub lists a pull request\'s commits after its branch is gone');
  sh(c.bare, 'update-ref', 'refs/heads/saved/w770-kept', 'refs/pull/5/head');
  sh(c.bare, 'update-ref', '-d', 'refs/pull/5/head');
  c.pulls.clear();
  forgetAncestors();
  assert.match(await c.remove(c.withGithub(c.github)), /^Deleted/);
});

test('w11250: a commit on no remote keeps the folder, with a mark, so its work is seen to', async (t) => {
  const c = shallow(t);
  const before = c.files();
  await assert.rejects(c.remove(c.withGithub(c.github)), (e: Error) => /1 commit\(s\) its remotes do not have now/.test(e.message) && /\[unsaved \w+\]/.test(e.message) && !e.message.includes(UNCHECKED));
  // A commit on top of a saved one is not saved with it.
  c.pushOn();
  c.commit(c.repo, 'newer');
  await assert.rejects(c.remove(c.withGithub(c.github)), /delete refused/);
  assert.ok(before.every((f) => c.files().includes(f)));
  assert.deepEqual(c.files().filter((f) => /tmp_/.test(f)), []);
});

test('w11250: a commit GitHub shows but no branch holds now is not saved, though a branch held it before', async (t) => {
  const c = shallow(t);
  c.pushOn();
  const git = c.withGithub(c.github);
  assert.deepEqual(await onlyHere(c.dir, git, over()), []);
  const asked = c.calls.length;
  assert.deepEqual(await onlyHere(c.dir, git, over()), []);
  assert.equal(c.calls.length, asked, 'an ancestor stays one: not asked twice');
  // Forced back, then deleted: the commit is still in the remote's store, as on GitHub.
  sh(c.bare, 'update-ref', 'refs/heads/w770-work', 'refs/heads/main');
  await assert.rejects(c.remove(git), /1 commit\(s\) its remotes do not have now/);
  sh(c.bare, 'update-ref', '-d', 'refs/heads/w770-work');
  await assert.rejects(c.remove(git), /1 commit\(s\) its remotes do not have now/);
  assert.ok(c.calls.length > asked);
});

test('w11250: when GitHub cannot be asked the folder stays and says why, with no mark', async (t) => {
  const c = shallow(t);
  c.pushOn();
  const down = c.withGithub(async () => ({ why: 'error connecting to api.github.com' }));
  const says = /could not be asked: error connecting to api\.github\.com/;
  await assert.rejects(c.remove(down), (e: Error) => says.test(e.message) && e.message.endsWith(UNCHECKED));
  await assert.rejects(c.remove(down, { retire: true }), says);
  await assert.rejects(c.remove(down, {}), says);
  await assert.rejects(c.remove(c.withGithub(async () => ({ status: 404 }))), (e: Error) => /does not show o\/r to this computer's login/.test(e.message) && e.message.endsWith(UNCHECKED));
  assert.ok(fs.existsSync(c.repo));
});

test('w11250: a fetch that is cut off leaves nothing in the clone, and the folder stays unchecked', async (t) => {
  const c = shallow(t);
  c.commit(c.full, 'four');
  sh(c.full, 'push', '-q', 'origin', 'main');
  const before = c.files();
  let cut = 0;
  const git: GitRun = async (cwd, a, env) => {
    if (!a.includes('fetch')) return c.base(cwd, a, env);
    cut++;
    fs.mkdirSync(path.join(env!.GIT_OBJECT_DIRECTORY!, 'pack'), { recursive: true });
    for (const f of ['tmp_pack_abc123', 'pack-1234.keep']) fs.writeFileSync(path.join(env!.GIT_OBJECT_DIRECTORY!, 'pack', f), 'half');
    return { code: -1, stdout: '', stderr: '', timedOut: true };
  };
  await assert.rejects(c.remove(c.withGithub(c.github, git)), (e: Error) => /newest commit of its default branch could not be read/.test(e.message) && e.message.endsWith(UNCHECKED));
  assert.equal(cut, 1);
  assert.deepEqual(c.files(), before);
});

test('w11250: work squashed into the trunk of a shallow clone is told, and the clone gets nothing', async (t) => {
  const c = shallow(t);
  fs.writeFileSync(path.join(c.full, 'mine'), 'mine');
  c.commit(c.full, 'mine');
  c.commit(c.full, 'five');
  sh(c.full, 'push', '-q', 'origin', 'main');
  const before = c.files();
  assert.deepEqual(await onlyHere(c.dir, c.withGithub(c.github), over()), []);
  assert.deepEqual(c.files(), before);
});

test('w11250: only a listed tip GitHub calls a descendant proves a commit', async () => {
  const sha = 'a'.repeat(40);
  const tip = 'b'.repeat(40);
  const refs = new Map([['refs/heads/x', tip]]);
  const answers = (compare: GithubAnswer): AskGithub => async (p) => (p.includes('/pulls') ? { status: 200, body: [{ number: 9 }] } : compare);
  const yes = { status: 'behind', ahead_by: 0, merge_base_commit: { sha } };
  const ask = (compare: GithubAnswer, r = refs, also = ['refs/heads/x']) => onGithub(answers(compare), 'o/r', sha, r, also);
  for (const body of [{}, null, 'x', { ...yes, status: 'diverged' }, { ...yes, ahead_by: 1 }, { ...yes, ahead_by: undefined }, { ...yes, merge_base_commit: { sha: tip } }, { ...yes, merge_base_commit: null }])
    assert.deepEqual(await ask({ status: 200, body }), { saved: false }, JSON.stringify(body));
  assert.deepEqual(await ask({ status: 404 }), { saved: false });
  assert.deepEqual(await ask({ why: 'down' }), { saved: false, why: 'down' });
  assert.deepEqual(await ask({ status: 200, body: yes }, new Map()), { saved: false }, 'a ref the remote does not list is not asked about');
  // GitHub makes its trial merges anew: they keep nothing.
  assert.deepEqual(await ask({ status: 200, body: yes }, new Map([['refs/pull/9/merge', tip]]), ['refs/pull/9/merge']), { saved: false });
  assert.deepEqual(await ask({ status: 200, body: yes }), { saved: true, tip });
});

test('w11250: gh is asked with a limit of its own, and left alone once GitHub says it was too much', async () => {
  let now = 0;
  let next = { code: 0, stdout: '[]', stderr: '', timedOut: false };
  const seen: string[][] = [];
  const ask = githubAsker(async (a) => (seen.push(a), next), () => now, 8);
  const fails = (stderr: string, timedOut = false) => void (next = { code: 1, stdout: '', stderr, timedOut });
  assert.deepEqual(await ask('repos/o/r'), { status: 200, body: [] });
  assert.deepEqual(seen[0], ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/o/r']);
  fails('gh: No commit found for SHA: x (HTTP 422)');
  assert.deepEqual(await ask('x'), { status: 422 });
  fails('gh: Validation Failed (HTTP 422)');
  assert.match((await ask('x')).why!, /Validation Failed/);
  fails('gh: Not Found (HTTP 404)');
  assert.deepEqual(await ask('x'), { status: 404 });
  fails('', true);
  assert.match((await ask('x')).why!, /in time/);
  next = { code: 0, stdout: '<html>', stderr: '', timedOut: false };
  assert.match((await ask('x')).why!, /could not be read/);
  fails('gh: API rate limit exceeded for user ID 1. (HTTP 403)');
  assert.match((await ask('x')).why!, /limit of calls/);
  next = { code: 0, stdout: '[]', stderr: '', timedOut: false };
  const n = seen.length;
  assert.match((await ask('x')).why!, /limit of calls/);
  assert.equal(seen.length, n, 'not asked while it is paused');
  now = 60 * 60_000;
  for (let i = 0; i < 8; i++) assert.equal((await ask('x')).status, 200);
  assert.match((await ask('x')).why!, /its own limit/);
});

test('w11250: only a github.com address names a repository to ask about', () => {
  for (const u of ['https://github.com/O/r.git', 'https://x:tok@github.com/O/r', 'https://github.com/O/r/', 'git@github.com:O/r.git', 'ssh://git@github.com/O/r.git', 'ssh://git@github.com:22/O/r']) assert.equal(githubSlug(u), 'O/r', u);
  for (const u of ['https://github.com.evil.io/O/r', 'https://gitlab.com/O/r', 'https://github.com/O', 'https://github.com/O/r/tree/x', 'https://evil.io/github.com/O/r', '/srv/github.com/O/r', 'https://github.com/../r', 'https://github.com/O/r?x', '']) assert.equal(githubSlug(u), undefined, u);
});

test('w11250: the clone\'s own copy of the default branch is no proof once the remote was forced back', async (t) => {
  const c = shallow(t);
  sh(c.repo, 'push', '-q', pathToFileURL(c.bare).href, 'HEAD:refs/heads/main');
  sh(c.repo, 'update-ref', 'refs/remotes/origin/main', c.sha);
  sh(c.bare, 'update-ref', 'refs/heads/main', `${c.sha}~1`);
  for (const o of [{ over: true as const }, { retire: true }]) {
    await assert.rejects(c.remove(c.withGithub(c.github), o), /1 commit\(s\) its remotes do not have now/);
    await assert.rejects(c.remove(c.base, o), /1 commit\(s\) its remotes do not have now/);
  }
  // Main holds it again, further on: GitHub says so.
  sh(c.bare, 'update-ref', 'refs/heads/main', c.sha);
  sh(c.full, 'pull', '-q', 'origin', 'main');
  c.commit(c.full, 'four');
  sh(c.full, 'push', '-q', 'origin', 'main');
  assert.match(await c.remove(c.withGithub(c.github), { retire: true }), /^Deleted/);
});

test('w11250: a branch deleted or a file written while the folder is checked keeps it', async (t) => {
  const c = shallow(t);
  c.pushOn();
  const during = (what: () => void) => c.withGithub(async (p) => {
    const a = await c.github(p);
    if (p.includes('/compare/')) what();
    return a;
  });
  await assert.rejects(c.remove(during(() => fs.writeFileSync(path.join(c.repo, 'late'), 'late'))), /changed while it was checked/);
  fs.rmSync(path.join(c.repo, 'late'));
  forgetAncestors();
  await assert.rejects(c.remove(during(() => sh(c.bare, 'update-ref', '-d', 'refs/heads/w770-work'))), /a branch of its remotes moved while it was checked/);
  assert.ok(fs.existsSync(c.repo));
});

test('w11250: a commit made or a branch deleted while loose files are copied keeps the folder, and the copy goes', async (t) => {
  const c = shallow(t);
  c.pushOn();
  fs.writeFileSync(path.join(c.dir, 'notes.md'), 'n');
  const to = path.join(c.root, 'ffa-a');
  const retire = (at: number, what: () => void, git = c.base) => {
    let n = 0;
    const places = async () => (++n === at && what(), []);
    return new LightFolders({ root: () => c.root, git: c.withGithub(c.github, git), places }).remove('agent1', { retire: true, loose: { to, warn: false } });
  };
  // The programs are read just before the copy, and again after everything was checked a second time.
  const tip = sh(c.bare, 'rev-parse', 'w770-work');
  await assert.rejects(retire(1, () => sh(c.bare, 'update-ref', '-d', 'refs/heads/w770-work')), /holds what a new clone would lack/);
  sh(c.bare, 'update-ref', 'refs/heads/w770-work', tip);
  await assert.rejects(retire(2, () => void sh(c.repo, 'commit', '-q', '--allow-empty', '-m', 'late')), /changed while it was checked/);
  sh(c.repo, 'reset', '-q', '--soft', c.sha);
  // The very last look at the repositories: the loose files were looked at before it.
  let last = false;
  const late: GitRun = async (cwd, a, env) => {
    if (last && a[0] === 'worktree') fs.writeFileSync(path.join(c.dir, 'notes.md'), 'newer');
    return c.base(cwd, a, env);
  };
  await assert.rejects(retire(2, () => void (last = true), late), /changed while/);
  assert.equal(fs.readFileSync(path.join(c.dir, 'notes.md'), 'utf8'), 'newer');
  assert.deepEqual(fs.readdirSync(to), [], 'a refusal leaves no copy');
  assert.ok(fs.existsSync(path.join(c.dir, 'notes.md')) && fs.existsSync(c.repo));
  assert.match(await retire(0, () => {}), /^Deleted .*1 file\(s\) outside any repository, copied to/);
});

test('w11250: a folder whose state cannot be read stays, and one failed reading is tried again', async (t) => {
  const c = shallow(t);
  c.pushOn();
  const failing = (times: number): GitRun => async (cwd, a, env) => (a.join(' ') === 'ls-files -s -v' && times-- > 0 ? { code: 1, stdout: '', stderr: 'timed out', timedOut: true } : c.base(cwd, a, env));
  for (const o of [{ over: true as const }, { retire: true }]) await assert.rejects(c.remove(c.withGithub(c.github, failing(99)), o), (e: Error) => e.message.endsWith(UNCHECKED));
  assert.ok(fs.existsSync(c.repo));
  assert.match(await c.remove(c.withGithub(c.github, failing(1))), /^Deleted/);
});

test('w11250: more saved commits than one check asks about are done at the next, and missing ones get a mark', async (t) => {
  const c = shallow(t);
  c.pushOn();
  const base = sh(c.repo, 'rev-parse', 'HEAD~1');
  const many = (from: number, to: number) => {
    for (let i = from; i <= to; i++) {
      sh(c.repo, 'checkout', '-q', '-B', `w770-n${i}`, base);
      c.commit(c.repo, `n${i}`);
    }
  };
  many(1, 21);
  const names = Array.from({ length: 21 }, (_, i) => `w770-n${i + 1}`);
  await assert.rejects(c.remove(c.withGithub(c.github)), (e: Error) => /\[unsaved \w+\]/.test(e.message) && !e.message.includes(UNCHECKED), 'GitHub lacks them for certain');
  sh(c.repo, 'push', '-q', pathToFileURL(c.bare).href, ...names.map((n) => `${n}:refs/heads/${n}`));
  sh(c.full, 'fetch', '-q', 'origin');
  for (const n of names) {
    sh(c.full, 'checkout', '-q', n);
    c.commit(c.full, `later-${n}`);
  }
  sh(c.full, 'push', '-q', 'origin', ...names);
  // The daemon starts again before each check, as beast's did.
  const restart = async () => {
    await ancestorsKept();
    forgetAncestors();
    keepAncestorsIn(path.join(c.root, 'saved.txt'));
  };
  await restart();
  await assert.rejects(c.remove(c.withGithub(c.github)), (e: Error) => e.message.includes(GITHUB_LATER) && e.message.endsWith(UNCHECKED));
  await restart();
  assert.match(await c.remove(c.withGithub(c.github)), /^Deleted/);
});

test('w11250: what GitHub proved outlives a daemon restart, and only while a remote lists the tip', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-kept-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'saved.txt');
  const restart = async () => {
    await ancestorsKept();
    forgetAncestors();
    keepAncestorsIn(file);
  };
  const id = (n: number) => n.toString(16).padStart(40, '0');
  let calls = 0;
  const ask: AskGithub = async (p) => {
    calls++;
    if (p.includes('/pulls')) return { status: 200, body: [] };
    const sha = /\.\.\.(\w+)\?/.exec(p)![1];
    return { status: 200, body: { status: 'behind', ahead_by: 0, merge_base_commit: { sha } } };
  };
  const has = (n: number, tip: string, a = ask) => onGithub(a, 'o/r', id(n), new Map([['refs/heads/b', tip]]), ['refs/heads/b']);
  const none: AskGithub = async () => ({ why: 'offline' });
  await restart();
  for (const n of [1, 2]) assert.deepEqual(await has(n, id(99)), { saved: true, tip: id(99) });
  assert.equal(calls, 4);
  await ancestorsKept();
  // A line a crash cut off proves nothing, and spoils neither the one before nor the one after it.
  fs.appendFileSync(file, `${id(3)} ${id(99).slice(0, 30)}`);
  await restart();
  assert.equal((await has(4, id(99))).saved, true);
  await restart();
  for (const n of [1, 2, 4]) assert.deepEqual(await has(n, id(99), none), { saved: true, tip: id(99) });
  assert.deepEqual(await has(3, id(99), none), { saved: false, why: 'offline' });
  assert.deepEqual(await has(1, id(98), none), { saved: false, why: 'offline' }, 'the branch is elsewhere now');
  // It does not grow for ever: the newest 2,000 stay.
  fs.writeFileSync(file, Array.from({ length: 2005 }, (_, n) => `${id(n)} ${id(99)}\n`).join(''));
  await restart();
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2000);
  assert.equal((await has(4, id(99), none)).saved, false);
  assert.equal((await has(2004, id(99), none)).saved, true);
  // A file that cannot be read or written only costs the calls again.
  forgetAncestors();
  keepAncestorsIn(dir);
  assert.equal((await has(1, id(99))).saved, true);
});

test('w11250: a clean clone behind its default branch goes in every mode, though GitHub cannot be asked', async (t) => {
  for (const o of [{ retire: true }, { over: true as const }]) {
    const c = shallow(t);
    sh(c.repo, 'checkout', '-q', 'main');
    sh(c.repo, 'branch', '-q', '-D', 'w770-work');
    c.commit(c.full, 'four');
    sh(c.full, 'push', '-q', 'origin', 'main');
    const before = c.files();
    const down = c.withGithub(async () => ({ why: 'down' }));
    assert.deepEqual(await onlyHere(c.dir, down, o.over ? over() : undefined), []);
    assert.deepEqual(c.files(), before);
    assert.match(await c.remove(down, o), /^Deleted/);
  }
});

test('w11285: of branches stacked on each other GitHub is asked about the newest, which answers for the rest', async (t) => {
  const c = shallow(t);
  for (let i = 1; i <= 24; i++) {
    // A second apart, after the clone's first own commit, as in real work.
    const at = new Date(Date.now() + i * 1000 + 1000).toISOString();
    execFileSync('git', ['-C', c.repo, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', 'commit', '-q', '--allow-empty', '-m', `s${i}`], { env: { ...process.env, GIT_COMMITTER_DATE: at } });
    sh(c.repo, 'branch', `s${i}`);
  }
  c.pushOn();
  assert.match(await c.remove(c.withGithub(c.github)), /^Deleted/);
  assert.ok(c.calls.length <= 4, `${c.calls.length} calls`);
});

test('w10897: a clone of every branch is judged by commands that fit a Windows command line', async (t) => {
  const c = shallow(t);
  const base = sh(c.full, 'rev-parse', 'main');
  // 900 branches with a commit each: named one by one they are 36,900 characters, and Windows takes 32,767.
  const input = Array.from({ length: 900 }, (_, i) => `commit refs/heads/b${i}\ncommitter t <t@users.noreply.github.com> 1700000000 +0000\ndata 2\nb\nfrom ${base}\nM 100644 inline b${i}\ndata 2\nb\n\n`).join('');
  execFileSync('git', ['-C', c.bare, 'fast-import', '--quiet'], { input, stdio: ['pipe', 'ignore', 'ignore'] });
  // Every branch of the remote as one of its own, and no copy of the remote's: as `git clone --bare` leaves it.
  sh(c.repo, 'checkout', '-q', '--detach', 'origin/main');
  sh(c.repo, 'branch', '-q', '-D', 'w770-work');
  sh(c.repo, 'fetch', '-q', 'origin', 'refs/heads/*:refs/heads/*');
  sh(c.repo, 'remote', 'set-head', 'origin', '--delete');
  sh(c.repo, 'update-ref', '-d', 'refs/remotes/origin/main');
  const git: GitRun = async (cwd, a, env) => {
    assert.ok(a.join(' ').length < 30_000, `git ${a[0]}: ${a.join(' ').length} characters`);
    return c.base(cwd, a, env);
  };
  const lacks = () => unsavedWork(c.dir, git);
  assert.deepEqual(await lacks(), [], 'the remote lists them all');
  sh(c.repo, 'checkout', '-q', '-b', 'mine', 'b7');
  const kept = c.commit(c.repo, 'unpushed');
  assert.match((await lacks()).join(), /\d+ commit\(s\)/);
  sh(c.repo, 'checkout', '-q', '--detach');
  sh(c.repo, 'branch', '-q', '-D', 'mine');
  assert.match((await lacks()).join(), /\d+ commit\(s\)/, 'only a detached HEAD holds it');
  sh(c.repo, 'worktree', 'add', '-q', '--detach', path.join(c.root, 'elsewhere'), kept);
  sh(c.repo, 'checkout', '-q', '--detach', 'b7');
  assert.match((await lacks()).join(), /\d+ commit\(s\)/, 'only the HEAD of a worktree elsewhere holds it');
  sh(c.repo, 'checkout', '-q', '--detach', kept);
  sh(c.repo, 'push', '-q', pathToFileURL(c.bare).href, `${kept}:refs/heads/kept`);
  assert.deepEqual(await lacks(), [], 'and it is saved once pushed');
});

test('w11250: a commit GitHub has is not compared with the default branch too, one it lacks is', async (t) => {
  const c = shallow(t);
  c.pushOn();
  sh(c.repo, 'checkout', '-q', '-b', 'w770-mine', 'HEAD~1');
  const unsaved = c.commit(c.repo, 'only here');
  c.ran.length = 0;
  await assert.rejects(c.remove(c.withGithub(c.github)), (e: Error) => /1 commit\(s\) its remotes do not have now/.test(e.message) && /\[unsaved \w+\]/.test(e.message));
  assert.deepEqual([...new Set(c.ran.filter((a) => a.includes('merge-tree')).map((a) => a.at(-1)))], [unsaved]);
});

test('w11250: a check that runs out of time keeps the folder and says so, before the portal stops waiting', async (t) => {
  const c = shallow(t);
  c.pushOn();
  await assert.rejects(c.remove(c.withGithub(c.github), { over: true }, 0), (e: Error) => /ran out of time before it had seen to every commit/.test(e.message) && !e.message.includes(GITHUB_LATER) && e.message.endsWith(UNCHECKED));
  assert.deepEqual(c.calls, []);
  assert.ok(!c.ran.some((a) => a.includes('merge-tree')));
  assert.ok(fs.existsSync(c.repo));
  assert.ok(CHECK_MS <= 5 * 60_000);
  assert.match(await c.remove(c.withGithub(c.github)), /^Deleted/);
});

test('w11250: whether many commits are saved is asked of git in a few calls, not one or more for each', async (t) => {
  const c = shallow(t);
  c.pushOn();
  // Twelve branches that GitHub's one branch holds, and one only this clone has.
  for (let i = 0; i < 12; i++) sh(c.repo, 'branch', `b${i}`, c.commit(c.repo, `more${i}`));
  sh(c.repo, 'push', '-q', pathToFileURL(c.bare).href, 'HEAD:refs/heads/many');
  const git = c.withGithub(c.github);
  sh(c.repo, 'checkout', '-q', '-b', 'only-here');
  const unsaved = c.commit(c.repo, 'only here');
  c.ran.length = 0;
  await assert.rejects(c.remove(git), /1 commit\(s\) its remotes do not have now/);
  assert.ok(c.ran.filter((a) => a[0] === 'rev-list').length < 12, `${c.ran.filter((a) => a[0] === 'rev-list').length} calls`);
  assert.deepEqual([...new Set(c.ran.filter((a) => a.includes('merge-tree')).map((a) => a.at(-1)))], [unsaved]);
});

test('w11250: a check that ran out of time after GitHub proved a commit is asked again later, and the next one gets further', async (t) => {
  const c = shallow(t);
  c.pushOn();
  sh(c.repo, 'checkout', '-q', '-b', 'other', 'HEAD~1');
  const other = c.commit(c.repo, 'other');
  sh(c.repo, 'push', '-q', pathToFileURL(c.bare).href, `${other}:refs/heads/other`);
  const full = path.join(c.root, 'full');
  sh(full, 'fetch', '-q', 'origin', 'other');
  sh(full, 'checkout', '-q', '-B', 'other', other);
  c.commit(full, 'above');
  sh(full, 'push', '-q', 'origin', 'other');
  const slow: AskGithub = async (p) => {
    await new Promise((r) => setTimeout(r, 3000));
    return c.github(p);
  };
  await assert.rejects(c.remove(c.withGithub(slow), { over: true }, 2500), (e: Error) => /ran out of time/.test(e.message) && e.message.includes(GITHUB_LATER) && e.message.endsWith(UNCHECKED));
  assert.ok(fs.existsSync(c.repo));
  assert.match(await c.remove(c.withGithub(c.github)), /^Deleted/);
});

test('w11250: a look that downloads nothing and is cut off does not stop the downloads of the comparison', async (t) => {
  const c = shallow(t);
  c.pushOn();
  sh(c.repo, 'checkout', '-q', '-b', 'w770-mine', 'HEAD~1');
  c.commit(c.repo, 'only here');
  // The default branch moved on, so each check downloads its newest commit.
  const full = path.join(c.root, 'full');
  sh(full, 'checkout', '-q', 'main');
  c.commit(full, 'trunk moved on');
  sh(full, 'push', '-q', 'origin', 'main');
  let cut = 0;
  const git = c.withGithub(c.github);
  const once: GitRun = Object.assign(async (...x: Parameters<GitRun>) => {
    // The list asked through the trunk's copy, which has settings before its name.
    if (!cut && x[1][0] === '-c' && x[1].includes('rev-list') && !x[1].includes('--count')) {
      cut++;
      return { code: -1, stdout: '', stderr: '', timedOut: true };
    }
    return git(...x);
  }, { github: c.github });
  await assert.rejects(c.remove(once), (e: Error) => /\[unsaved \w+\]/.test(e.message) && !e.message.includes(UNCHECKED));
  assert.equal(cut, 1);
  await assert.rejects(c.remove(git), (e: Error) => /\[unsaved \w+\]/.test(e.message) && !e.message.includes(UNCHECKED));
});

/** A light folder with a bare clone and two linked worktrees of it: 320 branches its remote lists, and 120 deleted there since, half of them merged and half squashed into the default branch. */
function bareClone(t: { after: (f: () => void) => void }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-on-github-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'r.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  for (const k of ['uploadpack.allowFilter', 'uploadpack.allowAnySHA1InWant']) sh(remote, 'config', k, 'true');
  let mark = 0;
  const made: string[] = [];
  const commit = (ref: string, files: string[], from?: number, merge?: number): number => {
    mark++;
    const m = `m${mark}`;
    made.push(`commit ${ref}\nmark :${mark}\ncommitter t <t@users.noreply.github.com> ${1_700_000_000 + mark} +0000\ndata ${m.length}\n${m}\n${from ? `from :${from}\n` : ''}${merge ? `merge :${merge}\n` : ''}${files.map((f) => `M 100644 inline ${f}\ndata ${f.length}\n${f}\n`).join('')}\n`);
    return mark;
  };
  const first = commit('refs/heads/main', ['readme']);
  for (let i = 0; i < 320; i++) commit(`refs/heads/open${i}`, [`open${i}`], first);
  let main = first;
  for (let i = 0; i < 60; i++) main = commit('refs/heads/main', [`merged${i}`], main, commit(`refs/heads/merged${i}`, [`merged${i}`], first));
  for (let i = 0; i < 60; i++) {
    commit(`refs/heads/squashed${i}`, [`squashed${i}`], first);
    main = commit('refs/heads/main', [`squashed${i}`], main);
  }
  execFileSync('git', ['-C', remote, 'fast-import', '--quiet'], { input: made.join('') });
  const dir = path.join(root, LIGHT_DIR, 'agent1');
  const bare = path.join(dir, 'r.git');
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['clone', '-q', '--bare', '--filter=blob:none', pathToFileURL(remote).href, bare], { stdio: 'ignore' });
  for (const w of ['one', 'two']) sh(bare, 'worktree', 'add', '-q', '--detach', path.join(dir, w), 'main');
  const gone = [...Array(60).keys()].flatMap((i) => [`delete refs/heads/merged${i}`, `delete refs/heads/squashed${i}`]);
  execFileSync('git', ['-C', remote, 'update-ref', '--stdin'], { input: gone.join('\n') + '\n' });
  const ran: string[][] = [];
  const git: GitRun = async (cwd, a, env) => {
    ran.push(a);
    if (a[0] === 'remote' && a[1] === 'get-url') return { code: 0, stdout: 'https://example.com/o/r.git\n', stderr: '' };
    return run('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...process.env, ...env } });
  };
  const remove = (checkMs?: number) => new LightFolders({ root: () => root, git, places: async () => [], ...(checkMs === undefined ? {} : { checkMs }) }).remove('agent1', { over: true });
  return { root, remote, dir, bare, ran, remove, git };
}

const count = (ran: string[][], what: string) => ran.filter((a) => a.includes(what)).length;

test('w11250: a bare clone with many branches deleted on its remote is checked once for all its worktrees, in few calls', async (t) => {
  const c = bareClone(t);
  await assert.rejects(c.remove(), (e: Error) => /repositories inside others or in build output: r\.git/.test(e.message) && !/commit\(s\)/.test(e.message) && !e.message.includes(UNCHECKED));
  assert.equal(c.ran.filter((a) => a[0] === 'ls-remote' && a[1] === '--symref').length, 1, 'one check for all worktrees');
  assert.equal(count(c.ran, 'ls-remote'), 2, 'and the warn-only look (w11491) asks once whether the tips are still listed, as a delete would');
  assert.ok(count(c.ran, 'for-each-ref') < 12, `${count(c.ran, 'for-each-ref')} for-each-ref`);
  assert.equal(count(c.ran, 'merge-tree'), 60, 'only the squashed ones are compared');
});

test('w11250: what only one worktree or branch of a bare clone has is still found, and said once', async (t) => {
  const c = bareClone(t);
  const add = (w: string, file: string) => {
    fs.writeFileSync(path.join(c.dir, w, file), file);
    sh(path.join(c.dir, w), 'add', file);
    sh(path.join(c.dir, w), 'commit', '-q', '-m', file);
  };
  add('two', 'detached');
  await assert.rejects(c.remove(), (e: Error) => /: 1 commit\(s\) its remotes do not have now/.test(e.message) && e.message.match(/^- .*commit\(s\) its/gm)!.length === 1);
  sh(path.join(c.dir, 'one'), 'checkout', '-q', '-b', 'mine', 'squashed7');
  add('one', 'on top of a squashed one');
  await assert.rejects(c.remove(), /: 3 commit\(s\) its remotes do not have now/);
  // A ref only one worktree sees.
  sh(path.join(c.dir, 'one'), 'checkout', '-q', '--detach', 'main');
  sh(c.bare, 'branch', '-q', '-D', 'mine');
  const two = sh(path.join(c.dir, 'two'), 'rev-parse', 'HEAD');
  sh(path.join(c.dir, 'two'), 'checkout', '-q', '--detach', 'main');
  await assert.rejects(c.remove(), (e: Error) => !/commit\(s\)/.test(e.message));
  for (const w of ['one', 'two']) {
    sh(path.join(c.dir, w), 'update-ref', 'refs/worktree/kept', two);
    await assert.rejects(c.remove(), /: 1 commit\(s\) its remotes do not have now/, w);
    sh(path.join(c.dir, w), 'update-ref', '-d', 'refs/worktree/kept');
  }
});

test('w11250: a check compares with the default branch as it is now, whatever an earlier one found', async (t) => {
  const c = bareClone(t);
  await assert.rejects(c.remove(0), (e: Error) => /commit\(s\) its remotes do not have now/.test(e.message) && /ran out of time/.test(e.message) && e.message.endsWith(UNCHECKED));
  await assert.rejects(c.remove(), (e: Error) => !/commit\(s\)/.test(e.message));
  // The default branch takes one of them back.
  const less = sh(c.remote, 'ls-tree', 'main').split('\n').filter((l) => !l.endsWith('\tsquashed7')).join('\n') + '\n';
  const without = execFileSync('git', ['-C', c.remote, 'mktree', '--missing'], { input: less, encoding: 'utf8' }).trim();
  sh(c.remote, 'update-ref', 'refs/heads/main', sh(c.remote, 'commit-tree', '-p', 'main', '-m', 'back', without));
  await assert.rejects(c.remove(), (e: Error) => /: 1 commit\(s\) its remotes do not have now/.test(e.message) && /\[unsaved \w+\]/.test(e.message));
});

test('w11440: a branch that moves an ignore = all submodule and moves it back keeps the folder', async (t) => {
  const c = shallow(t);
  const sub = path.join(c.root, 'sub');
  execFileSync('git', ['init', '-q', '-b', 'main', sub]);
  const s1 = c.commit(sub, 's1');
  const s2 = c.commit(sub, 's2');
  // Put a submodule with `ignore = all` in .gitmodules on main (uninitialized in the clone: no .git/modules).
  fs.writeFileSync(path.join(c.full, '.gitmodules'), '[submodule "sub"]\n\tpath = sub\n\turl = https://github.com/o/sub.git\n\tignore = all\n');
  sh(c.full, 'add', '.gitmodules');
  sh(c.full, 'update-index', '--add', '--cacheinfo', `160000,${s1},sub`);
  sh(c.full, 'commit', '-q', '-m', 'add sub with ignore = all');
  sh(c.full, 'push', '-q', 'origin', 'main');
  // Reset the clone to main, then make a branch that moves `sub` to s2 and back to s1.
  sh(c.repo, 'fetch', '-q', 'origin', 'main');
  sh(c.repo, 'checkout', '-q', '-B', 'w11440-sub', 'origin/main');
  sh(c.repo, 'branch', '-q', '-D', 'w770-work');
  sh(c.repo, 'update-index', '--cacheinfo', `160000,${s2},sub`);
  sh(c.repo, 'commit', '-q', '-m', 'move sub to s2');
  sh(c.repo, 'update-index', '--cacheinfo', `160000,${s1},sub`);
  sh(c.repo, 'commit', '-q', '-m', 'move sub back to s1');
  const git = c.withGithub(c.github);
  await assert.rejects(c.remove(git), (e: Error) => /2 commit\(s\) its remotes do not have now/.test(e.message) && !e.message.includes(UNCHECKED));
  assert.ok(fs.existsSync(c.repo));
  // Repo config ignore = all too.
  sh(c.repo, 'config', 'diff.ignoreSubmodules', 'all');
  sh(c.repo, 'config', 'submodule.sub.ignore', 'all');
  await assert.rejects(c.remove(git), (e: Error) => /2 commit\(s\) its remotes do not have now/.test(e.message) && !e.message.includes(UNCHECKED));
  assert.ok(fs.existsSync(c.repo));
  // Positive control: a branch that only moved `sub` to s2, when main also moved `sub` to s2 (squash merge), is saved.
  sh(c.repo, 'reset', '-q', '--hard', 'HEAD~1');
  sh(c.full, 'update-index', '--cacheinfo', `160000,${s2},sub`);
  sh(c.full, 'commit', '-q', '-m', 'squash sub to s2');
  sh(c.full, 'push', '-q', 'origin', 'main');
  assert.deepEqual(await onlyHere(c.dir, git, over()), []);
  assert.match(await c.remove(git), /^Deleted/);
});

/** The clone of `shallow` as ffu's row number scan leaves it: pull request 7's head, by commit, at refs/ffu-numbers/pr/7. Nothing was committed in the clone. */
function scanned(t: { after: (f: () => void) => void }) {
  const c = shallow(t);
  sh(c.repo, 'checkout', '-q', '--detach', 'origin/main');
  sh(c.repo, 'branch', '-q', '-D', 'w770-work');
  fs.rmSync(path.join(c.repo, '.git', 'logs'), { recursive: true });
  sh(c.repo, 'checkout', '-q', '-B', 'main', 'origin/main');
  assert.notEqual(sh(c.repo, 'log', '-g', '--format=%H', 'HEAD'), '');
  sh(c.full, 'checkout', '-q', '-b', 'theirs', 'main');
  const head = c.commit(c.full, 'theirs');
  const pull = (sha: string) => (sh(c.full, 'push', '-q', '-f', 'origin', `${sha}:refs/pull/7/head`), sha);
  const scan = (sha: string, pr = 7) => sh(c.repo, 'fetch', '-q', '--no-tags', '--depth=1', 'origin', `+${sha}:refs/ffu-numbers/pr/${pr}`);
  /** The pull request rebased: its old head is on no branch or pull request now. */
  const rebased = () => {
    sh(c.full, 'checkout', '-q', '-B', 'theirs', 'main');
    return pull(c.commit(c.full, 'theirs-again'));
  };
  pull(head);
  return { ...c, head, pull, scan, rebased, git: c.withGithub(c.github) };
}
const HELD = /1 commit\(s\) its remotes do not have now/;

test('w11492: a scanned pull request that got more commits, closed or not, does not hold the folder', async (t) => {
  const c = scanned(t);
  c.scan(c.head);
  c.pull(c.commit(c.full, 'more'));
  await assert.rejects(c.remove(c.base), /delete refused/, 'git alone cannot tell');
  // As for ffu 9fe14517: GitHub names no pull request for it, and its head is listed still.
  assert.deepEqual(await onlyHere(c.dir, c.git, over()), []);
  assert.ok(c.calls.some((p) => p.includes('/compare/')));
  assert.match(await c.remove(c.git), /^Deleted/);
});

test('w11492: a scanned pull request that was rebased does not hold the folder, when GitHub has its old head', async (t) => {
  const c = scanned(t);
  c.scan(c.head);
  c.rebased();
  assert.deepEqual(await unsavedWork(c.dir, c.git), []);
  const asked = c.calls.length;
  assert.deepEqual(await onlyHere(c.dir, c.git, over()), []);
  assert.equal(c.calls.length, asked, 'that GitHub had it is not asked twice');
  assert.match(await c.remove(c.git), /^Deleted/);
});

test('w11492: the name of a scan\'s ref proves nothing: a commit GitHub does not have, or could not be asked about, keeps the folder', async (t) => {
  const c = scanned(t);
  const tree = sh(c.repo, 'rev-parse', 'HEAD^{tree}');
  sh(c.repo, 'update-ref', 'refs/ffu-numbers/pr/7', sh(c.repo, 'commit-tree', '-p', 'HEAD', '-m', 'mine', tree));
  assert.match((await unsavedWork(c.dir, c.git)).join(), HELD);
  sh(c.repo, 'update-ref', '-d', 'refs/ffu-numbers/pr/7');
  c.scan(c.head);
  c.rebased();
  assert.match((await unsavedWork(c.dir, c.withGithub(async () => ({ why: 'it did not answer in time' })))).join(), /could not be asked/);
  // Another ref to it is no scan's.
  sh(c.repo, 'update-ref', 'refs/backup/x', 'refs/ffu-numbers/pr/7');
  await assert.rejects(c.remove(c.git), HELD);
});

for (const [name, after] of [
  ['a branch still holds it', () => undefined],
  ['amended since, so only the reflog and the scan have it', (repo: string) => sh(repo, 'reset', '-q', '--hard', 'origin/main')],
  ['its branch was deleted', (repo: string) => (sh(repo, 'checkout', '-q', 'main'), sh(repo, 'branch', '-q', '-D', 'w7-mine'))],
] as [string, (repo: string) => unknown][])
  test(`w11492: a commit made in the folder still counts when a scan's ref reaches it: ${name}`, async (t) => {
    const c = scanned(t);
    sh(c.repo, 'checkout', '-q', '-b', 'w7-mine');
    fs.writeFileSync(path.join(c.repo, 'mine'), 'x');
    const mine = c.commit(c.repo, 'mine');
    sh(c.repo, 'push', '-q', '-f', pathToFileURL(c.bare).href, `${mine}:refs/pull/7/head`);
    c.scan(mine);
    c.rebased();
    after(c.repo);
    assert.match((await unsavedWork(c.dir, c.git)).join(), HELD);
    await assert.rejects(c.remove(c.git), HELD);
    assert.ok(fs.existsSync(c.repo));
  });

test('w11492: a commit made in the folder still counts below a scanned one', async (t) => {
  const c = scanned(t);
  sh(c.repo, 'checkout', '-q', '-b', 'w7-mine');
  const mine = c.commit(c.repo, 'mine');
  // Somebody else's commit on top, which a full fetch brings with the one below it.
  sh(c.full, 'fetch', '-q', c.repo, 'w7-mine');
  sh(c.full, 'checkout', '-q', '-B', 'theirs', mine);
  const top = c.pull(c.commit(c.full, 'on-top'));
  sh(c.repo, 'fetch', '-q', '--no-tags', 'origin', `+${top}:refs/ffu-numbers/pr/7`);
  c.rebased();
  sh(c.repo, 'checkout', '-q', 'main');
  assert.match((await unsavedWork(c.dir, c.git)).join(), /2 commit\(s\)/);
  sh(c.repo, 'branch', '-q', '-D', 'w7-mine');
  assert.match((await unsavedWork(c.dir, c.git)).join(), /2 commit\(s\)/, 'the reflog of HEAD tells it was made here');
});

test('w11492: a scanned pull request beside real work: only the work is counted', async (t) => {
  const c = scanned(t);
  c.scan(c.head);
  c.rebased();
  sh(c.repo, 'checkout', '-q', '-b', 'w7-mine');
  const mine = c.commit(c.repo, 'mine');
  const o = over();
  assert.match((await onlyHere(c.dir, c.git, o)).join(), HELD);
  assert.deepEqual((o.commits as string[]).map((l) => l.split(' ')[1]), [sh(c.repo, 'rev-parse', '--short', mine)]);
});
