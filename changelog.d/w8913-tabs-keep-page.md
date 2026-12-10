- A project tab opened again draws its page at once (it took 330-400 ms, waiting on the browser's saved copy): the page
  keeps each project's last state in memory, and reads the other tabs' saved copies ahead (w8913).
