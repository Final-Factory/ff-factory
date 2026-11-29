- **Two more tests hold up on loaded Windows machines** (w6869, after w6852). w5987's blocking-loop test (server/machineLink.test.ts)
  queued its next 300 ms block on a 5 ms timer, so a thread the machine left unscheduled in that idle wait could run a stall check on
  time. Each block now queues the next as an immediate, so every check comes after a block, at least 200 ms late, whatever the machine
  does. driveRoot's reinstall check met git for Windows renaming a new object once, with no retry ("unable to write file
  .git/objects/...: Permission denied" when another process had the new file open), and now tries that one refusal again, as git tries
  its other refused renames.
