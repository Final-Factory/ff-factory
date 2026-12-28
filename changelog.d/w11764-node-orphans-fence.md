- **Two more tests that failed only in a Mac worker's shell pass there** (w11764, lothsahn). `nodeOrphans` plants processes of
  another session, or ones that name only their test run, and reads them with `ps`, which the worker fence refuses on a Mac.
  The daemon rightly answers a worker about its own session only, so there those tests now run the product's own readers on
  a stand-in `ps` (`server/fencedPs.py`) that reads the same kernel data and shows only the test's own children. Everywhere
  else they use the real `ps`. No assertion changed, no test is skipped, and nothing the daemon runs changed.
