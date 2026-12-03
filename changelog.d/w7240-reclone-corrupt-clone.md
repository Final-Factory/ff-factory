- **The portal's updater heals a corrupt clone** (w7240). On 2026-11-30 the 11:16Z auto-deploy of `68eebbbded0c` failed
  before it built: root's bare clone `/srv/fff/app/repo.git` held empty loose objects (most likely left by the morning's
  unclean SIGTERM restarts), and `git fetch` died with `object file ... is empty` and `unpack-objects failed`, so no
  update could land, the one that would fix it included. `fff-update prepare` now fetches through `fetch_repo`
  (`deploy/vm/guest/lib.sh`): when the fetch fails and `repo_corrupt` finds an empty object or pack file or a broken
  store (`git fsck --connectivity-only`), `reclone_repo` clones `FFF_REPO_URL` again beside it, carries every release's
  worktree record over (so the running release stays a clean worktree for `release_problem`), swaps it in and tells
  the dispatcher; a failed re-clone leaves the old clone as it was, and a fetch that fails for any other reason dies as
  before. It reaches the VM with the next update that lands, so the clone broken on 2026-11-30 needed one repair by
  hand. Test: `server/fffUpdateRepoHeal.test.ts`.
