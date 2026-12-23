- **A busy ffu build slot can give up the nested targets it no longer uses, and a take of another branch counts the 8 GB it adds** (w10356, lothsahn).
  On m5 the four slots were always busy, so low passes freed nothing while ffu's own check scripts had left about 7 GB of whole
  cargo targets in them (`compat-base`, `deploy-base`, `sim-switch-b`), idle for 2 to 4 hours. A low pass now lists each of those
  once no process uses it, none of the three scripts runs and nothing was written in it for an hour; the rest of a busy slot
  stays whole. daemon.json `ffuNestedTargetMode` (off, warn, on): `warn`, so listed
  only, until those lines are read; `on` removes them. The take admission counted
  a hand-over to another branch as what its target lacked of a cold build's 14 GB, so 2.8 to 4.4 GB for three slots on m5 that
  then grew 7.7 to 9.6 GB (measured), and nothing for a full one; it now needs at least 8 GB
  (`ffu_take_admission` stays `warn` by default). Docs: ffu-sandboxes.md.
