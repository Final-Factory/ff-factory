- **The dispatcher uses your own accounts first too** (w11823): when the system payer's Account pool is "Use my own accounts first", the
  dispatcher's whole model list is tried on their own accounts of every provider before a shared or lent one, and it goes back between turns
  once one of their own has room. An account named in `claudeAccounts.dispatcher` still wins. `system_status` says which Claude and Google
  accounts it may use, where it claimed one pool only.
