- **Windows CI runners fill the compile cache again on Low-fenced machines (w8219).** Since w8066 a Windows machine with
  `workerIntegrity: "low"` gave its runners no cache file, so nothing filled `cache/sccache` and Low slot builds got no
  hits. lothsahn accepted the risk that a Low worker can reach a runner's sccache server on loopback ("Do neither. Close
  this as an accepted risk and enable the cache on windows"), so `runnerCacheSafe` now keeps the file on Windows.
