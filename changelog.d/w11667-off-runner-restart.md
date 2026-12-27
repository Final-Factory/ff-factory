- **A CI runner scaled down with `ci_runners` stays off while its computer's daemon restarts or updates** (w11667, lothsahn).
  A new daemon resumed every suspended runner 5 seconds after its start, before it had matched the kept plan to the runner
  folders, so an off runner could take a job. It now resumes none until it knows which are off. A runner also stays off when
  a timed run that paused it ends, when the kept plan is lost, and when a new plan leaves it out. `ci_runners` shows how old
  GitHub's reading is beside each runner and marks it where the computer disagrees.
