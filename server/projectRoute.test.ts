// w9008 (shared/projectRoute.ts, server/projectRoute.ts): unit tests for orchestrator-driven cross-project routing
// (`route_to_project`), grant isolation, multi-part routing, cell & built-in hub delivery, reply polling, and body checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { TranscriptEvent } from '../shared/types.ts';
import { checkRouteBody, routeLine, routeReplyLine, routeReplyTo, ROUTE_MSG_MAX } from '../shared/projectRoute.ts';
import { ProjectRoutes, ROUTES_IN_FLIGHT } from './projectRoute.ts';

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
