- **A computer never runs more agents than its limit** (w10894). An agent waiting in line for an FFU build slot, a bench ticket
  or a Unity slot now keeps its agent slot. Before, the slot was lent out during the wait, so LothLaptop ran 3 agents with a
  limit of 2. A worker holding a bench ticket now waits for a free slot too, first in line. The computer checks a message
  that wakes an idle agent against its limit too, not only a stopped agent's start.
