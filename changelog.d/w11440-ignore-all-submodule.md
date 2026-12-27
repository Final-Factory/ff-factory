- **Light-folder clean-up keeps branches that move and revert an `ignore = all` submodule** (w11440): `keptAllItChanged`
  in `machine/lightFolders.ts` now passes `--ignore-submodules=dirty` to `git log` and `git diff`, overriding `.gitmodules`
  and repo config `ignore = all` so moved-and-reverted submodules are still detected without recursing into submodule
  working trees or tripping the `w6630` git fence.
