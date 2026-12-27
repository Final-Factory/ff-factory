- **The daily run of every test on Windows runs the tests again** (w11713, lothsahn): since 2026-12-25 no part of it had
  started one, because the test files' names had outgrown Windows' limit for one command line. It runs in ten parts now,
  and `windows.yml` takes a `files` input to run chosen test files on Windows in a few minutes.
