- Clean-up (w11039): git that could not run, or failed once, no longer reads as "this clone holds no work". Such a call is asked
  once more; if git still cannot run, the folder stays for that pass, the log says why, and the next pass judges it again. One
  repository whose check fails no longer ends the pass. A repository with commits that git refuses a
  question about (a broken ref, another account's folder) stays too. Clones that git itself cannot read are freed as before.
