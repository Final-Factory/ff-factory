- **The clean-up now sees an FFU build slot's target that cargo never tagged** (w10337, lothsahn). ffu's snapshot check builds into
  `target/compat-base` first; in a slot whose target had just been removed, `target/` then never gets cargo's CACHEDIR.TAG, and
  every pass skipped it without a word: m3's slot1 kept 18 GB while builds were refused for disk. It is now judged like any
  slot target. daemon.json `ffuUntaggedTargetMode`: `warn` (the default for now: listed only), `on`, or `off` (the way back).
