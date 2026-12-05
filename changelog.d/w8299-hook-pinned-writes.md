- **The CI hook refresh and install write through a pinned folder** (w8299, lothsahn; follow-up of w8254). Each hook file,
  `worker-root` and the runner's `.env` is written from a short-lived child that walks from the worker root to the folder one
  real folder at a time and writes by name there (`pinnedHookWrite` / `pinnedHookDir` in `machine/hookRefresh.ts`, on
  `pinnedOps` in `server/fsLink.ts`). A CI job that swaps a runner's `bench-hook` folder, or the runner's own folder, for a link
  or a junction after the daemon's look no longer gets the daemon's writes wherever the link leads. Either the write is
  refused and logged ("could not be refreshed" or "the install failed"), or, on macOS and Linux, it lands in the folder that
  was checked, which the swap moved aside. `pinnedOps` writes take a mode now, so the hooks keep their mode and exec bit as
  before.
- **On Windows `pinnedOps`, `writeFresh` and `writeTextAtomic` no longer create a file at a name a job can know in advance.** CI measured that an exclusive create
  (`O_CREAT|O_EXCL`, `wx`) on Windows follows a junction or a dangling file link at the name and makes its missing target.
  These three now make each file at a temp name with 24 random hex characters, then rename
  it in, and on Windows they do this even for writes that were made in place before. A link planted at the old pid-named temp
  name is left where it is and is never written through. `pinnedOps` now takes its ops on
  stdin, not as a command-line argument, so a whole hook file fits.
