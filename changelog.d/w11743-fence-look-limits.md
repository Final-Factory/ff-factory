- **The project fence's remembered folders hold through a disk error or a disk that stops answering** (w11743, lothsahn; from
  the review of #3045). Only "not there" changes what the daemon remembers of where a project's runs write; any other error
  keeps the answer before it and is asked again after a second. Each question has a minute: one with no answer no longer stops
  every later look, it holds at most two of the pool's four threads, and after five looks with none nothing more is started in
  the fence until the disk answers (log: `disk look:`). A rename, link or copy is judged whole by the folders as they were
  when it was made. The test that counts looks on the main thread now sees the fence's own, and the test of two projects' file
  calls side by side runs live on Windows.
