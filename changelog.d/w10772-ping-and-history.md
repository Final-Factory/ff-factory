- **A frozen portal no longer drops the pages that answered it** (w10772): the pages' ping round drops nobody when the event loop
  held it up, since their answers are still unread; the next round judges them. On 2026-12-23 twelve pages were dropped within
  seconds of a freeze.
- **Labelling test failures no longer reads the test history on the portal's main thread** (w10772): what ran next on a failure's
  line is read in one reader thread per pass. That read held the portal 6.5 s of a 7.2 s freeze on 2026-12-23.
