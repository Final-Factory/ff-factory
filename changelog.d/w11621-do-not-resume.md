- **A stopped worker can be marked "do not resume", and a hold can be lifted for named workers only** (w11621, lothsahn). A
  message waiting for a stopped worker started it the moment its computer's hold lifted, even when a newer worker had its work.
  The new `do_not_resume` tool (the dispatcher and an owner's orchestrator) marks a worker with a reason and who took over:
  nothing starts it until the mark is cleared, its waiting messages are kept and listed, and a new message is refused with the
  reason. A hold's `except` now takes worker ids beside request ids (up to 60), and its read-back says who may start, who is held
  and who is marked. With no mark set nothing changes. Docs: machines.md.
- **A line the disk refuses while its file is being removed no longer counts as a failed write** (w11621). It was reported as an
  error only when the write thread had it at that moment, which failed a w11167 test now and then.
