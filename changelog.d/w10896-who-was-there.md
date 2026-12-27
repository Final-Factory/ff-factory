- Unsaved commits left in a finished worker's agent folder now count only for the workers that could have been there when they
  were made (w10896). Before, one folder used by 26 workers over its life stopped at "several people", though most had left long
  before. Where a person still has to decide, the message now names the first unsaved files or commits.
