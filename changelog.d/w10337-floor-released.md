- **A build slot its worker gave back no longer waits for that worker's request to close** (w10337). When a computer is under the
  30 GB an FFU worker needs, clean-up's last step now also takes the build output of slots given back with `ffu-slot release`
  whose worker is still at work or waiting on CI: on m3 two such slots kept 21 GB at 13 GB free. A slot in use, written in the
  last 15 min, or freed by a sweep from a worker that can resume is kept, as is one taken again before the delete. Way back:
  daemon.json `ffuFloorMode` `warn` or `off`. Docs: ffu-sandboxes.md.
