- **The daemon's state and pin writers no longer make a file through a link a worker planted** (w8340, lothsahn; a
  follow-up of w8312). `<worker root>/tmp` and a sandbox's git folder can be written by a worker or a CI job.
  - runnerEnv's state file and kept originals move from `<root>/tmp` to `<root>/tmp-daemon` (`runner-env.json`,
    `runner-env/`), which no worker writes. Before, a worker could add a restart entry to the state file and recovery
    would start the runner it named (on macOS a `launchctl bootstrap` of its plist). The old file is looked at once per
    machine (a marker closes it, the clean-up keeps the new files), read as a regular file only, its times clamped, and
    moved; restart entries from it are started only for a runner the daemon finds itself, with the same name, folder and
    plist, and dropped at once otherwise.
  - The state file was written with a plain `w` to a fixed `.tmp` name, which follows a link on every OS. It, and the
    state files that stay in `<root>/tmp` (`runner-units.json` on Linux, `ci-load-gate.json`, `ci-first-lowered.json`),
    are now made under a random name (`wx`) and renamed in, after a check that their folder is a real folder of the root.
  - A kept plist is read through one handle (no link, no FIFO wait, at most 1 MB) and kept like a `.env`'s text,
    by a hard link from a random temp, no longer copied by path to a name where a dangling link would be followed.
  - checkoutPin's `writeBeside` and the checkout-pin file used the pid and the time as the temp name; they now use
    `writeFresh` (24 random hex characters, only a temp it made is removed).
  - Left open (named in docs/self-recovery.md): a swap of `tmp` for a link between the folder check and the write, and a
    worker editing the three state files still in `tmp`, among them `ci-load-gate.json`, whose `startOnLift` roots are
    started when a hold lifts (a worker could name a folder of its own); moving them to `tmp-daemon` is w8348.
