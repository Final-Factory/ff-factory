- **`noNewHeavyWork` with an end keeps the FFU build slot line** (w11596): workers waiting asleep for a build slot on that
  computer were woken and told no slot was coming, even when the setting ended an hour later. Now, when it ends at a time or with
  a request, they stay asleep in their places, each request says until when it is paused, and slots go out in the same order
  afterwards. The line is kept for a day at most; a setting with no end, or one that ends later than that, still releases
  them. A waiter another computer has a free slot for is offered there at once.
