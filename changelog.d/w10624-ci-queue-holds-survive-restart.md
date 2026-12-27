- **A pull request held in the CI queue keeps its place across a portal restart** (w10624): the queue saved its holds only at
  the end of a look, so a deploy seconds after it cancelled a run lost the hold, and the worker's CI wait was cleared as
  "cancelled, not failed", its merge on green dropped, each time it was set again. Holds and admissions are now saved before
  GitHub is asked (`server/ciQueueWatch.ts`), and the runs the queue cancelled are remembered until they run again, so a wait
  set again on the same commit goes back to its place. A held-back run that finished meanwhile is no longer re-run.
