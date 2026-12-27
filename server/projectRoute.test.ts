// w9008 (shared/projectRoute.ts, server/projectRoute.ts): unit tests for orchestrator-driven cross-project routing
// (`route_to_project`), grant isolation, multi-part routing, cell & built-in hub delivery, reply polling, and body checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TranscriptEvent } from '../shared/types.ts';
import { checkRouteBody, routeFollowUpTo, routeLine, routeReplyLine, routeReplySeq, routeReplyTo, ROUTE_MSG_MAX } from '../shared/projectRoute.ts';
import { ProjectRoutes, ROUTES_IN_FLIGHT } from './projectRoute.ts';
import { signPersonWordsProof, verifyPersonWordsProof } from './masterMessage.ts';

test('checkRouteBody validates id, person, message, and optional personWords', () => {
  assert.equal(typeof checkRouteBody(null), 'string');
  assert.equal(typeof checkRouteBody({ id: 'bad', person: 'ben', message: 'hi' }), 'string');
  assert.equal(typeof checkRouteBody({ id: 'r1234567890', person: '!', message: 'hi' }), 'string');
  assert.equal(typeof checkRouteBody({ id: 'r1234567890', person: 'ben', message: '   ' }), 'string');
  assert.equal(typeof checkRouteBody({ id: 'r1234567890', person: 'ben', message: 'x'.repeat(ROUTE_MSG_MAX + 1) }), 'string');

  const ok = checkRouteBody({ id: 'r1234567890', person: 'ben', message: 'Fix build', personWords: 'fix wingman build' });
  assert.deepEqual(ok, { id: 'r1234567890', person: 'ben', message: 'Fix build', personWords: 'fix wingman build' });

  const replyReq = checkRouteBody({ id: 'r1234567890', person: 'ben' }, false);
  assert.deepEqual(replyReq, { id: 'r1234567890', person: 'ben', message: '' });
});

test('routeLine and routeReplyTo round-trip a routed message and its reply', () => {
  const line = routeLine({ id: 'rabcdef1234', displayName: 'Ben', message: 'File a fix for the login button.', personWords: 'Fix login button in Wingman' });
  assert.match(line, /^\[routed from All projects rabcdef1234\]/);
  assert.match(line, /Fix a fix|File a fix for the login button\./);
  assert.match(line, /Fix login button in Wingman/);

  const events: TranscriptEvent[] = [
    { seq: 1, t: '2026-12-11T15:00:00Z', kind: 'user', from: 'system', text: line },
    { seq: 2, t: '2026-12-11T15:00:05Z', kind: 'assistant', text: 'Filed w42 for the Wingman login button.' },
  ];
  assert.deepEqual(routeReplyTo(events, 'rabcdef1234'), { done: false, text: 'Filed w42 for the Wingman login button.' });

  events.push({ seq: 3, t: '2026-12-11T15:00:06Z', kind: 'result', ok: true, text: '', costUsd: 0, turns: 1, durationMs: 1000 });
  assert.deepEqual(routeReplyTo(events, 'rabcdef1234'), { done: true, text: 'Filed w42 for the Wingman login button.' });
  assert.deepEqual(routeReplyTo(events, 'rother99999'), { done: false, text: '', missing: true });

  const back = routeReplyLine({ id: 'rabcdef1234', project: 'Wingman', text: 'Filed w42.' });
  assert.match(back, /^\[routed reply rabcdef1234\] Wingman's orchestrator/);
  assert.match(back, /Filed w42\./);
});

test('ProjectRoutes enforces grants, routes to cells by id or name, and delivers reply back to master orchestrator', async () => {
  const calls: { project: string; path: string; body: unknown }[] = [];
  const sent: { session: string; text: string }[] = [];
  const scheduled: (() => void)[] = [];
  const routes = new ProjectRoutes({
    tabs: (u) => (u === 'ben' ? [{ id: 'final-factory', name: 'Final Factory', builtIn: true }, { id: 'wingman', name: 'Wingman' }] : []),
    call: async (project, path, body) => {
      calls.push({ project, path, body });
      if (path === '/internal/route') return { status: 200, body: '{"ok":true}' };
      if (path === '/internal/route-reply') return { status: 200, body: JSON.stringify({ done: true, text: 'Filed w77 in Wingman.' }) };
      return { status: 404, body: 'not found' };
    },
    send: (session, text) => sent.push({ session, text }),
    later: (fn) => scheduled.push(fn),
  });

  // Unheld project refused with same message as nonexistent (w8913 isolation).
  const denied = await routes.route({ username: 'ben', displayName: 'Ben', askerSession: 's-portal', askerPortal: true, project: 'secret-proj', message: 'do stuff' });
  assert.match(denied, /^refused: Ben holds no project "secret-proj"/);

  // Routed by project name ("Wingman") -> resolves to id 'wingman'.
  const ok = await routes.route({ username: 'ben', displayName: 'Ben', askerSession: 's-portal', askerPortal: true, project: 'Wingman', message: 'Check CI failure', personWords: 'check wingman CI' });
  assert.match(ok, /^routed to Ben's own orchestrator in Wingman as r[0-9a-z]+/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.project, 'wingman');
  assert.equal(calls[0]!.path, '/internal/route');

  // Poll triggers reply delivery back to s-portal.
  assert.equal(scheduled.length, 1);
  await scheduled.shift()!();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.session, 's-portal');
  assert.match(sent[0]!.text, /Filed w77 in Wingman\./);
});

test('ProjectRoutes lets the portal orchestrator route to a built-in hub project, while blocking self-routing from a project orchestrator', async () => {
  const localDelivered: unknown[] = [];
  const sent: { session: string; text: string }[] = [];
  const scheduled: (() => void)[] = [];
  const routes = new ProjectRoutes({
    tabs: () => [{ id: 'final-factory', name: 'Final Factory', builtIn: true }],
    call: async () => ({ status: 0, body: 'no cell' }),
    localRoute: (a) => {
      localDelivered.push(a);
      return { status: 200, body: { ok: true } };
    },
    localReply: () => ({ done: true, text: 'Filed w9010 in Final Factory.' }),
    send: (session, text) => sent.push({ session, text }),
    later: (fn) => scheduled.push(fn),
  });

  // Non-portal (Final Factory's own) orchestrator cannot route to itself.
  const selfRefused = await routes.route({ username: 'ben', displayName: 'Ben', askerSession: 's-ff', askerPortal: false, project: 'final-factory', message: 'do it' });
  assert.match(selfRefused, /^refused: Final Factory is this project/);

  // Portal (master) orchestrator CAN route to built-in Final Factory in-process.
  const ok = await routes.route({ username: 'ben', displayName: 'Ben', askerSession: 's-portal', askerPortal: true, project: 'final-factory', message: 'Fix belt splitter' });
  assert.match(ok, /^routed to Ben's own orchestrator in Final Factory/);
  assert.equal(localDelivered.length, 1);

  await scheduled.shift()!();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /Filed w9010 in Final Factory\./);
});

test('ProjectRoutes enforces ROUTES_IN_FLIGHT limit per asker session', async () => {
  const routes = new ProjectRoutes({
    tabs: () => [{ id: 'wingman', name: 'Wingman' }],
    call: async () => ({ status: 200, body: '{"ok":true}' }),
    send: () => undefined,
    later: () => undefined,
  });
  for (let i = 0; i < ROUTES_IN_FLIGHT; i++) {
    const r = await routes.route({ username: 'ben', displayName: 'Ben', askerSession: 's-portal', askerPortal: true, project: 'wingman', message: `task ${i}` });
    assert.match(r, /^routed to/);
  }
  const over = await routes.route({ username: 'ben', displayName: 'Ben', askerSession: 's-portal', askerPortal: true, project: 'wingman', message: 'too many' });
  assert.match(over, /^refused: \d+ routed messages/);
});

test('w10807: ProjectRoutes persists pending routes across hub restart, signs personWords proof, and delivers async follow-ups', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w10807-route-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const secret = 'b'.repeat(64);
  let now = 7_000_000;
  const sent: { session: string; text: string }[] = [];
  const transcript: TranscriptEvent[] = [];
  let capturedRoutePayload: Record<string, unknown> | undefined;

  const callCell = async (_project: string, p: string, body: unknown) => {
    const b = body as Record<string, unknown>;
    if (p === '/internal/route') {
      capturedRoutePayload = b;
      transcript.push({
        seq: 1,
        t: '2026-12-23T20:00:00Z',
        kind: 'user',
        from: 'system',
        text: routeLine({ id: b.id as string, displayName: 'Ben', message: b.message as string, personWords: b.personWords as string }),
      });
      return { status: 200, body: '{"ok":true}' };
    }
    if (p === '/internal/route-reply') {
      const id = b.id as string;
      if (typeof b.afterSeq === 'number') {
        return { status: 200, body: JSON.stringify(routeFollowUpTo(transcript, id, b.afterSeq)) };
      }
      const reply = routeReplyTo(transcript, id);
      const seq = reply.done ? routeReplySeq(transcript, id) : undefined;
      return { status: 200, body: JSON.stringify(seq !== undefined ? { ...reply, seq } : reply) };
    }
    return { status: 404, body: 'not found' };
  };

  const scheduled1: (() => void)[] = [];
  const routes1 = new ProjectRoutes({
    dataDir: dir,
    tabs: () => [{ id: 'wingman', name: 'Wingman' }],
    call: callCell,
    signPersonWords: (project, a) => signPersonWordsProof(secret, { project, ...a }),
    send: (session, text) => sent.push({ session, text }),
    now: () => now,
    later: (fn) => scheduled1.push(fn),
  });

  const ok = await routes1.route({
    username: 'ben',
    displayName: 'Ben',
    askerSession: 's-portal',
    askerPortal: true,
    project: 'wingman',
    message: 'Run the test suite and report back',
    personWords: 'run wingman tests and tell me when done',
    verifiedPersonWords: true,
  });
  const id = ok.match(/as (r[0-9a-z]+)/)![1]!;
  assert.ok(capturedRoutePayload?.personWordsProof, 'verified personWords carries signed proof');
  assert.equal(
    verifyPersonWordsProof(
      secret,
      {
        project: 'wingman',
        id,
        person: 'ben',
        personWords: 'run wingman tests and tell me when done',
        proof: capturedRoutePayload!.personWordsProof as { v: 1; at: number; sig: string },
      },
      now,
    ),
    true,
  );

  // Simulate hub restart before Turn 1 finishes.
  const scheduled2: (() => void)[] = [];
  new ProjectRoutes({
    dataDir: dir,
    tabs: () => [{ id: 'wingman', name: 'Wingman' }],
    call: callCell,
    send: (session, text) => sent.push({ session, text }),
    now: () => now,
    later: (fn) => scheduled2.push(fn),
  });
  assert.equal(scheduled2.length, 1, 'restarted ProjectRoutes resumes persisted poll');

  // Turn 1 finishes -> initial reply delivered.
  transcript.push(
    { seq: 2, t: '2026-12-23T20:00:05Z', kind: 'assistant', text: 'Started worker for Wingman tests; will report back.' },
    { seq: 3, t: '2026-12-23T20:00:06Z', kind: 'result', ok: true, text: '', costUsd: 0, turns: 1, durationMs: 1000 },
  );
  await scheduled2.shift()!();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, new RegExp(`^\\[routed reply ${id}\\]`));

  // Async follow-up Turn 2 referencing id finishes -> follow-up delivered.
  transcript.push(
    { seq: 4, t: '2026-12-23T20:02:00Z', kind: 'user', from: 'system', text: '[worker update] all tests passed' },
    { seq: 5, t: '2026-12-23T20:02:05Z', kind: 'assistant', text: `Follow-up for ${id}: all 42 Wingman tests passed.` },
    { seq: 6, t: '2026-12-23T20:02:06Z', kind: 'result', ok: true, text: '', costUsd: 0, turns: 1, durationMs: 1000 },
  );
  await scheduled2.shift()!();
  assert.equal(sent.length, 2);
  assert.match(sent[1]!.text, new RegExp(`^\\[routed follow-up ${id}\\]`));
  assert.match(sent[1]!.text, /all 42 Wingman tests passed/);
});
