- **Every ffu build writes the machine's Rust compile cache** (w8290, lothsahn: "Accept the risk, let every build write to
  it."). A slot's sccache server (`ffu-slot take`) is READ_WRITE on `<root>/cache/sccache`, capped at daemon.json
  `compileCache.gb` (default 10 GB), where its holder's fence lets it write the folder (`take` makes and removes an empty
  folder there to find out); under `sharedLock` on the folder stays locked, as before, and the slot reads it only
  (READ_ONLY, "is locked (shared_lock on)"), since an unfenced runner's sccache follows a link a worker plants there, even
  READ_ONLY (review w8290, measured). ci-actions' `rust-cache` makes every CI job, not only a push to main, write the
  machine folder (ffu's pins move with it); the LAN cache server is still written only by main. A runner's server, unfenced,
  never evicts there (cap 1000000G: sccache deletes by the path it indexed, through a link swapped in later); the job's
  stop trims the folder to `gb` from inside it, listing only sccache's entry layout and refusing links (checks, not locks:
  a worker that can write the folder and races a link swap can still redirect one, part of the follow-up). Which builds use
  the cache does not change (release, player and determinism builds as before). Several servers on one folder: entries are
  written by rename, read errors count as misses, the folder may pass the cap until the next trim (sccache upstream #407
  calls this unsupported; accepted). Under `sharedLock` off and warn a worker can still write the folder, so the link route
  stays open there, as before w8290 (a follow-up). Docs: ffu-sandboxes.md "The compile cache", worker-root.md,
  worker-install.md, worker-fence.md. Tests: w7864CompileCache.
