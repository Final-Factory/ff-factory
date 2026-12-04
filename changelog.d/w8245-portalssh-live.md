- **`set_app_config portalSsh` applies at once** (w8245). It wrote config.json but never reached the running portal, so
  its read-back said null and the installer's answer kept the old mode until a restart: "set it back to warn", the way
  back from an enforce that locks the portal out (docs/portal-ssh-key.md), needed one. Now the installer's answer
  changes at once; a connected daemon's report-only copy of the mode updates when it next connects. It was the only
  settable key with no live branch. A new test walks every key set_app_config takes (but the write-only FFBox token),
  sets it and then null, and fails, by name, for any the running config does not follow. Tests: `appConfigLive.test.ts`.
