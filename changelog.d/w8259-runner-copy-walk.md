- **A runner move copies the runner's folder with its own walk** (w8259, lothsahn; follow-up of w8255). `fs.promises.cp`
  lstat-ed each entry and then copied it with `copyFile`, which follows a link and waits on a FIFO: a job swapping a file for
  a link mid-copy got the link's target copied in, a FIFO swapped in held the copy, and on ReFS a junction anywhere in the
  folder was followed. The copy now runs in a short-lived child (`machine/runnerCopy.ts`) that walks the folder as its working
  folder, opens each file with O_NOFOLLOW | O_NONBLOCK and checks it is the file it looked at, keeps links as links, and
  refuses a FIFO, a socket, a device, a junction or an entry swapped or gone while it is copied. The cross-drive fallback
  copies the staged copy the same way. The old move-state file in
  `<root>/tmp` is read as a regular file only.
