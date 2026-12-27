- **"Use my own accounts first" uses every account of yours before a shared one, whatever model it runs** (w11696). The
  model list was resolved over your own and the shared accounts together, so a shared account of one provider could be
  picked while your own account of another had room. The pool setting now comes first: the whole list is tried on your own
  accounts, then on the shared ones. Your own orchestrator follows your pool setting on Google accounts too (a pin or
  own-first was ignored there), and so does a running worker on a pinned account. Settings says the rule on the page.
