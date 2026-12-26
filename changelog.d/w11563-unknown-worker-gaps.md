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
  The pool's own work on a sandbox (repair, reset, trimming its caches) waits until no unknown worker is there. `ff-leftovers` keeps an
  unknown worker's slot output and what lies in a kept sandbox. A reinstall or uninstall refuses while another portal's workers run
  on the install, or while a sandbox, light folder or ffu slot still holds something of a worker this portal does not know, and names them
  (`--force` uninstalls anyway).
  On such a computer, scratch that names no request stays too, also after the other project is taken off it. A sandbox only the other
  daemon lists is cleaned only when every worker noted there is known, and a daemon names only its own portal's workers to the other one.
