- **The agents' python, retire-mark edge cases** (w7004 step 6c, w7119 review): a grace setting that is not a number
  no longer removes the older python at once, a pin rolled back and forward again waits the full 7 days, and a clock
  ahead of time no longer holds an old copy for ever.
