// No imports: scripts/testEnv.ts loads this before it has cleaned the environment.

/** FF_TEST_OWNER: the worker whose test run a process is part of, since scripts/testEnv.ts drops FF_SESSION_ID. No spaces. */
export function testOwner(env: Record<string, string | undefined>): string | undefined {
  if (!env.FF_SESSION_ID) return env.FF_TEST_OWNER;
  return [env.FF_SESSION_ID, env.FF_MACHINE_ID, env.FF_WORKER_ROOT, env.FF_DAEMON_SCOPE, env.FF_TIMED_RUN, env.FF_SANDBOX_ID].map((v) => encodeURIComponent(v ?? '')).join(',');
}
