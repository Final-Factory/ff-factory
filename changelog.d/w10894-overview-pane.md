- **The overview shows each computer's agents used and available, and its FFU build slots** (w10894, lothsahn). Each computer
  has one line "Agents: 3 used, 2 available of 5", from the row placement itself decides on (`server/computerCapacity.ts`, sent
  with the machine's stats), so the page cannot show another count or limit; over a lowered limit it reads 0 available. A second
  line, "FFU build slots: 1 of 4 held, 3 free", counts by the computer's own slot report, names the holders on hover and says
  why free slots take no new worker (on hold, takes no build work, low disk, low memory). The light agent count is gone from the
  sidebar, the overview and the computer's page.
