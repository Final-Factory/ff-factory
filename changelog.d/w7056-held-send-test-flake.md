- **The held-offline-send test no longer flakes on a loaded runner** (w7056). `machine: offline sessions show stopped and
  refuse messages` waited for the transcript to be exactly 4 and then 6 events long, polling every 20 ms; the held message's
  user event and its reply can land between two polls, so the count went from 3 to 5 and the wait ran out (CI run
  46289291548). It now waits for each reply and checks the whole transcript. Delivery itself was on time: the drain
  `RESUME_DELAY_MS` after the hello sends it (machines.ts). Test only.
