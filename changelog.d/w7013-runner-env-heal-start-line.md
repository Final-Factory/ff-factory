- **Runner env heal start-up line** (w7013): the daemon logs `runner env heal: <mode> (w7013)` at start on every OS, so
  the switch can be confirmed from daemon.log without reading daemon.json. Log only, no behaviour change. Test:
  `w5999RunnerEnv.test.ts`.
