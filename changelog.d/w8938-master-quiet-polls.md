- The All projects chat no longer draws itself again every time it checks the projects for news (w8938). It asks each
  project every 4 seconds, and until now every answer redrew the whole chat, even when nothing was new. Measured on a chat
  of 300 lines: 32 ms of work per check before, 6 ms after (71 ms and 11 ms on a phone-speed processor).
