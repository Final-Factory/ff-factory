- **A test run left by a finished worker says whose it was** (w11174, lothsahn). The log-only pass kept the two programs on
  biscuit it was built for: `scripts/testEnv.ts` drops `FF_SESSION_ID` from every test run, so they named no worker. A run
  now carries `FF_TEST_OWNER`, on Windows, macOS and Linux, and on Linux the agent scope names the worker of a program that
  carries neither. Only the pass over the daemon's node reads them; it still only logs. Docs: machines.md.
