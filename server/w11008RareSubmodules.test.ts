/** w11008: a submodule deep in a clone keeps it (split from w11008RareClones.test.ts, w11727). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { unpushedWorkWhy } from '../server/cleanup.ts';
import { REAL, both, git, pushed, session } from './test/rareClones.fixtures.ts';

test('w11008: a submodule five levels down keeps the clone; one never checked out does not', async (t) => {
  const s = session(t);
  /** A clone with submodules in each other, `levels` deep, all pushed. */
  const nest = (name: string, levels: number): string => {
    let inner: string | undefined;
    for (let i = levels; i >= 0; i--) {
      const dir = pushed(s, path.join(s, `${name}-src${i}`), `${name}${i}`);
      if (inner) {
        git(dir, REAL, 'submodule', 'add', '-q', inner, 'sub');
        git(dir, REAL, 'commit', '-qm', 'sub');
        git(dir, REAL, 'push', '-q');
      }
      inner = path.join(s, `${name}${i}.git`);
    }
    git(s, REAL, 'clone', '-q', inner!, name);
    return path.join(s, name);
  };
  const five = nest('five', 5);
  let at = five;
  for (let i = 1; i <= 4; i++) {
    git(at, REAL, 'submodule', 'update', '-q', '--init');
    at = path.join(at, 'sub');
  }
  assert.equal(await unpushedWorkWhy(five), undefined, 'the fifth is not checked out');
  git(at, REAL, 'submodule', 'update', '-q', '--init');
  at = path.join(at, 'sub');
  git(at, REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  for (const why of both) assert.match((await why(five)) ?? '', /its submodules more than 4 levels down were not checked/);
  git(path.dirname(at), REAL, 'submodule', 'deinit', '-q', '-f', 'sub');
  assert.match((await unpushedWorkWhy(five)) ?? '', /its submodules more than 4 levels down were not checked/, 'its git folder still holds the commit');
});
