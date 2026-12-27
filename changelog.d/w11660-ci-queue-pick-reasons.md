- **The CI queue's log says why each pull request was picked** (w11660): every `admit` line ends with the one it was picked
  over and the rule that decided (main fix, recheck, priority, green before, longest waiting, fairness place, overlap
  pass-over). A pull request that passed its gate before no longer loses its place to a failure main's own break caused.
