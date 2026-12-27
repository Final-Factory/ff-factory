- **Slow main batches are no longer missing from the CI metrics** (w10822): the collector read only the repository's newest 100 runs, so on a
  busy day a main batch that took over two hours was never recorded and its break was not counted. It now reads the trunk's runs apart.
