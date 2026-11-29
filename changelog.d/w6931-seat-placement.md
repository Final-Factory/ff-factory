- start_agent now places a worker where it names, or refuses and says why (w6931). Agent-only work named to a FREE game
  sandbox is refused, with the two ways forward. Game work named to a light agent folder is refused by start_agent and by
  message_agent. decide_work gains a `seat` flag ("game" or "agent", no action needed) that changes what a request needs of a
  computer after filing, and `needs: ["game"]` without queue does the same. A requester's note saying it "needs game" now
  marks it too. w5403 (LothLaptop's fence checks 4 and 5) was guessed agent at filing and went to a light folder three times.
