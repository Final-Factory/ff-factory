- **A wait with several questions is a card per question** (w6925; lothsahn: "Those don't appear easily as options. Do one
  option per card, for all my cards please"). A worker's `waiting_on_person` or the dispatcher's `decide_work ask` with two
  or more questions shows on the Waiting tab, the Waiting on you panel, the sidebar and the bell as one card per open
  question, each with its own buttons and a "Question n of m on this request" line; the card that stepped through them is
  gone. An answer from one card names its question, and the orchestrator records it with the new `update_work`
  `answers_question` number, so a short "Yes" answers that question alone (before, a note that quoted no answer of 8 or
  more characters was read as answering them all). Each answer is recorded as it comes; the request stays Waiting on input,
  and a dispatcher's question stays a question, until the last card is answered; then the worker resumes with every
  answer. The `[needs you]` relay lists them `Card n of m`. The w6813 copy guard still refuses an `ask_person` copy of any of them.
