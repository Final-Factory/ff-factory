- Windows workers: the junction rm guard (w8067) now follows the shell's structure to know the folder an `rm -r` runs
  in. A `cd` made inside `( … )` ends at its `)`; a `cd` in a pipeline stage reaches neither the next stage nor the next
  command, at each subshell level (`(cd x && git log | head); rm -rf y` is `./y`, `ls | (cd a; rm -rf b)` is `a/b`);
  `$( … )`, `$(( … ))`, backquotes, `<( … )`, `>( … )` and `name=( … )` are one word whose `;` and brackets are not
  this shell's, and so is a `(` inside a word (an extglob `@(a|b)`); a function's body runs no `cd` where it is
  defined; a redirection is no path to rm; an `eval` that runs `cd` forgets the folder. Where the brackets cannot be
  classified (a `case` command, a bracket that closes nothing or is left open), the command is read flat, as before. A drive's root as the
  target gets no `rd` command (its quoted `"V:\"` would read as an escaped quote). The worker prompt's and the
  temp-size note's delete advice is now `` cmd //c rd //s //q "$(cygpath -w "$TMPDIR/<name>")" ``: the old
  `cmd //c "rd /s /q …"` read a path with a space as two folders and deleted a sibling (w8074, w8080). The forms the
  guard still does not read are listed in docs/worker-fence.md (w8083).
