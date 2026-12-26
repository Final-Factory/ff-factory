- **The clean-up listing starts no further folder once its time limit ran out** (w11565). A timer can fire a moment before the
  clock reaches the limit; the listing then began one more folder and gave it up at once, which also failed a test now and then.
