- **The Windows baseline runner can enforce** (w7327, stage 2 of w7248): under effective `enforce` it downloads the node
  main's `server/agentNodePin.ts` pins (zip and node.exe SHA-256 checked, cached in its admin-only folder) and runs main's
  `scripts/worker/baselineEnforce.ts` as SYSTEM. That refreshes the read log task's helper (with the SID the registered
  SYSTEM task already carries) and the runner itself (only when it parses), and nothing else; nothing runs when both are
  current. New status keys `enforce`, `made`, `skipped`, `failed`, `node`. No machine has it on: `deploy/baseline-runner.conf`
  stays `default warn`. Linux and macOS act as warn until review w7275 N1 is settled. Also: review w7275's notes N2, N5 and
  N7 (#1780), `all <mode>` in the conf, and tar errors under PowerShell 5.1 now reach the runner's status.
