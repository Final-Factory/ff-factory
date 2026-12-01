#!/bin/sh
# w7344: the ssh program of every git a test starts (scripts/testEnv.ts GIT_SSH): no test opens ~/.ssh.
echo "testNoSsh.sh (w7344): tests do not use ssh: $*" >&2
exit 1
