- **CI's unit tests load faster** (w11543): each TypeScript file's types are stripped once per shard instead of once in each
  of about 1,190 test processes (`scripts/stripCache.ts`), with the same coverage. Two test files no longer sit out fixed
  30 s and 20 s waits.
