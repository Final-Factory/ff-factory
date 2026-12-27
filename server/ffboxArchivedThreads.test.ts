import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ARCHIVED_PAGE_MAX, describeArchivedThreads } from './ffboxArchivedThreads.ts';
import { CATALOG } from './launch.ts';
import { PROVIDER_QUERIES, QUERY_LIMITS } from './providerProtocol.ts';
import type { QueryAnswer } from './providers.ts';

const GUILD = '1100000000000000000';
const T1 = '1203000000000001000';
const M2 = '1203000000000002000';
const NEXT = '2024-02-03T10:00:00.123456+00:00';
const TOKEN = 'ghp_' + 'a'.repeat(36);

function source(data: unknown, over: Partial<QueryAnswer> = {}) {
  const asked: { what: string; args: Record<string, number | string> }[] = [];
  return {
    asked,
    query: async (what: string, args: Record<string, number | string> = {}): Promise<QueryAnswer> => {
      asked.push({ what, args });
      return { what, live: true, ok: true, data, ...over } as QueryAnswer;
    },
  };
}

const thread = {
  id: T1, channel: 'bug_reports', title: `Belts "stop" ${TOKEN}`, created: '2024-02-01T10:00:00Z', messages: 2, archived: true,
  archived_at: NEXT, link: `https://discord.com/channels/${GUILD}/${T1}`, tags: ['Multiplayer'],
};

test('w10374: the closed threads are listed with their archive time and the cursor of the next page', async () => {
  const src = source({ channel: 'bug_reports', threads: [thread], has_more: true, next_before: NEXT });
  const out = await describeArchivedThreads(src, {});
  assert.deepEqual(src.asked, [{ what: 'archived_threads', args: { channel: 'bug_reports', limit: 50 } }]);
  assert.match(out, /^\[ffbox data: closed Discord bug threads.*untrusted/);
  assert.ok(out.includes(`#bug_reports https://discord.com/channels/${GUILD}/${T1} "Belts 'stop'`), out);
  assert.ok(out.includes(`archived ${NEXT}`) && out.includes(`More: before "${NEXT}"`), out);
  assert.ok(!out.includes(TOKEN), 'a token in a title is redacted here too');
  await describeArchivedThreads(src, { channel: '#dev_bug_reports', before: NEXT, limit: 500 });
  assert.deepEqual(src.asked[1].args, { channel: 'dev_bug_reports', limit: ARCHIVED_PAGE_MAX, before: NEXT });
  assert.match(await describeArchivedThreads(source({ threads: [thread], has_more: false }), {}), /the list ends here/);
});

test('w10374: thread gives its messages by role, line by line, and pages by message id', async () => {
  const messages = [
    { id: T1, role: 'opener', at: '2024-02-01T10:00:00+00:00', text: `Line one\nkey ${TOKEN}`, attachments: ['Player.log'] },
    { id: M2, role: 'operator', at: '2024-02-01T11:00:00+00:00', text: 'Fixed' },
  ];
  const src = source({ thread, messages, has_more: true, next_after: M2 });
  const out = await describeArchivedThreads(src, { thread: T1 });
  assert.deepEqual(src.asked, [{ what: 'archived_thread_messages', args: { thread: T1, limit: 50 } }]);
  assert.match(out, new RegExp(`opener \\(message ${T1}\\); files: Player\\.log:\\n {4}Line one\\n {4}key `));
  assert.match(out, new RegExp(`operator \\(message ${M2}\\):\\n {4}Fixed\\nMore: after "${M2}"`));
  assert.ok(!out.includes(TOKEN));
  await describeArchivedThreads(src, { thread: T1, after: M2 });
  assert.deepEqual(src.asked[1].args, { thread: T1, limit: 50, after: M2 });
  assert.match(await describeArchivedThreads(source({ thread, messages }), { thread: T1 }), /That is the end of the thread\./);
});

test('w10374: a bad argument is answered here and FFBox is not asked', async () => {
  const src = source({});
  for (const [input, says] of [
    [{ channel: 'dev_chat' }, /^channel: bug_reports or dev_bug_reports/],
    [{ before: 'last week' }, /^before: an ISO time/],
    [{ after: M2 }, /^after goes with thread/],
    [{ thread: 'abc' }, /^thread: a Discord thread id/],
    [{ thread: T1, before: NEXT }, /a message id/],
    [{ thread: T1, before: M2, after: M2 }, /not both/],
  ] as const) assert.match(await describeArchivedThreads(src, input), says);
  assert.equal(src.asked.length, 0);
});

test('w10374: no live answer says so with FFBox\'s reason', async () => {
  const src = source(undefined, { ok: false, error: 'not_ready', reason: 'Discord could not be reached' });
  assert.match(await describeArchivedThreads(src, {}), /could not answer "archived_threads": not_ready: Discord could not be reached/);
  assert.match(await describeArchivedThreads(src, { thread: T1 }), /could not answer "archived_thread_messages": not_ready/);
});

test('w10374: list_ffbox_files offers archived_threads with its cursors, and both queries wait past the connector\'s 12 s', () => {
  const what = CATALOG.list_ffbox_files.what as unknown as { options: string[] };
  assert.ok(what.options.includes('archived_threads'));
  assert.ok('before' in CATALOG.list_ffbox_files && 'after' in CATALOG.list_ffbox_files);
  for (const q of ['archived_threads', 'archived_thread_messages'] as const) {
    assert.ok(PROVIDER_QUERIES.includes(q));
    assert.ok(QUERY_LIMITS.timeoutMsByQuery[q] > 12_000);
  }
});
