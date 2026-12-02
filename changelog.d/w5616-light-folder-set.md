- **The per-slot write set names a light agent folder by its real path** (w5616). `slotWriteSet` (machine/slotFence.ts)
  gave every slot `<sandboxes>/<id>`, but a light agent folder's worker (`agentN`, w5924) works in
  `<sandboxes>/agent-work/agentN`: the enforcing fence would have refused it its own folder. It now gives that path, and
  never the `agent-work` folder that holds them all. Nothing enforces the set yet (the fence runs warn only), so no
  machine changes behaviour; needs no update.
