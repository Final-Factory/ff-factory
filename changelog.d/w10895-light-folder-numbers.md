- Light agent folders end up numbered 1 to the limit (w10895): a waiting worker's folder numbered above its computer's
  limit is given back even when the count is within it, the highest number first, and `list_machines` and the journal say
  why a folder over the limit stays. An idle worker's stop no longer starts its 30 minutes again, so its folder goes about
  an hour after its last work instead of an hour and a half. Docs: machines.md.
