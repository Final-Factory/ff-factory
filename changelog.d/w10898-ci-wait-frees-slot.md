- **An ffu build slot frees itself when its worker waits on CI** (w10898, lothsahn). Once the worker's turn is over, everything
  in the slot is pushed and no build runs or stands paused there, the daemon frees it within minutes, whether or not another
  worker asks. Workers are told to run `ffu-slot release` as a command of its own, and a refused command that held one says the
  slot is still held. Docs: ffu-sandboxes.md.
