/**
 * w11560: on a portal-only hub (Final Factory in its own cell) every request is the portal's, those FF Factory files itself
 * included, so the work page and the All projects chat's list_work show them. On a legacy hub an unmarked one stays the
 * project's.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { inLedger } from '../shared/ledgerScope.ts';
import type { WorkItem } from '../shared/types.ts';
import { Auth } from './auth.ts';
import { Store } from './store.ts';
import { tmpDir } from './testTmp.ts';
import { agentsRoom, BEN, OWNERS, putRequests, setupOnMachine, startedFor } from './orchestratorsTestKit.ts';

for (const portalOnly of [true, false]) {
  test(`w11560: a pair run and a folder-save request filed on a ${portalOnly ? 'portal-only' : 'legacy'} hub are listed in its own ledger and chat`, async (t) => {
    const env = await setupOnMachine(t, { people: OWNERS, portalOnly });
    const { store, agents, o, call } = env;
    agentsRoom(agents, []);
    putRequests(store, [{ id: 'w665', by: BEN }]);
    const worker = await startedFor(env, 'w665');
    const filed = String(await worker.h.request_pair!({ what: 'MP-lowore-pin-pair on PR #2340', brief: 'Run it; pass: none diverged.', legs: 2 }));
    const pair = /^Filed (w\d+)/.exec(filed)![1];
    const save = o.fileFolderSave({ title: 'Save the unsaved work of pc/agent3', brief: 'Push it or drop it.', machine: 'pc', folder: 'agent3', mark: 'm1', session: 's1', from: undefined, requestedBy: BEN, untrusted: false }).id;

    const mine = portalOnly ? 'portal' : 'project';
    const shown = o.forPage().filter((w) => inLedger(w, mine)).map((w) => w.id);
    const right = (await call(o.personalFor(BEN, portalOnly).info, 'list_work', {})).text;
    const other = (await call(o.personalFor(BEN, !portalOnly).info, 'list_work', {})).text;
    for (const id of [pair, save]) {
      assert.equal(store.work.get(id)!.ledger, portalOnly ? 'portal' : undefined);
      assert.ok(shown.includes(id), `${id} is on the work page`);
      assert.match(right, new RegExp(`^\\W*${id}\\b`, 'm'));
      assert.doesNotMatch(other, new RegExp(`^\\W*${id}\\b`, 'm'));
    }
  });
}

const at = new Date(Date.now() - 3_600_000).toISOString();
const unmarked = { id: 'w7', title: 'Pair run for w5', brief: 'Run it.', priority: 'normal', relatedIds: [], keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: false, status: 'blocked', createdAt: at, updatedAt: at, overlaps: [], notes: [], sessionIds: [], links: { prs: [], issues: [], discord: [] }, log: [] } as unknown as WorkItem;

test('w11560: requests saved unmarked get the mark when a portal-only hub loads them, and nothing else changes; a legacy hub leaves them', () => {
  const dir = tmpDir('ffsb-w11560-');
  fs.writeFileSync(path.join(dir, 'work.json'), JSON.stringify({ seq: 7, items: [unmarked] }));
  assert.deepEqual(new Store(dir).work.get('w7'), unmarked);
  assert.deepEqual(new Store(dir, { portalOnly: true }).work.get('w7'), { ...unmarked, ledger: 'portal' });
});

for (const portalOnly of [true, false]) {
  test(`w11560: /api/state of a running ${portalOnly ? 'portal-only' : 'legacy'} hub has a request saved without the mark`, async (t) => {
    const base = tmpDir('ffsb-w11560-hub-');
    const data = path.join(base, 'data');
    const home = path.join(base, 'home');
    const repo = path.join(base, 'repo');
    for (const d of [data, home, repo]) fs.mkdirSync(d);
    fs.writeFileSync(path.join(data, 'work.json'), JSON.stringify({ seq: 7, items: [unmarked] }));
    fs.writeFileSync(
      path.join(base, 'config.json'),
      JSON.stringify({
        port: 0,
        host: '127.0.0.1',
        trustProxy: false,
        dataDir: data,
        sandboxRoot: path.join(base, 'sandboxes'),
        repo: { url: repo, basePath: repo },
        defaultBase: 'develop',
        voice: { enabled: false, autoInstall: false, tts: false },
        hostGuard: { pollSeconds: 0 },
        orchestrator: { notifyOnWorkerEvents: false },
        ...(portalOnly ? { hub: { finalFactoryCell: true } } : {}),
      }),
    );
    const password = 'made-up-for-this-test';
    const auth = new Auth(data, { trustProxy: false });
    await auth.setUser('ben', password, { role: 'owner' });
    auth.setGrants('ben', { admin: true });
    const env: NodeJS.ProcessEnv = { ...process.env, FFSB_DRY_RUN: '1', FFSB_CONFIG: path.join(base, 'config.json'), HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
    const child = spawn(process.execPath, [path.join(import.meta.dirname, 'index.ts')], { cwd: path.join(import.meta.dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    t.after(async () => {
      child.kill();
      await exited;
    });
    let log = '';
    child.stdout.on('data', (d) => (log += d));
    child.stderr.on('data', (d) => (log += d));
    const end = Date.now() + 60_000;
    let port: string | undefined;
    while (!(port = /on http:\/\/127\.0\.0\.1:(\d+) /.exec(log)?.[1])) {
      if (child.exitCode !== null || Date.now() > end) assert.fail(`the server did not start:\n${log}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    const url = `http://127.0.0.1:${port}`;
    const login = await fetch(`${url}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'ben', password }) });
    const cookie = /ffsb_session=[a-f0-9]{64}/.exec(login.headers.get('set-cookie') ?? '')![0];
    const state = (await (await fetch(`${url}/api/state`, { headers: { cookie } })).json()) as { work?: WorkItem[] };
    assert.deepEqual(state.work?.map((w) => [w.id, w.ledger]), [['w7', portalOnly ? 'portal' : undefined]]);
  });
}
