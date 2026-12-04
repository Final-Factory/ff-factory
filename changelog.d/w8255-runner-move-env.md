- **A runner move no longer reads or writes the runner's `.env` through a link** (w8255, lothsahn; follow-up of w8241).
  The move copies the runner's folder with links kept as links, then rewrote the copy's `.env` with `readFileSync` and
  `writeFileSync`, both of which follow a link a job could plant there (or wait on a FIFO behind one). It now reads `.env`
  through readRegularFile, so a link, a junction or a FIFO there refuses the move (the staged copy removed, the link's
  target untouched), and writes it with writeFresh, a new file never written through what is at the name.
