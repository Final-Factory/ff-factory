- **A sandbox an unknown worker used is not free while its files are there (w11563).** Two portals can share a computer, each knowing
  only its own workers. Each sandbox now has a note beside it (`.ff-workers`) of the workers that ran there. While one of them is unknown
  to this portal, or nobody has a record of who was there, the sandbox is not given to a new worker, switched, saved, renamed or deleted
  as long as it holds an uncommitted, untracked or ignored file or a commit on no branch; the refusal names them. With nothing unsaved it
  is free as before. Files Unity makes again do not count.
  A program such a worker runs there also stops a delete. The bench turn, the search for stuck builds, the idle stop and a pause leave its
  builds, test runs, editors and players running. A worker that was removed, restored and then moved to another portal is not stopped.
  A worker another daemon on the computer runs is seen by its note, so nothing in its sandbox is stopped or deleted. The clean-up passes
  delete nothing in a kept sandbox, and where two portals share the worker root a closed request's number no longer marks folders as done.
  Nor does anything else end or take over its work: the stop of a build that fills the disk, taking back an idle worker's bench turn,
  stopping compile cache servers for a pause, or the slot line. A slot list that cannot be read no longer reads as "all slots free".
