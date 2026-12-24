- **Waiting on input cards' "What it is" line skips brief role/instruction preambles and describes follow-ups directly**
  (w10066; lothsahn: "What are all the opus verifier cards on Ben? Are these a mistake? ... a fix to make the cards display
  right"). `briefSentence` and `whatOf` (`shared/waitSummary.ts`) now skip role and setup preambles ("You are …", "Repo …",
  "Work on branch …", etc.) and fall back to the request's title or first plain summary sentence. Follow-up hand-up cards
  ("File this follow-up as a new request?") now show the follow-up's own title and why it matters instead of the parent
  brief's first line. Needs a portal deploy.
