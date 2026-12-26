// w11552: the first import of server/twoPortalsDaemon.ts. A parent daemon strips TMP, TEMP and TMPDIR from the project daemon it
// starts (machine/childDaemons.ts SHARED_ROOT_STRIP), so the project daemon would use this computer's own temp folder. The test
// names its scratch folder in RIG_TMP, which passes. It refuses to run without one, or with a home outside the test's folder.
import os from 'node:os';
import path from 'node:path';

const tmp = process.env.RIG_TMP;
if (!tmp || !path.isAbsolute(tmp)) throw new Error('twoPortalsDaemon runs only from server/twoPortals.test.ts: RIG_TMP is not set');
for (const k of ['TMP', 'TEMP', 'TMPDIR']) process.env[k] = tmp;
const within = (p: string) => !path.relative(path.dirname(tmp), p).startsWith('..');
if (!within(os.homedir())) throw new Error(`the home folder ${os.homedir()} is not in the test's own folder ${path.dirname(tmp)}`);
