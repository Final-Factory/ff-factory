- The probe's headless Chromium is reachable by the portal's account (w8927): fff-update fetches it under umask 022 and
  makes every folder of it readable by all, which mends the 0700 folders the first fetch left (the ops worker's
  `fffctl user probe --browser` saw "Executable doesn't exist"). A release whose own Playwright cannot launch that
  Chromium as fff, or whose Chromium could not be fetched, is no longer deployed: its build fails and says why.
