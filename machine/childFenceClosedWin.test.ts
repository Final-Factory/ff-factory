/**
 * The live fence tests of closed workers' clean-ups (closedFenced.test.ts, closedFencedPush.test.ts; w11561) as a signed-in
 * person's daemon runs them on Windows, as childFenceWin.test.ts says; apart from it so that neither sets its shard's time (w11727).
 */
import test from 'node:test';
import { holdsAsDaemon } from './daemonRunTestKit.ts';
import { win } from './fencedTestKit.ts';

test("the live fence tests of closed workers' clean-ups hold for an unelevated daemon", { skip: !win && 'needs Windows', timeout: 290_000 }, (t) =>
  holdsAsDaemon(t, ['closedFenced', 'closedFencedPush'], 0));
