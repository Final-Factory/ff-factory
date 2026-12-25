- **Two kinds of locked folder no longer hold back the clean-up** (lothsahn's w11194): Steam's login folder and the PostgreSQL copies
  ffu's CI sets aside can never hold a clone, so the look for clones passes them over by their exact place, without opening them or
  changing their rights. On LothDesktop they alone would have kept every finished worker's folder with a repository in it.
