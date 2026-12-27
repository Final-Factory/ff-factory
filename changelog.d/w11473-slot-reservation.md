- `ffu-slot take` no longer gives a worker a build slot set aside for another, whatever its priority: it says whose the slot is and
  until when, and the worker waits in line. The computer hears of a reservation at once, a take already under way gives way to it,
  and it ends after 10 minutes by the computer's own clock. The slot list says "next in line" until a slot is really set aside, and a
  worker waiting under several requests counts once (w11473).
