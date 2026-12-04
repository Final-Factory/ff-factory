- Windows workers: the junction rm guard (w8067) now ends a `cd` made inside `( … )` at its `)` and keeps no `cd` from a
  pipeline stage (to the next stage or command) or past an `eval` that runs `cd`, skips `$(( … ))`, `$( … )` and `f()`, counts a `)` after a quoted word, so `( cd X ); rm -rf j` is judged as `./j`, not `X/j`. A drive's
  root as the target gets no `rd` command (its quoted `"V:\"` would read as an escaped quote). The worker prompt's and
  the temp-size note's delete advice is now `` cmd //c rd //s //q "$(cygpath -w "$TMPDIR/<name>")" ``: the old
  `cmd //c "rd /s /q …"` read a path with a space as two folders and deleted a sibling (w8074, w8080). The forms the
  guard still does not read are listed in docs/worker-fence.md (w8083).
