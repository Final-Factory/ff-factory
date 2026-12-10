- **A skipped live browser check no longer counts as passed** (w8993). `fffctl user probe --browser` printed PASS for a
  test the script skipped, though it checked nothing; it now prints FAIL with the skip's reason. A test that does not apply
  at one size is left out of that size's run with the `@desktop-only` tag. The voice probe's phone run also closes the
  drawer after Settings (its scrim covered the tab bar and the next tab's tap waited out the test), and a click that never
  lands now fails after 20 s with what covered it.
