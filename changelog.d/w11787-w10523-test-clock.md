- The test "a helper that dies under a running daemon" (w10523) no longer fails on a busy computer: it counted helpers against a 2.5 s wait on the real clock
  that a slow start of the second helper used up. It has its own clock now (w11787).
