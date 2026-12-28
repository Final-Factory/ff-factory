- **A test run without its guard can no longer file a real Unity slot request, and a stopped run leaves nothing waiting**
  (w11783, lothsahn): a plain `node --test` handed the tests this computer's daemon, and `server/unitySlots.test.ts` stood
  in the real queue. The daemon's client (`machine/daemonRpc.ts`) now refuses such a run and names `npm test`; tests that
  start our programs use `server/testChildEnv.ts`, which leaves the daemon out and ends them with the test run
