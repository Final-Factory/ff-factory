- **Clean-up checks: five gaps closed** (w11285, lothsahn; found by the w11250 safety review). The plain delete of a light folder
  now asks the remotes what they have at that moment, as the other deletes did: work on a branch that was deleted unmerged
  keeps the folder, though the clone still has its own copy of that branch. An annotated tag's text, and a file that only a ref holds, keep it
  too until a remote has them. The 6-hourly look for what cut-off fetches left reaches every clone the check fetches into, and
  none behind a link put above a clone meanwhile. A branch whose file a crash spoilt now keeps a finished worker's folder. A
  remote with an unusual name (`my+fork`) is looked at for a squash merge. A copy of loose files that is cut off removes
  its half-written file, so no `from-agentN` stays behind. The checks' GitHub calls keep their own cap rather than a throttle
  lease; docs/github-throttle.md says why.
