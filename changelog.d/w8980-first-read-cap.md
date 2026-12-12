- **All projects no longer waits for its slowest project** (w8980): after 2 s it shows the projects that answered (their
  chat, and "Nothing waits on you in <them>"), with a quiet "Still reading <name>…" row for the rest. A project read late
  lands after what is shown and the chat keeps its place, so nothing on screen moves; the empty first screen is never
  shown and then replaced by a chat. A reload of All projects keeps the project bar's place, which removes its layout
  shift (0.026 measured locally). Nothing of the chat is stored on the device.
