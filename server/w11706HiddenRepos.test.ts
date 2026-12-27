/** w11706: work in a repository beside or inside a closed worker's clone (a second clone, a submodule, a remote in the same folder): the other half of w11706HiddenWork.test.ts, split for the Windows job's 180 s a file. */
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { g, commit } from './test/closedTemp.fixtures.ts';
import { put, ign, survives, type HiddenCase } from './test/hiddenWork.fixtures.ts';
function repo2(w: string, at: string) { const x = path.join(at, 'clone2'); g(at, 'clone', '-q', g(w, 'remote', 'get-url', 'origin').trim(), x); return x; }
function sub(w: string) { g(w, 'submodule', '--quiet', 'add', g(w, 'remote', 'get-url', 'origin').trim(), 'sm'); g(w, 'commit', '-qm', 'sm'); g(w, 'push', '-q', 'origin', 'HEAD:main'); }
const CASES: HiddenCase[] = [
  ['clone in target/: commit', (w) => { ign(w, 'target/'); put(path.join(w, 'target/a')); const x = repo2(w, path.join(w, 'target')); commit(x); return 'clone/target/clone2/n'; }],
  ['clone in target/: ignored file', (w) => { ign(w, 'target/'); put(path.join(w, 'target/a')); const x = repo2(w, path.join(w, 'target')); put(path.join(x, 'secret/r.csv')); return 'clone/target/clone2/secret/r.csv'; }],
  ['clone in loose node_modules: commit', (w, d) => { put(path.join(d, 'node_modules/a')); const x = repo2(w, path.join(d, 'node_modules')); commit(x); return 'node_modules/clone2/n'; }],
  ['clone in loose node_modules: ignored', (w, d) => { put(path.join(d, 'node_modules/a')); const x = repo2(w, path.join(d, 'node_modules')); put(path.join(x, 'secret/r.csv')); return 'node_modules/clone2/secret/r.csv'; }],
  ['submodule: commit', (w) => { sub(w); commit(path.join(w, 'sm')); return 'clone/sm/n'; }],
  ['submodule: ignored', (w) => { sub(w); put(path.join(w, 'sm/secret/r.csv')); return 'clone/sm/secret/r.csv'; }],
  ['submodule deinit: commit', (w) => { sub(w); commit(path.join(w, 'sm')); g(w, 'submodule', 'deinit', '-q', '-f', 'sm'); return 'clone/.git/modules/sm/HEAD'; }],
  ['repo without remote', (_w, d) => { const r = path.join(d, 'r'); fs.mkdirSync(r); g(r, 'init', '-q'); commit(r); return 'r/n'; }],
  ['pushed only to a bare remote in the same folder', (w, d) => { const o = path.join(d, 'o.git'); g(d, 'clone', '-q', '--bare', w, o); g(w, 'remote', 'add', 'loc', o); commit(w); g(w, 'push', '-q', 'loc', 'HEAD:refs/heads/x'); return 'clone/n'; }],
  ['pushed to a non-bare clone in the same folder', (w, d) => { const o = path.join(d, 'o2'); g(d, 'clone', '-q', w, o); g(w, 'remote', 'add', 'loc', o); commit(w); g(w, 'push', '-q', 'loc', 'HEAD:refs/heads/x'); return 'clone/n'; }],
  ['branch pushed then deleted on the remote', (w, d) => { g(w, 'checkout', '-qb', 'x'); commit(w); g(w, 'push', '-q', 'origin', 'x'); g(path.join(path.dirname(path.dirname(d)), 'origin.git'), 'update-ref', '-d', 'refs/heads/x'); return 'clone/n'; }],
];
for (const [name, make] of CASES) test(`W: ${name}`, survives(make));
