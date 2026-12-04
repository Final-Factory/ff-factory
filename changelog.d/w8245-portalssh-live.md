- **`set_app_config portalSsh` applies at once** (w8245). It wrote config.json but never reached the running portal, so
  its read-back said null, and the installer's answer and the daemons' `portal_ssh` message kept the old mode until a
  restart: "set it back to warn", the way back from an enforce that locks the portal out (docs/portal-ssh-key.md),
  needed one. It was the only settable key with no live branch. A new test walks every key set_app_config takes and
  fails, by name, for any whose read-back does not match what it wrote. Tests: `appConfigLive.test.ts`.
