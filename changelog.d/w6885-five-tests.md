- **Five more tests hold up on loaded Windows machines** (w6885, after w6869). w6581's file_follow_ups drop and w2495's two
  Lothsahn turns waited on a wall clock for a turn the status ask could race or a frozen test process could outlast; they now wait
  for the turn they mean (w6581 as w5577 does since #1601, w2495 counting loop turns, not seconds). w422's switch_branch made sb1
  copy a Library it never reads and hid an error behind the wait; it now skips the copy and fails at once on an error.
  withFileLock (the vault's and the machine credentials' lock) tries a Windows refusal of its create again within its 50 tries, as
  it tries a held lock. The test machine's git fetches again when the fresh origin's files are held unshared for a moment, which
  is what made w6235 read "does not appear to be a git repository".
