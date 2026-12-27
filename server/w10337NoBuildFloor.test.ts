// w10337: a request that builds no FFU checkout (w10329, a 268 KB standalone program) needs neither the 30 GB a cold cargo
// build takes nor an ffu build slot, so a computer without them still takes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildWorkOf, cargoShortOf, isFfuCargoWork, saysNoFfuBuild, unfitWhy } from '../shared/capacity.ts';
import { LOTH, putRequests, setup } from './orchestratorsTestKit.ts';

const GB = 1024 ** 3;
const mark = (build: boolean) => ({ build, at: '', by: 'dispatcher', note: '' });
type W = Parameters<typeof unfitWhy>[0];
const w = { repo: 'Final-Factory/ffu', needs: 'agent', title: 'Intel Vulkan repro', brief: 'A 268 KB standalone program.', notes: [] } as unknown as W;

test('w10337: work that builds no FFU checkout is not held to the cold build floor', () => {
  const fit = { m5: { cargoShort: cargoShortOf(20 * GB, 15) } };
  assert.match(unfitWhy(w, 'm5', fit) ?? '', /under the 30 GB .*ffu_build false/);
  const said = { ...w, brief: 'This needs no ffu build slot and no ffu checkout; a few GB free is enough.' };
  assert.equal(unfitWhy(said, 'm5', fit), undefined);
  assert.equal(unfitWhy({ ...w, ffuBuildMark: mark(false) }, 'm5', fit), undefined);
  assert.equal(isFfuCargoWork({ ...said, ffuBuildMark: mark(true) }), true, 'the mark beats the words');
});

test('w10337: a worker\'s note about the hour does not make a build request a build-free one', () => {
  assert.equal(isFfuCargoWork({ ...w, notes: [{ at: '', text: 'waiting on CI; it uses no ffu slot now, and needs no ffu checkout' }] } as W), true);
});

test('w10337: a computer barred from build work still refuses FFU work by its words', () => {
  assert.match(buildWorkOf({ ...w, ffuBuildMark: mark(false) }) ?? '', /FFU work/);
});

test('w10337: only a statement about what the work needs reads as no FFU build', () => {
  for (const t of ['It needs no ffu build slot', "this doesn't need an ffu checkout", 'Builds no FFU checkout.', 'does not build any ffu checkout']) assert.equal(saysNoFfuBuild(t), true, t);
  for (const t of ['no ffu build slot free on m5', 'It has no ffu build slot yet', 'needs an ffu build slot', 'there is no ffu checkout there', 'takes no ffu build slot now', 'stuck with no ffu slot', 'FFU: fix the build']) assert.equal(saysNoFfuBuild(t), false, t);
});

test('w10337: decide_work ffu_build marks a request without another decision, and a later one takes it back', async (t) => {
  const { store, call, dispatcher } = setup(t);
  putRequests(store, [{ id: 'w1', by: LOTH, status: 'new', title: 'FFU: Intel Vulkan repro', brief: 'A standalone program.', repo: 'Final-Factory/ffu' }]);
  const now = () => store.work.get('w1')!;
  assert.equal(isFfuCargoWork(now()), true);
  const r = await call(dispatcher().info, 'decide_work', { id: 'w1', ffu_build: false, note: 'a 268 KB program, no checkout' });
  assert.equal(r.isError, false, r.text);
  assert.equal(now().ffuBuildMark?.build, false);
  assert.equal(now().status, 'new', 'only the mark changes');
  assert.equal(isFfuCargoWork(now()), false);
  await call(dispatcher().info, 'decide_work', { id: 'w1', ffu_build: true, note: 'it builds after all' });
  assert.equal(isFfuCargoWork(now()), true);
});
