/** w11706: what can happen to a closed worker's folder between the plan and the delete (w11706LastLook.test.ts, w11706AfterRename.test.ts). */
import fs from 'node:fs';
import path from 'node:path';
import { A, MIN, commit, type P } from './closedTemp.fixtures.ts';

export const put = (f: string, s = 'x') => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, s); };
const old = (f: string) => { const w = new Date(Date.now() - 600 * MIN); fs.utimesSync(f, w, w); };
type Ev = (p: P, at: string, w: string) => string | void;
export const EV: [string, Ev][] = [
  ['new file', (_p, at) => { put(path.join(at, 'n.txt')); return 'n.txt'; }],
  ['new file with an old mtime (cp -p)', (_p, at) => { put(path.join(at, 'n.txt')); old(path.join(at, 'n.txt')); return 'n.txt'; }],
  ['file moved in with an old mtime', (p, at) => { const s = path.join(p.temp, '..', 's.txt'); put(s); old(s); fs.renameSync(s, path.join(at, 's.txt')); return 's.txt'; }],
  ['edit of a tracked file', (_p, at) => { put(path.join(at, 'clone/f'), 'mine'); return 'clone/f'; }],
  ['new unpushed commit', (_p, at) => { commit(path.join(at, 'clone')); return 'clone/n'; }],
  ['deep file in ignored build dir', (_p, at) => { put(path.join(at, 'clone/.git/x/y/z')); return 'clone/.git/x/y/z'; }],
  ['worker starting', (p) => { (p.i as unknown as { comingUp: Map<string, number> }).comingUp.set(A, Date.now() + 60_000); }],
  ['message on its way', (p) => { p.i.sending.set(A, Promise.resolve()); }],
  ['request reopened (owners)', (p) => { p.i.owners = { [A]: ['w1'] }; }],
  ['portal link lost', (p) => { p.i.ws = { ...(p.i.ws as object), readyState: 3 }; }],
];
