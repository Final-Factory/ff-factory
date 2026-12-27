- **An account whose plan ended is marked refused, and nobody's work runs on it** (w11685). Claude's newer wording ("Claude Code
  can't use your Claude subscription, usually because your plan has ended or a payment is past due", `oauth_org_not_allowed`)
  was not recognised, so agents went on failing on such an account. They now move to an account their person may use, or wait,
  and the chat names the account, its owner and why. A message that waited runs by itself later. A refused account is asked again every 6 hours; **Refresh usage** or
  `clear_token_mark` clears it at once.
- **"Use my own accounts first" never reaches another person's own-work-only account** (w11685), Claude or Google, also in a
  project it is lent to. The dispatcher follows the setting of the
  person whose accounts pay for it. Agents that went to a shared account go back to their person's own at the next message once it has room.
- **An Account pool change on the main portal acts in every project at once** (w11685), as a change made in the project does,
  and the main portal's log names any project that keeps its own setting. Needs a portal deploy.
