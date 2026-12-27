- **The dispatcher goes on to its Gemini fallback when no Claude account it may use has room** (w11700). On a portal whose
  own Claude tokens were all refused, a token another person lends still had room: the model list counted it, the start used
  it, and the move check stopped the dispatcher at once as being on another pool, so Gemini was never tried and every
  message waited. One rule now says which Claude accounts it may use (config `claudeAccounts.dispatcher`, else the system
  payer's pool setting, and a lent or shared token only when the payer owns none), read by the list, the start and the move check. It returns to
  Claude by itself, and the waiting line names the fallback and why it was not used.
