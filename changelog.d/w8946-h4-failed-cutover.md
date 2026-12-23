- A failed Final Factory cell cut-over no longer leaves the portal down (w8946). On 2026-12-19 `fffctl migrate-h4 apply`
  stopped the portal, backed up for 18 minutes, failed because port 7411 was cell legal's, and left the portal stopped with
  its watchdog paused. The port is now checked by the dry run, when the cut-over is asked for, and before the portal stops.
  A failure, timeout or kill signal before any data changes starts the portal and the watchdog again; a failure during the
  split holds the portal until a rollback, so it never starts on half-split data.
