- **A read-only diagnosis by the ops worker can no longer delete or change files on a computer** (w11622): a `diagnose: true`
  job was read-only by its instructions alone, and a PowerShell helper named `rd` (an alias of `Remove-Item`) deleted 32 log
  files on 2026-12-26. Every ssh, scp and sftp of such a job is now checked before the machine is asked (PowerShell, cmd, sh,
  Python and Node; stdin, `-File`, `-EncodedCommand` and inline), a refusal names the line and the read-only way, and what
  passes runs where the machine's own system refuses writes: a low-integrity token on Windows, `sandbox-exec` on macOS,
  bubblewrap on Linux. Switch: `opsReadOnlyGuard` in config.json (`on` by default). [docs/ops-worker.md](docs/ops-worker.md#read-only-diagnosis-jobs).
  Needs a portal deploy.
