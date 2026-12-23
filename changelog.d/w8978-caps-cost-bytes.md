- w8978: the prompt budgets (`server/promptBudget.test.ts`) and the coordinator caps (`server/coordinatorContext.test.ts`)
  now say Ben's rule (2026-12-17): "Added always-loaded text costs as many bytes cut, unless an owner raises the cap."
  A change that adds text to a capped brief, topic or tool set cuts as much from the same text; a cap moves up only with
  an owner's own words raising it, quoted in the comment and the pull request.
