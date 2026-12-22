- The ops worker's `DONE` for a sub-job no longer closes a request while another worker of it still has work on it (a
  check-in, a wait, a gate, or a last report that says it is still open), and the "its PRs have merged or closed since"
  recheck no longer closes it on that DONE either (w8991; w8913 closed twice that way).
