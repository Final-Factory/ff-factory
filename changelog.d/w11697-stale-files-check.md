- **An ffu pull request is tested once more when main changed the same source files since its green gate** (w11697, lothsahn).
  Three pull requests, each green alone, broke ffu's main on 2026-12-26 and 27 (#3673, #3644, #3748). `ff-pr merge` and merge
  on green now ask for one more gate run, once per pull request, when main took 3 or more merges since the green gate and both
  sides changed 2 or more of the same `crates/*/src` files by 75 or more lines (`locale` paths, `main.rs`, `lib.rs` and `mod.rs` not counted).
  Reverts, red-main fixes and any error merge as before. Config `ciStaleFilesCheck` "off" turns it off. Docs: orchestrators.md.
