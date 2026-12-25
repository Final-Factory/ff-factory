- **An owner's click on another owner's question counts, also when it arrives just as another turn ends** (w11193, lothsahn).
  Lothsahn's answer to Ben's question on w11104 reached their orchestrator 157 ms before the turn before it finished. Claude
  Code's "idle" for that turn made FF Factory forget the click, waiting harness messages were counted as the next turn's
  start, and the answer was filed as a note that answers nothing. An orchestrator's message that no result has answered now
  keeps its own turn, on Claude and on Gemini (agy, which says idle after every message). What the harness sends (worker
  updates, dispatches, reports, relayed text, timers) still never answers. A note that leaves a question open now says so to
  the orchestrator and in the request's log. Docs: orchestrators.md.
