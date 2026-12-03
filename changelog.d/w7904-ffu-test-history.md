- The per-test history (`test_history`) now records the Rust tests of FFU (Final-Factory/ffu), each with its time:
  - the PR gate's and main's CI runs, read from their `ffu-test-results-*` artifacts (written once ffu PR #1587 merges);
  - workers' runs in an ffu slot: `cargo test` goes through the slot's cargo runner, one record per cargo run, and
    `tools/run_tests_parallel.py` writes its own record (with ffu PR #1587).

  Main's failures are labelled by the culprit job's verdict. Every test carries its repository, and `repo: "ffu"` narrows
  any query to FFU's tests (w7904).
