- **The installer's administrator step would keep an enforce runner that refreshed itself** (w7354, warn only). Under
  enforce (`runner.conf` `mode=enforce`, a status under 3 hours old with `effective=enforce`), when the runner in
  `%ProgramData%\FFFactoryBaseline` is the one main's fetched commit gives and this install's is not, the step now says it
  would keep it. It still places this install's, as before, until `KEEP_ENFORCE_RUNNER` turns to enforce. The runner's
  own refresh (run from its fetched code) is never held back. Found by review w7348 (finding 4).
