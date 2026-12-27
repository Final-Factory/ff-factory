- **The worker with a small computer's build slot is not shut out between its turns** (w11648): on a computer with `steady_ffu`, the
  main daemon keeps one agent place for the holder of an FFU build slot for 10 minutes after its last turn. The agent limit does not
  change. The daemon's log now also names the worker that lost a slot to another one's take, and why.
