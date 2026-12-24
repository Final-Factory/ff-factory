- **A test that each failing pull request broke itself is no longer filed as "fails now and then"** (w11144, lothsahn). FF
  Factory filed w11137 for ffu's golden-trace crosscheck although CI had rerun it alone in each of the three runs and it
  failed again each time. The trunk watch now reads those verdicts from the gate logs first: a failure that repeats alone
  and passes at the pull request's base, or that comes from a stacked base branch, does not count. Reruns that passed
  alone, and failures with no verdict, still file one request. Holds are unchanged.
