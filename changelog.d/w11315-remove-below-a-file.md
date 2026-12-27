- **Removing a file whose folder is a file by now counts as already gone on Linux and macOS too** (w11315, lothsahn). The
  write lane's `remove` passed over ENOENT only, and POSIX answers ENOTDIR there, so the removal was refused and the files
  listed after it stayed. It also failed the unit test "files that stay refused, each try slow" now and then on Linux CI:
  the test asked for a removal below a folder that a retried image could replace first, and no longer does.
