- **Each machine's daemon keeps a du-style breakdown of its install folder, read with the new `disk_usage` tool** (w8091;
  lothsahn: "a per folder breakdown of folder size and file count similar to du or df ... to understand what's happening in
  low disk situations").
  - **What it shows**: df for each volume, then the largest folders three levels deep (`cache/slots/<name>`,
    `sandboxes/<id>/<part>`), each with its size in GB, files, folders and newest change. `focus` shows one subtree in full;
    `refresh` starts a new scan.
  - **When it runs**: daily, every 3 h while space is short, and on demand. Each scan lists the tree's shape, then walks
    the deepest folders whole, the stalest first; a folder not reached in a busy hour keeps its last counts with their age.
  - **How it stays light**: the lowest CPU and I/O priority with a time budget and a duty cycle. On Windows it uses a
    FindFirstFileEx helper in background mode; on Linux and macOS a node walker under ionice idle or taskpolicy -b. It never
    follows links or junctions, never walks C:, and leaves secret folders out.
  - **Where it is kept**: `<app>/disk-usage.json`, which workers on the machine may read.
  - **Rollout**: needs a portal deploy and each daemon's update (docs/disk-usage.md).
