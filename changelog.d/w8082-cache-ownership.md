- **An elevated Windows update no longer walks `cache` and `cache-medium` to re-own them** (w8082, lothsahn). On
  LothDesktop, giveRoot's `icacls V:\ffw\cache /setowner /T` covered 7.2 million entries (cache\slots alone 5.9 million
  files) for 30+ minutes, every sampled one already the user's. Only the daemon's task (LeastPrivilege) and its workers
  write there, as that user; the install and update never do. giveRoot now gives those folders alone, reads the owner of
  their children and of each `cache/slots/<sandbox>` and its tool folders (`daemonOnlySample`, `notOwnedBy`: one
  PowerShell, by SID), and gives one whole only where it is not the user's. Measured on BEAST on a scratch cache of 56
  slots x 7 tools (396k entries): the old walk 24.0 and 28.5 s, the new step 1.2 and 3.0 s. macOS and Linux have no
  ownership walk in the install or update. Tests: `giveList.test.ts`.
