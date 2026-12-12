- **The terse-prose pilot ends** (w8978, lothsahn 2026-12-12: "For w8978 Q6, end the terse-prose pilot and delete the rule"). Half
  of worker sessions had a rule asking for no text between tool calls (w1480); split by its arm, two weeks of spend showed no
  saving ($1.60 a turn in the pilot against $1.49 without, ranges overlapping). The rule, `server/terseProse.ts` and the
  `worker.terseProsePilotPercent` setting are removed; a stored value of it is ignored. docs/spend.md records the result.
