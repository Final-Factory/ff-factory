The runner `.env` writer now writes through a temp file named for the daemon that writes it (its worker root and pid), not a
shared `<.env>.ff-tmp`. On a computer with two daemons that both wrote the same runner, a shorter write landing on a longer
one left a tail after the last line (a line with no `=`). Tests: one temp name per writer, none left behind, and no write
when `.env` already holds the wanted values (w6945).
