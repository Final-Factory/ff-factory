- Windows workers: the junction rm guard (w8067) now reads an `rm -r` command two ways and walks every folder either
  names, the old reading's first (the walk budget is shared), both read before the walk's clock starts and in time
  linear in the line, so it never checks fewer folders than before. The old flat reading is kept as it was; a new structured
  reading follows the shell: a `cd` made inside `( … )` ends at its `)`; a `cd` in a pipeline stage reaches neither
  the next stage nor the next command, at each subshell level (`ls | (cd a; rm -rf b)` is `a/b`); `$( … )`, `$(( …
  ))`, backquotes, `<( … )`, `>( … )` and `name=( … )` outside double quotes are one word whose `;` and brackets are
  not this shell's, and so is a `(` inside a word (an extglob `@(a|b)`); a function's body runs no `cd` where it is
  defined; a redirection is no path to rm; an `eval` that runs `cd` forgets the folder. Where the structure cannot be
  read (a `case`, a bracket, quote or substitution never closed, a bracket that closes nothing), only the old reading
  is used. The `rd` advice drops a trailing separator (`rm -rf a/`). A drive's root as the target gets no `rd` command (its quoted `"V:\"` would read as an escaped quote). The
  worker prompt's and the temp-size note's delete advice is now `` cmd //c rd //s //q "$(cygpath -w "$TMPDIR/<name>")" ``:
  the old `cmd //c "rd /s /q …"` read a path with a space as two folders and deleted a sibling (w8074, w8080). The forms
  the guard still does not read are listed in docs/worker-fence.md (w8083).
