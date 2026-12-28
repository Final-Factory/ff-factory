// w11783: ends a program a test started once the test file's process is gone, however that ended (a stopped run, SIGKILL,
// TerminateProcess). server/testChildEnv.ts puts it in NODE_OPTIONS and the test's pid in TEST_RUN_PID, so every node program
// below the test loads it, one started detached included. CommonJS and --require: with --import node loads the program itself
// as a module too, and refuses the bench tests' stand-in bench_queue.py for its name.
'use strict';
const { isMainThread } = require('node:worker_threads');

/** End this process once `pid` is gone. */
function endWith(pid) {
  if (!isMainThread || !Number.isInteger(pid) || pid <= 0) return;
  const look = () => {
    try {
      process.kill(pid, 0); // signal 0 only asks, on Windows too
    } catch (e) {
      // EPERM is a process that lives and is not ours to signal (a fenced program asking).
      if (e.code === 'ESRCH') process.exit(1);
    }
  };
  look();
  setInterval(look, 500).unref();
}

endWith(Number(process.env.TEST_RUN_PID));
module.exports = { endWith };
