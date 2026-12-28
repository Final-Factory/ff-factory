- **An unreadable folder a CI test left behind no longer holds back every closed worker's clone** (w11194): while a folder cannot be listed, no clone is
  removed, since one in it might borrow from it. On LothLaptop eight empty locked folders of an FFU save test in the CI runners' `_work/_temp` kept it so for good:
  only the workers' temp folders were asked whether they are empty. Now a CI runner's are too, on every OS, unless its job may use them, or `runnerTempMode` or
  `staleOutput` is not on; only the daemon that cleans the install does it. One that holds something, or that nobody can say is empty, still holds the clones back, and the log names it.
