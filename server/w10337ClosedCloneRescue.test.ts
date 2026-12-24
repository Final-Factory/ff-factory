/** w10337: a closed worker's clone goes only once its unpushed work is on rescue branches of its own remote. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLOSED_CLONE_LOW_MS, CLOSED_CLONE_MS, closedCloneMode, notSaved, sweepClosedClones, type ClosedClonesDeps } from '../machine/closedCloneRescue.ts';
import { rescueCheckout } from '../machine/moveRescue.ts';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const put = (p: string, s = 'x') => (fs.mkdirSync(path.dirname(p), { recursive: true }), fs.writeFileSync(p, s));

function world(t: { after: (fn: () => void) => void }) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w10337-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  const session = path.join(root, 'tmp', 'ffa-0a1b2c3d');
  const clone = path.join(session, 'ffu-read');
  fs.mkdirSync(session, { recursive: true });
  git(root, 'clone', '-q', remote, clone);
  git(clone, 'checkout', '-q', '-b', 'main');
  put(path.join(clone, 'a.txt'), 'one\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'one');
  git(clone, 'push', '-q', '-u', 'origin', 'main');
  // Work of every kind: a commit, a side branch, a stash, an edit and an untracked file.
  git(clone, 'checkout', '-q', '-b', 'side');
  put(path.join(clone, 'side.txt'), 'side\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'side');
  git(clone, 'checkout', '-q', 'main');
  put(path.join(clone, 'a.txt'), 'stashed\n');
  git(clone, 'stash');
  put(path.join(clone, 'b.txt'), 'two\n');
  git(clone, 'add', '.');
  git(clone, 'commit', '-qm', 'two');
  put(path.join(clone, 'a.txt'), 'edited\n');
  put(path.join(clone, 'new.txt'), 'new\n');
  const log: string[] = [];
  const s = { closed: true, user: undefined as string | undefined, later: 2 * CLOSED_CLONE_MS, priv: true as boolean | undefined, rescues: 0, during: () => {} };
  const d: ClosedClonesDeps = {
    root,
    tempRoots: [path.join(root, 'tmp')],
    closed: [session],
    low: false,
    still: () => s.closed,
    user: async () => s.user,
    size: async () => 4e9,
    isPrivate: async () => s.priv,
    rescue: async (dir) => {
      s.rescues++;
      const scratch = path.join(root, 'daemon', `scratch${s.rescues}`);
      fs.mkdirSync(path.dirname(scratch), { recursive: true });
      const r = await rescueCheckout(
        {
          session: '0a1b2c3d',
          request: 'closed',
          save: true,
          targets: [],
          scratch,
          localOrigin: true,
          publish: async () => Promise.reject(new Error('none')),
          git: (args, cwd, e) => new Promise((res) => execFile('git', args, { cwd, env: { ...env, ...e }, maxBuffer: 1e8 }, (err, out, er) => res({ code: err ? 1 : 0, out, err: er }))),
        },
        { dir, label: 'clone' },
      );
      s.during();
      return r;
    },
    log: (l) => log.push(l),
    act: true,
    now: () => Date.now() + s.later,
  };
  const branches = () => git(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/rescue').split('\n').filter(Boolean);
  return { root, remote, session, clone, log, s, d, branches };
}

test('w10337: every kind of unpushed work is on the remote before the clone goes', async (t) => {
  const w = world(t);
  assert.equal((await sweepClosedClones(w.d)).length, 1, w.log.join('\n'));
  assert.equal(fs.existsSync(w.clone), false);
  assert.deepEqual(fs.readdirSync(w.session), []);
  const all = w.branches();
  const main = all.find((b) => /^rescue\/move\/closed-0a1b2c3d-[0-9a-f]{8}$/.test(b))!;
  assert.equal(git(w.remote, 'show', `${main}:a.txt`), 'edited');
  assert.equal(git(w.remote, 'show', `${main}:b.txt`), 'two');
  assert.equal(git(w.remote, 'show', `${main}:new.txt`), 'new');
  assert.equal(git(w.remote, 'show', `${all.find((b) => b.includes('-branch-side-'))}:side.txt`), 'side');
  assert.equal(git(w.remote, 'show', `${all.find((b) => b.includes('-stash0-'))}:a.txt`), 'stashed');
  for (const b of all) assert.ok(w.log.join('\n').includes(b), 'the log names where the work is');
});

test('w10337: warn mode, and what is not closed, unused or private, push and remove nothing', async (t) => {
  const w = world(t);
  const left = async (o: Partial<ClosedClonesDeps> = {}) => {
    const r = await sweepClosedClones({ ...w.d, ...o });
    assert.ok(fs.existsSync(path.join(w.clone, 'new.txt')));
    assert.deepEqual([w.s.rescues, w.branches()], [0, []]);
    return r.length;
  };
  const seen = new Map();
  assert.equal(await left({ act: false, seen }), 1);
  assert.equal(await left({ act: false, seen }), 0, 'judged once in a while');
  assert.equal(w.log.length, 1);
  assert.match(w.log[0]!, /would save to a rescue branch and remove/);
  w.s.closed = false;
  assert.equal(await left(), 0);
  w.s.closed = true;
  for (const p of [false, undefined]) {
    w.s.priv = p;
    assert.equal(await left(), 0);
    assert.match(w.log.at(-1)!, /not known to be a private/);
  }
  w.s.priv = true;
  w.s.user = 'cargo';
  assert.equal(await left(), 0);
  w.s.user = undefined;
  assert.equal(await left({ user: async () => Promise.reject(new Error('ps')) }), 0);
  assert.equal(await left({ size: async () => 1000 }), 0);
  assert.equal(await left({ root: path.join(w.root, 'elsewhere') }), 0);
  w.s.later = CLOSED_CLONE_LOW_MS + 60_000;
  assert.equal(await left(), 0);
  assert.equal(await left({ low: true, act: false }), 1);
});

test('w10337: a clone stays when the push fails, or when it or its worker came back meanwhile', async (t) => {
  const cases: [string, (w: ReturnType<typeof world>) => void, RegExp][] = [
    ['a push refused', (w) => fs.renameSync(w.remote, `${w.remote}-gone`), /could not be saved/],
    ['used meanwhile', (w) => (w.s.during = () => put(path.join(w.clone, 'late.txt'))), /used while its work was saved/],
    ['a process', (w) => (w.s.during = () => (w.s.user = 'vim')), /running process/],
    ['resumed', (w) => (w.s.during = () => (w.s.closed = false)), /resumed/],
    ['submodules', (w) => fs.mkdirSync(path.join(w.clone, '.git', 'modules')), /submodules/],
    ['a clone inside it', (w) => (git(w.root, 'clone', '-q', w.remote, path.join(w.clone, 'inner')), git(path.join(w.clone, 'inner'), 'remote', 'set-url', 'origin', 'https://github.com/a/b')), /another clone/],
  ];
  for (const [name, make, said] of cases)
    await t.test(name, async (t2) => {
      const w = world(t2);
      make(w);
      const gone = await sweepClosedClones(w.d);
      assert.ok(!gone.some((g) => g.dir === w.clone));
      assert.ok(fs.existsSync(path.join(w.clone, 'new.txt')));
      assert.match(w.log.join('\n'), said);
    });
});

test('w10337: only a rescue that names no gap counts as saved', () => {
  const ok = { label: 'x', head: 'a', dirty: 1, unpushed: 0, rescue: { ref: 'r', sha: 'a', pushed: true } };
  assert.equal(notSaved(ok), undefined);
  assert.equal(notSaved({ label: 'x', head: 'a', dirty: 0, unpushed: 0 }), undefined);
  for (const bad of [{ error: 'e' }, { othersError: 'e' }, { othersLeftOut: 2 }, { othersEarlier: 1 }, { head: undefined }, { rescue: undefined }, { rescue: { ...ok.rescue, pushed: false } }, { rescue: { ...ok.rescue, pushed: false, bundle: 'att_x' } }])
    assert.ok(notSaved({ ...ok, ...bad } as never), JSON.stringify(bad));
  assert.deepEqual([undefined, 'on', ' OFF ', 'yes'].map(closedCloneMode), ['warn', 'on', 'off', 'warn']);
});
