- Clean-up (w10337): the two clone rules now act by default. A stopped worker's clone gives up its unchanged checked-out files until
  the worker's next start, and a closed worker's clone goes once its unpushed work is on rescue branches of its private GitHub
  repository. The way back is daemon.json `pausedClonesMode` or `closedCloneRescueMode` set to `warn` or `off`.
