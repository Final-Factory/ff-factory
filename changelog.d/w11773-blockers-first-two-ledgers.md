- **Blockers first reaches across the two portals' ledgers** (w11773, lothsahn): a request goes at the highest priority of the
  requests waiting on it in the other portal's ledger too, and the dashboard and `list_work` name the request and its ledger.
  It drops back when that wait ends, or when the other portal has said nothing for 2 minutes.
