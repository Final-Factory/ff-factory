- **All projects no longer polls a project that is not running** (w8987): the hub marks a tab whose project it has no
  route to as down, and the view shows "not running" for it without asking, so the browser no longer logs a failed
  request every 4 s.
- **`npm run perf` measures All projects** (w8987): 300 lines over two projects, polls that bring nothing, a line
  arriving, a notice opening and typing, with budgets set from runs on a quiet machine.
- The All projects e2e specs pass twice in a row against one server: tests no longer depend on the server's state left
  by an earlier run or a parallel spec, typed words no longer collide, and a review path matches on Windows.
