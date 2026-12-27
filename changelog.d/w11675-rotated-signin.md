- **A refreshed Google sign-in no longer restarts the agents running on it** (w11675): the quota check saves each refreshed
  sign-in in the vault as a new value, and agents started before it were told their "account was removed" and restarted. The
  vault now remembers an entry's earlier values, so a rotated account (Claude or Google, on the main portal and in a project)
  is the same account. One that is removed, disabled or no longer lent is still left at the next turn, and so is a Google
  sign-in no longer shared with the person. The text names a Google sign-in where it is one. The dispatcher, when it runs on a
  Google sign-in, no longer restarts before every message.
