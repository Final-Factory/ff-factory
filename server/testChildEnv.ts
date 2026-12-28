// w11783: the environment for a program a test starts (unity-slot, a bench helper, a daemon and its agent hosts), or hands to
// their code in its own process. server/unitySlots.test.ts, run without scripts/testEnv.ts, spread a worker's process.env into
// unity-slot, which filed a real request with the computer's daemon; the run was stopped and the request stood on, under a
// session the test had made up, so nobody could end it. So, with or without the guard:
// - it names no daemon (a test that runs a daemon's calls of its own passes that one's address in `extra`);
// - every node program in it ends within a second of this process (server/testLifeline.cjs);
// - it says whose test run it is (FF_TEST_OWNER, w11174), for what is not node.
import { createRequire } from 'node:module';
import path from 'node:path';
import { RPC_ENV, TOKEN_ENV } from '../machine/daemonRpc.ts';
import { testOwner } from '../shared/testOwner.ts';

// Forward slashes and quotes: in NODE_OPTIONS a space ends an option and a backslash escapes.
const LIFELINE = path.join(import.meta.dirname, 'testLifeline.cjs').replace(/\\/g, '/');

// A runner that was itself ended by force leaves its test files running, and with them all they started: end with it too.
if (process.env.NODE_TEST_CONTEXT) (createRequire(import.meta.url)(LIFELINE) as { endWith(pid: number): void }).endWith(process.ppid);

/** What ends a node program, and every one it starts, once this process is gone; `had`: NODE_OPTIONS it gets anyway. */
export const lifelineEnv = (had?: string): { NODE_OPTIONS: string; TEST_RUN_PID: string } => ({
  NODE_OPTIONS: `${had ? `${had} ` : ''}--require "${LIFELINE}"`,
  TEST_RUN_PID: String(process.pid),
});

export function testChildEnv(extra: NodeJS.ProcessEnv = {}, from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...from, ...lifelineEnv(from.NODE_OPTIONS) };
  delete env[RPC_ENV];
  delete env[TOKEN_ENV];
  const owner = testOwner(from);
  if (owner) env.FF_TEST_OWNER = owner;
  return { ...env, ...extra };
}
