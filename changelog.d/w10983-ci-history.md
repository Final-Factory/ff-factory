- **Reading CI history and warming the lab's fixtures no longer freeze the portal** (w10983): whether a pull request had an
  earlier green run is looked up in that pull request's runs, not in every run of the repository, and the fixtures a computer
  holds are marked used in one write of the attachment index, not one each.
