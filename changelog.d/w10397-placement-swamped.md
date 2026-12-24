- **New work no longer piles onto a swamped computer** (w10397): a computer at 95% CPU or more with half its agents mid-turn
  takes no new work until it eases, and a new FFU worker counts against its computer's build slots until it holds one
  (it was forgotten at the next 2-minute report, so 17 workers went to LothDesktop's 4 slots in 20 minutes). A slot listing
  that fails keeps the last one instead of reading as "slots free".
