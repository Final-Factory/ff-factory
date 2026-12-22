import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SessionInfo } from '../shared/types.ts';
import { chatOwner, otherChats } from '../web/src/chatRows.ts';

/** w9026: a portal owner has a project orchestrator and a `portal: true` All-projects one; the sidebar shows each person once. */
const personal = (id: string, userId: string, displayName: string, portal = false) =>
  ({ id, kind: 'orchestrator', orchestratorRole: 'personal', title: portal ? `${displayName} · FF Factory` : displayName, requestedBy: { userId, displayName }, ...(portal ? { portal: true } : {}) }) as SessionInfo;

const benProject = personal('o-ben', 'ben', 'Ben');
const benPortal = personal('p-ben', 'ben', 'Ben', true);
const lothProject = personal('o-loth', 'lothsahn', 'Lothsahn');
const lothPortal = personal('p-loth', 'lothsahn', 'Lothsahn', true);
const dispatcher = { id: 'd', kind: 'orchestrator', orchestratorRole: 'dispatcher', title: 'Dispatcher' } as SessionInfo;
const sessions = [benPortal, lothPortal, dispatcher, benProject, lothProject];
const ids = (rows: SessionInfo[]) => rows.map((s) => s.id);

test('chatOwner names a project orchestrator, never a portal one or the dispatcher', () => {
  assert.equal(chatOwner(benProject)?.userId, 'ben');
  assert.equal(chatOwner(benPortal), undefined);
  assert.equal(chatOwner(dispatcher), undefined);
});

test('project view: Lothsahn sees Ben once, by his project orchestrator', () => {
  assert.deepEqual(ids(otherChats(sessions, ['o-loth', 'o-loth'], 'lothsahn')), ['o-ben']);
});

test('All projects: Lothsahn sees Ben once and never his own project orchestrator', () => {
  assert.deepEqual(ids(otherChats(sessions, ['p-loth', 'o-loth'], 'lothsahn')), ['o-ben']);
});

test('All projects: Ben sees Lothsahn once and not himself', () => {
  assert.deepEqual(ids(otherChats(sessions, ['p-ben', 'o-ben'], 'Ben')), ['o-loth']);
});

test('one row per person even with two project orchestrators for them', () => {
  const twice = [...sessions, personal('o-ben-2', 'BEN', 'Ben')];
  assert.deepEqual(ids(otherChats(twice, ['o-loth'], 'lothsahn')), ['o-ben']);
});
