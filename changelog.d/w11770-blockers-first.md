- **A request others wait on goes at the highest priority waiting on it** (w11770, lothsahn), through chains of any length,
  in placement and every queue, and drops back by itself. Its own priority is not changed; the dashboard and `list_work`
  show both and name the request that waits. No hold, date or approval is lifted. Off:
  `set_app_config placement.raiseBlockers "off"`.
