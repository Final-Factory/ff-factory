- Timed turns stay quiet to their end, or say that they did not (w11514). A timed turn pauses other sessions' builds for up to
  35 minutes (was 15, less than a turn), counted per session, and at most 90 minutes over turns back to back. Paused builds and
  parked CI jobs now end a turn at its 30-minute limit, as a waiting ticket does. Each exclusive ticket and `timed_run` lists the
  builds and CI jobs that ran beside it, with their times. `timed_place` takes `minutes` and refuses a leg over 30. The usage
  history says "not sampled" while a timed turn holds a computer, in place of a silent gap.
