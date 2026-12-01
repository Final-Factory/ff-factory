- **A held runner.log no longer stops the baseline runner** (w7374). Any account may read `runner.log`, so a worker could
  hold it open with no sharing, and the SYSTEM runner's first log line then threw: no status and no enforce while it was
  held. The runner now writes its log best-effort (three tries, then the line is dropped) and trims it the same way, so it
  still writes its status and enforces. A Windows test holds the log open and checks the runner's status.
