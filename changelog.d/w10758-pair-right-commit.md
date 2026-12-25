- **A pair check runs on both pull requests** (w10758): GitHub can start the run on the pair branch as it was before the
  second merge. FF Factory did not recognise that run, gave the pair up after 10 minutes and left the run in the queue to
  use a runner for nothing (ffu#3267 with #3503 on 2026-12-24). It now cancels such a run and asks for it once more.
