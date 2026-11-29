- **Agents run the pinned claude** (w7004 step 5, every OS): the Agent SDK's own binary, which package-lock.json fixes and
  `npm ci` places, instead of the claude the install found on the computer. The Low copy, the usage probe and the baseline's
  `claude` use the same one, decided once per start and logged, and every agent gets `DISABLE_AUTOUPDATER=1`, so claude no
  longer updates itself outside the root. daemon.json `pinnedClaude: "off"` is the ops worker's emergency switch back to
  the computer's claude; docs/worker-install.md now lists the emergency route for every pinned tool. Tests: `baseline.test.ts`.
