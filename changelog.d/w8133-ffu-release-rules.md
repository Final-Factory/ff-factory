- **An FFU release or a new play build has its own brief** (w8133, lothsahn: "Let's only create zips when we ask for
  releases. Make a process similar to FF1 where we can request releases"; "it should be possible for ben or I to ask
  for a new play build and trigger that run"). `read_rules release` ends with a paragraph that sends both to ffu's
  `play.yml` (`gh workflow run play.yml -R Final-Factory/ffu`, `-f release=true` for a release), not to FF1's two lanes:
  no version bump, FFBox, card, build_plan, Steam or patch-notes post. Docs: orchestrators.md ("Two release lanes"), ffu's
  docs/releases.md. Tests: `w8133FfuRelease.test.ts`.
