import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readTabsCopy, TABS_COPY_V, tabsCopy, type TabCopy, type TabsCopy } from '../shared/tabsCopy.ts';

const FF: TabCopy = { id: 'final-factory', name: 'Final Factory', role: 'owner', path: '/' };
const WINGMAN: TabCopy = { id: 'wingman', name: 'Wingman', role: 'member', path: '/p/wingman/', waiting: 2 };
const BAR: TabsCopy = { projects: [FF, WINGMAN], admin: false, portal: true };

/** A stored record with one thing changed, as a browser could hold after another build or another hand wrote it. */
function stored(change: (r: { v: unknown; user: unknown; projects: unknown; admin: unknown; portal: unknown }) => void): string {
  const r = JSON.parse(tabsCopy('ben', BAR));
  change(r);
  return JSON.stringify(r);
}

test('tabsCopy: the bar comes back as it was saved, for the person it was saved for (w8938)', () => {
  assert.deepEqual(readTabsCopy(tabsCopy('ben', BAR), 'ben'), BAR);
  // A count of nothing is no badge: not stored, and the same record is the same string (the page writes only a change).
  const none = { ...BAR, projects: [FF, { ...WINGMAN, waiting: 0 }] };
  assert.deepEqual(readTabsCopy(tabsCopy('ben', none), 'ben')?.projects[1], { id: 'wingman', name: 'Wingman', role: 'member', path: '/p/wingman/' });
  assert.equal(tabsCopy('ben', readTabsCopy(tabsCopy('ben', BAR), 'ben')!), tabsCopy('ben', BAR));
  // Only what the bar draws is kept, whatever else the hub's answer carries one day.
  const more = { ...BAR, projects: [{ ...FF, secret: 'x' } as TabCopy, WINGMAN] };
  assert.equal(tabsCopy('ben', more), tabsCopy('ben', BAR));
});

test("tabsCopy: another person's bar, another version's and a broken record are not drawn (w8938)", () => {
  const copy = tabsCopy('ben', BAR);
  assert.equal(readTabsCopy(copy, 'scott'), undefined, 'the next person at this browser');
  assert.equal(readTabsCopy(copy, undefined), undefined, 'nobody known yet');
  assert.equal(readTabsCopy(copy, ''), undefined);
  assert.equal(readTabsCopy(null, 'ben'), undefined);
  assert.equal(readTabsCopy('', 'ben'), undefined);
  assert.equal(readTabsCopy('{"v":1,', 'ben'), undefined, 'not JSON');
  assert.equal(readTabsCopy('null', 'ben'), undefined);
  assert.equal(readTabsCopy('[]', 'ben'), undefined);
  assert.equal(readTabsCopy('"ben"', 'ben'), undefined);
  assert.equal(readTabsCopy(stored((r) => (r.v = TABS_COPY_V + 1)), 'ben'), undefined, 'a later version');
  assert.equal(readTabsCopy(stored((r) => (r.projects = { 0: FF })), 'ben'), undefined);
  assert.equal(readTabsCopy(stored((r) => (r.admin = 'yes')), 'ben'), undefined);
  assert.equal(readTabsCopy(stored((r) => (r.portal = undefined)), 'ben'), undefined);
  assert.equal(readTabsCopy(stored((r) => (r.projects = Array.from({ length: 201 }, (_, i) => ({ ...WINGMAN, id: `p-${i}`, path: `/p/p-${i}/` })))), 'ben'), undefined);
});

test('tabsCopy: a stored tab points at its own project page and nowhere else (w8938)', () => {
  const withTab = (tab: unknown) => readTabsCopy(stored((r) => (r.projects = [FF, tab])), 'ben');
  assert.deepEqual(withTab(WINGMAN)?.projects.map((p) => p.path), ['/', '/p/wingman/']);
  for (const path of ['https://evil.example/', '//evil.example/', 'javascript:alert(1)', '/p/other/', '/p/wingman', '/p/wingman/#/x', '/p/wingman/../', '', ' /', 7, null]) {
    assert.equal(withTab({ ...WINGMAN, path }), undefined, `path ${JSON.stringify(path)}`);
  }
  for (const id of ['Wingman', 'w', '-wingman', 'wing man', 'wingman/', 'a'.repeat(33), '', 3]) {
    assert.equal(withTab({ ...WINGMAN, id, path: `/p/${String(id)}/` }), undefined, `id ${JSON.stringify(id)}`);
  }
  assert.equal(withTab({ ...WINGMAN, name: '' }), undefined);
  assert.equal(withTab({ ...WINGMAN, name: 'x'.repeat(201) }), undefined);
  assert.equal(withTab({ ...WINGMAN, name: ['Wingman'] }), undefined);
  assert.equal(withTab({ ...WINGMAN, role: 'admin' }), undefined);
  for (const waiting of [-1, 1.5, '2', Number.NaN, null]) assert.equal(withTab({ ...WINGMAN, waiting }), undefined, `waiting ${String(waiting)}`);
  assert.equal(withTab(null), undefined);
  assert.equal(withTab('wingman'), undefined);
  // One tab per project and one page per tab: a record that lists either twice is not a bar.
  assert.equal(withTab(FF), undefined);
  assert.equal(withTab({ ...WINGMAN, path: '/' }), undefined);
});

test('tabsCopy: a project the hub has no way to stays down in the copy, so a reload reads it no sooner (w8987)', () => {
  const down = { ...BAR, projects: [FF, { ...WINGMAN, down: true }] };
  assert.equal(readTabsCopy(tabsCopy('ben', down), 'ben')?.projects[1].down, true);
  assert.equal(readTabsCopy(tabsCopy('ben', { ...BAR, projects: [FF, { ...WINGMAN, down: false }] }), 'ben')?.projects[1].down, undefined);
  const bad = stored((r) => ((r.projects as { down?: unknown }[])[1].down = 'yes'));
  assert.equal(readTabsCopy(bad, 'ben'), undefined);
});
