- **A clone that fetched every pull request no longer keeps its light folder** (lothsahn's w10897): the clean-up compared a clone's
  commits with at most 300 of those its remote lists, so in a clone with thousands of pull requests fetched to refs of its own,
  commits that are on GitHub counted as unpushed. Past 300, git is asked which listed refs hold each commit.
