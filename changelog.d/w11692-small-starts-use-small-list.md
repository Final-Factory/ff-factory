- **Small work starts on the Small tasks list without naming a model** (w11692, lothsahn). The dispatcher labelled some small
  tasks "small:" and started similar ones on Opus: its rule and `start_agent` described small as an optional model pick, and
  a "small:" start that named no model fell to Opus on Auto. Now it decides small first at every start, gives only
  `model_reason "small: <why>"`, and the person's Small tasks list picks (Sonnet on Auto). The log line keeps the reason. A
  list whose Gemini entry has no sign-in in the person's pool waits for its Claude entry, not for Gemini.
