- **Per-session Claude account picks persist across portal restarts while still switching on dead accounts** (w10138, lothsahn).
  `Vault.lastPick` is now persisted atomically to `data/vault-picks.json` (entry IDs only, no secrets), so resumed sessions stay on
  the same Claude org across portal restarts and deploys instead of losing preserved thinking blocks and prompt cache on Opus/Sonnet 5.6.
  When a pinned account cannot serve the session—exhausted (100%), retired (`>=99%` or per-token cap), hit a mid-turn or turn-blocking
  usage/rate limit, removed/disabled, unopenable with the vault key, or refused by Claude—the session switches to a working account in
  the same pool and persists the new pick.
