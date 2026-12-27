- **A worker writes temp files in its own temp folder only** (w11505, lothsahn). daemon.json `ownTemp` (off, warn, on; every OS;
  `ops_worker machine_update own_temp`) refuses a worker's temp write anywhere but `<root>/tmp/ffa-<id>`, with the right folder
  named. On Windows claude starts under a write-restricted token (`machine/winOwnTemp.cs`; no admin right, nothing changed on the
  system), so what it starts cannot write another worker's folder either; on macOS the per-user `/var/folders` temp folder closes.
  macOS's `mktemp`, which ignores `TMPDIR`, is shimmed into the own folder. An hourly read-only audit logs new temp items found
  elsewhere. Standards: `ownTemp` warn, and `slotFence` and `editorTmpdir` on for macOS and Linux. Docs: worker-fence.md "Own temp folder only".
