- **An `ffu-lint` failure is no longer called false when only test files changed** (w11789): the lint reads test files too, so
  that edit may be the fix. It is now `unknown`, and `relabel` corrects the local rows already stored.
