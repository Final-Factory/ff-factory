- **Work that builds no FFU checkout no longer waits for 30 GB of free disk or an ffu build slot** (w10337, lothsahn). A small
  standalone repro program filed under Final-Factory/ffu (w10329) waited hours for room it did not need. `decide_work`
  takes `ffu_build` (false: builds no FFU checkout; true: it does, whatever its words say), and a title, brief or start prompt
  that says outright it needs no ffu slot, checkout or build reads the same. The refusal names the setting. FFU build work
  keeps the 30 GB floor. Docs: orchestrators.md.
