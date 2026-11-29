- **Each daemon now leaves other instances' CI runners alone** (w6861, w6853's stage 2): on a machine with several FF
  Factory instances (BEAST), a daemon no longer writes another instance's runners' `.env`, pauses their listeners for its
  bench turns or ends their CI leftovers; it says once `runner <folder> is not this instance's (...): left alone`. A
  folder named `ffu-runners` also counts as an instance's when its parent holds a `daemon` folder (a second instance
  mid-install keeps its own). daemon.json `runnerOwnership: "warn"` switches back to managing every runner and only
  saying which it would leave. Needs a daemon update.
