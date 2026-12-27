/** w11706: what happens to a closed worker's folder after its rename puts it back (split from w11706LastLook.test.ts, w11727). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { A, C, place, peer, there, repo, age, go, afterRename } from './test/closedTemp.fixtures.ts';
import { EV } from './test/lastLook.fixtures.ts';

for (const [name, ev] of EV) {
  test(`T2 after the rename: ${name}`, async (t) => {
    const p = place(t); const dir = p.folder(A); repo(p, dir); age(dir); p.pass(60);
    let hit = 0;
    await go(p, dir, afterRename(p, (m) => { if (!hit++) ev(p, m, ''); }));
    assert.equal(hit > 0, true, 'renamed'); assert.ok(there(dir), 'folder gone or not put back: ' + fs.readdirSync(p.temp));
  });
}
for (const [name, o] of [['live', { live: [C] }], ['stale 80 s', { at: new Date(Date.now() - 80_000).toISOString() }], ['disconnected', { connected: false }], ['owner', { owners: { [C]: ['w9'] } }]] as [string, object][]) test(`T3 other portal, after the rename: ${name}`, async (t) => {
  const p = place(t); const q = peer(p); const dir = p.folder(C); age(dir); p.pass(60);
  let hit = 0;
  await go(p, dir, afterRename(p, () => { if (!hit++) q.write(o); }));
  assert.ok(hit, 'renamed'); assert.ok(there(dir), 'gone');
});
test('T3 control: other portal closed worker goes', async (t) => { const p = place(t); peer(p); const dir = p.folder(C); age(dir); p.pass(60); await go(p, dir); assert.equal(there(dir), false); });
