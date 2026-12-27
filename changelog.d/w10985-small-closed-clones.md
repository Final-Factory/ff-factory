- Clean-up (w10985): a closed worker's clone under 50 MB with unpushed work is rescued and removed like a bigger one. A clone that is a
  test's own (every remote is a path inside the same temp folder, every commit is by a test's identity) no longer counts as unpushed
  work, whatever its folder is called.
