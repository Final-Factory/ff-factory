- **`ffu-slot --help` and unknown flags change nothing** (w6977, lothsahn and ben). On BEAST `ffu-slot release --help` was
  read as a plain `release` and gave back both of a worker's slots (w6868). Now `--help` or `-h` with any subcommand prints
  the usage on stderr and exits 0 before any state is read, and a flag a subcommand does not take (or a stray word, a value
  flag with no value, a flag given twice) exits 2 and changes nothing. A plain `release` still gives back every slot you
  hold, and now says so when that was more than one. Reaches machines with the next daemon update. Docs: ffu-sandboxes.md.
  Tests: `machine/ffuSlotArgs.test.ts` on Linux, Windows (sh and .cmd shims) and macOS.
