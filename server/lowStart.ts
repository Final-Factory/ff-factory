/**
 * How a Medium daemon starts a program the workers can write, on Windows (w11555, w11616): through a node whose file is labelled
 * Low (`<root>\tools\low`, which workers cannot write).
 *
 * Windows starts a program at the lower of its caller's level and its own file's label. A worker can lead a path it writes to a
 * file with a higher label (server/agentGit.ts agentGitProblem), also in the moment between a look at that path and the start. The
 * Low node is Low itself, so whatever the path leads to by then, it cannot start above Low. machine/childGit.ts starts a light
 * child's git so, and the daemon its own checks of the agents' Git.
 */

/** Starts the program its first argument names with the rest, on this process's own stdio, and ends as it did. */
export const LOW_START_SCRIPT = `const [bin, ...args] = process.argv.slice(1);
const r = require('node:child_process').spawnSync(bin, args, { stdio: 'inherit', windowsHide: true });
if (r.error) process.stderr.write('fatal: git could not be started inside the worker fence: ' + r.error.message + '\\n');
process.exit(r.error || r.status === null ? 127 : r.status);`;

/** `argv` started by the Low node `node`. */
export const lowStart = (node: string, argv: string[]): string[] => [node, '-e', LOW_START_SCRIPT, '--', ...argv];
