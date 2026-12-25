// w7080 (w7002 review gap 5): the daemon's side of the portal's writes into an enforcing machine config file
// (machine/daemon.ts writePortalConfig, checkMachineConfigTrust): the seq it is done with (portalSeq) in its report, a write a
// changed file refused made once more after the check it starts, and one still not trusted after 2 minutes given up and
// reported. A real Daemon; the file's read, trust check and write are the test's (Daemon.mcIo), so no host file is touched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from './daemon.ts';

type Report = { portalSeq?: number; writeError?: string };

test('w7080 (5): the daemon reports the seq it is done with, retries a write a changed file refused, and gives one up after 2 minutes', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'w7080-daemon-'));
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w7080-box', token: 't', repoPath: tmp, appDir: tmp, claude: 'definitely-not-a-claude-binary', maxEventsFile: null });
  t.after(() => {
    d.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  });
  const sent: Report[] = [];
  const dd = d as unknown as { send(m: { type: string; machineConfig?: Report }): void; onMessage(m: unknown): void; mcPendingWrite?: { at: number } };
  dd.send = (m) => {
    if (m.type === 'machine_config' && m.machineConfig) sent.push(m.machineConfig);
  };
  const writes: Record<string, unknown>[] = [];
  let answers: (string | undefined)[] = [];
  let trusted: () => void = () => {};
  d.mcIo = {
    report: () => ({ path: path.join(tmp, 'machine.json'), state: 'ok', mode: 'enforce', trusted: true, portal: {}, daemon: [], unknown: [] }) as unknown as ReturnType<Daemon['mcIo']['report']>,
    look: async () => d.mcIo.report({ home: tmp }),
    // Each check waits until the test lets it finish.
    trust: () => new Promise((res) => (trusted = () => res({ stamp: 's' }))),
    write: (o) => {
      writes.push(o.values);
      return answers.shift();
    },
  };
  const last = () => sent.at(-1);
  const finish = async () => {
    trusted();
    // The check's then and finally run as microtasks: done by the next macrotask.
    await new Promise((r) => setImmediate(r));
  };

  // Written: the report after the check says it is done with seq 100.
  answers = [undefined];
  dd.onMessage({ type: 'machine_config_portal', values: { maxUnity: 2 }, seq: 100 });
  await finish();
  assert.equal(last()?.portalSeq, 100);
  assert.equal(last()?.writeError, undefined);

  // A file changed since its check: refused, said at once, seq 101 not done yet; made once more after the check trusts it.
  answers = ['the file changed since its check (another write landed while this one was made)', undefined];
  dd.onMessage({ type: 'machine_config_portal', values: { maxUnity: 3 }, seq: 101 });
  assert.match(last()?.writeError ?? '', /changed since its check/);
  assert.equal(last()?.portalSeq, 100, 'not done with 101 yet');
  await finish();
  // The retry starts a check of its own (its new stamp): let it finish too.
  await finish();
  assert.deepEqual(writes.slice(-2), [{ maxUnity: 3 }, { maxUnity: 3 }], 'made twice');
  assert.equal(last()?.portalSeq, 101);
  assert.equal(last()?.writeError, undefined);

  // Refused again and the check takes over 2 minutes: given up, done with 102 so the portal sends it again itself, and said.
  answers = ['the file changed since its check'];
  dd.onMessage({ type: 'machine_config_portal', values: { maxUnity: 4 }, seq: 102 });
  assert.equal(last()?.portalSeq, 101);
  dd.mcPendingWrite!.at -= 3 * 60_000;
  const before = writes.length;
  await finish();
  assert.equal(writes.length, before, 'not made again');
  assert.equal(last()?.portalSeq, 102);
  assert.match(last()?.writeError ?? '', /not trusted again within 2 minutes/);

  // Nothing the daemon may write (out of bounds): done with it at once, nothing written.
  dd.onMessage({ type: 'machine_config_portal', values: { maxUnity: 999 }, seq: 103 });
  assert.equal(writes.length, before);
  assert.equal(last()?.portalSeq, 103);
});
