- **The offline backstop holds for a daemon that is still starting or mid-update, and no longer for one that still dials**
  (w6806, still warn-only). All three warnings it gave from 2026-11-28 to 12-02 were wrong. Two came while the portal
  itself was failing and every daemon kept dialling (2026-11-30). One came while LothDesktop's daemon spent 26 minutes
  starting under a full CPU (2026-12-02, w7646). It now runs for worker root installs only, keeps its 30 minutes across
  portal restarts (`Machine.backstopAt`), skips `noSsh` installs, holds while an update job over the link is under way,
  and reads the daemon's log over ssh to hold while a start after the drop still writes (`server/daemonStartLog.ts`,
  shared with the update job). Docs: `docs/machines.md` "The offline backstop". Tests: `server/machines.test.ts`.
