- **A busy ffu build slot gives up the nested targets it no longer uses, and a take of another branch counts the 8 GB it adds** (w10356, lothsahn).
  On m5 the four slots were always busy, so low passes freed nothing while ffu's own check scripts had left about 7 GB of whole
  cargo targets in them (`compat-base`, `deploy-base`, `sim-switch-b`), idle for 2 to 4 hours. A low pass now takes each of those
  once no process uses it, none of the three scripts runs and nothing was written in it for an hour; the rest of a busy slot
  stays whole. daemon.json `ffuNestedTargetMode` (off, warn, on): on for macOS, warn elsewhere. A take admission used to call any
  full target "warm"; three on m5 grew 7.7 to 9.6 GB (measured) after a hand-over to another branch, so that now needs 8 GB
  (`ffu_take_admission` stays `warn` by default). Docs: ffu-sandboxes.md.
