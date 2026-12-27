- **Clean-up checks: a folder with many commits is no longer checked from the start after each daemon restart** (w11250,
  lothsahn). A check asks GitHub about at most 20 commits, and what it proved was forgotten at a restart, so
  beast/agent17, with about 70, never got an answer. The daemon now keeps the proofs ("this commit is part of that
  one") in a file of its own folder. A proof still counts only while a remote lists that branch at the moment of the check.
