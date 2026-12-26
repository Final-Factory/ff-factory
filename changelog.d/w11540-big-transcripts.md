- **A portal no longer reads whole transcripts into memory when it starts** (w11540; Final Factory's own portal was ended for
  it at every start). The start-up secret scan and the search index read a transcript of any size a few MB at a time: on
  test data like Final Factory's, a start's highest memory use fell from 2,300 MB to 988 MB. A secret scan that is stopped
  midway goes on where it stopped at the next start, in place of starting over, and says in the log what it has to do before
  it begins. A start also logs how many transcripts there are and how big the largest is. Needs a portal deploy.
