// w11558: after the Final Factory split FFBox's connector still gets in, through the main portal, to the cell.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { MockConnector } from '../e2e/mockConnector.ts';
import { setAppConfig } from './appConfig.ts';
import { Auth, HUB_PROJECT } from './auth.ts';
import { bus } from './store.ts';
import { CellIdentity, cellInternal, type CellInternalDeps } from './cellIdentity.ts';
import { BADGE_MAX_AGE_MS } from './cellNotices.ts';
import { checkCellProvider } from './cellProvider.ts';
import { CellProxy } from './cellProxy.ts';
import type { Config } from './config.ts';
import { FFBOX_HASH_FILE, ffboxTokenProblem, repairCellConfig } from './configMigration.ts';
import { applyH4Split } from './h4FinalFactoryCell.ts';
import { H4Forward } from './h4Forward.ts';
import { joinH4Cell } from './h4Join.ts';
import { Projects, cellSecret } from './projects.ts';
import { mintProviderToken, tokenSha256 } from './providerProtocol.ts';
import { ProviderManager } from './providers.ts';
import { tmpDir } from './testTmp.ts';
import { W8945_REPORT } from './w8945PortalLedger.ts';

const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
};
const until = async (what: string, cond: () => boolean) => {
  const end = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** A main portal's folder, split: the cell is <hub>/projects/final-factory, as on the VM. */
async function split() {
  const hub = tmpDir('ff-w11558-');
  const cell = path.join(hub, 'projects', HUB_PROJECT);
  const token = mintProviderToken();
  const hubHash = path.join(hub, 'secrets', FFBOX_HASH_FILE);
  write(hubHash, `${tokenSha256(token)}\n`);
  write(path.join(hub, 'data', W8945_REPORT), '# done\n');
  write(path.join(hub, 'data', 'work.json'), { seq: 1, items: [] });
  write(path.join(hub, 'data', 'state.json'), { sessions: [], sandboxes: [] });
  write(path.join(hub, 'data', 'projects.json'), { projects: [] });
  const original = { port: 7410, publicUrl: 'https://hub.example', dataDir: path.join(hub, 'data'), hostDiskPaths: [hub], providers: { ffbox: { enabled: true, tokenSha256File: hubHash } } };
  write(path.join(hub, 'config', 'config.json'), original);
  await applyH4Split(hub, cell, { port: 7412, agyOwner: 'hub', onCopy: true, computers: 'none' });
  return { hub, cell, token, hubHash, original, cellConfig: path.join(cell, 'config', 'config.json'), cellSecrets: path.join(cell, 'secrets'), ownHash: path.join(cell, 'secrets', FFBOX_HASH_FILE) };
}

/** The cell's config as the split wrote it before w11558. */
function asSplitBefore(s: Awaited<ReturnType<typeof split>>) {
  const cfg = read(s.cellConfig);
  cfg.providers.ffbox.tokenSha256File = s.hubHash;
  cfg.hostDiskPaths = [s.hub];
  write(s.cellConfig, cfg);
}

/** What the cell's service sees of the main portal's secrets: nothing. */
const hideHubSecrets = (s: Awaited<ReturnType<typeof split>>) => fs.renameSync(path.join(s.hub, 'secrets'), path.join(s.hub, 'hidden'));

/** The main portal and the cell, each on the config in its folder, and FFBox's connector dialling the main portal. */
async function serve(t: { after: (fn: () => void) => void }, s: Awaited<ReturnType<typeof split>>) {
  const hubSecrets = tmpDir('ff-w11558-hubsecrets-');
  const secretFile = path.join(s.cellSecrets, 'hub-secret');
  write(secretFile, `${cellSecret(hubSecrets, HUB_PROJECT)}\n`);
  const pm = new ProviderManager(read(s.cellConfig) as Config);
  pm.statusPollMs = 0;
  const identity = new CellIdentity({ project: HUB_PROJECT, hubPeer: 'loopback', secretFile }, () => true);
  const cell = { older: false };
  const cellServer = http.createServer((req, res) => {
    const at = new URL(req.url!, 'http://x').pathname;
    if (!identity.verify(req, at).ok) return void res.writeHead(401).end();
    const deps: CellInternalDeps = {
      project: HUB_PROJECT,
      writePeople: () => ({ removed: [], changed: false }),
      closeUser: () => undefined,
      applySettings: () => undefined,
      readJson: async () => ({}),
      send: (r, status, body) => void r.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)),
      badge: () => ({ ben: 1 }),
      ...(cell.older ? {} : { provider: () => checkCellProvider(pm.summary()) }),
    };
    void cellInternal(deps, req, res, at);
  });
  cellServer.on('upgrade', (req, socket, head) => {
    if (!identity.verify(req, new URL(req.url!, 'http://x').pathname).ok) return socket.destroy();
    pm.upgrade(req, socket, head, '127.0.0.1');
  });
  await new Promise<void>((r) => cellServer.listen(0, '127.0.0.1', r));

  const data = path.join(s.hub, 'data');
  write(path.join(data, 'projects.json'), { projects: [{ id: HUB_PROJECT, name: 'Final Factory', cell: { port: (cellServer.address() as AddressInfo).port } }] });
  const auth = new Auth(data, { trustProxy: false, portalOnly: true, onTailnet: () => true });
  const clock = { now: Date.now() };
  const projects = new Projects(data, () => 'Final Factory', { finalFactoryCell: true });
  const send = (res: http.ServerResponse, status: number) => void res.writeHead(status).end();
  const cellProxy = new CellProxy({ auth, projects, secretsDir: hubSecrets, send, machineLinkMode: () => 'off', publicUrl: () => 'http://127.0.0.1', now: () => clock.now });
  // The main portal's own FFBox, switched off by the split, reading the cell's (server/index.ts).
  const hubPm = new ProviderManager({ ...read(path.join(s.hub, 'config', 'config.json')), dataDir: tmpDir('ff-w11558-hubpm-') } as Config);
  hubPm.home = { project: HUB_PROJECT, name: () => 'Final Factory', report: () => cellProxy.providerOf(HUB_PROJECT), sees: (u) => u === 'ben' };
  const forward = new H4Forward({ cfg: () => read(path.join(s.hub, 'config', 'config.json')), auth, projects, cellProxy, send, hasHubLiveView: () => false, hasHubReport: () => false, ownerUserId: () => 'ben', log: () => {} });
  const hubServer = http.createServer();
  hubServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url!, 'http://x');
    if (!cellProxy.upgrade(req, socket, head, url) && !forward.upgrade(req, socket, head, url)) socket.destroy();
  });
  await new Promise<void>((r) => hubServer.listen(0, '127.0.0.1', r));

  const connectors: MockConnector[] = [];
  t.after(() => {
    for (const c of connectors) c.close();
    pm.close();
    hubPm.close();
    hubServer.close();
    cellServer.close();
  });
  const connect = (token: string) => {
    const c = new MockConnector(`http://127.0.0.1:${(hubServer.address() as AddressInfo).port}`, token);
    connectors.push(c);
    return c;
  };
  const stopCell = () => {
    cellServer.close();
    cellServer.closeAllConnections();
  };
  return { pm, connect, hubPm, cellProxy, clock, cell, stopCell };
}

describe("w11558: FFBox's connector after the Final Factory split", () => {
  it('connects through the main portal to a cell that was just split', async (t) => {
    const s = await split();
    hideHubSecrets(s);
    const cfg = read(s.cellConfig);
    assert.equal(cfg.providers.ffbox.tokenSha256File, s.ownHash);
    assert.equal(cfg.providers.ffbox.enabled, true, "the main portal's switch-off is not the cell's");
    assert.deepEqual(cfg.hostDiskPaths, []);
    assert.deepEqual(repairCellConfig(s.cellConfig, s.cellSecrets), { changes: [], warnings: [] });
    const { pm, connect } = await serve(t, s);
    await connect(s.token).hello();
    await until('FFBox online in the cell', () => pm.summary().online);
  });

  it('repairs a cell split before, which refused the connector and says why', async (t) => {
    const s = await split();
    asSplitBefore(s);
    hideHubSecrets(s);
    const before = fs.readFileSync(s.cellConfig, 'utf8');

    const old = await serve(t, s);
    const warned: string[] = [];
    t.mock.method(console, 'warn', (line: string) => void warned.push(line));
    old.connect(s.token);
    await until('the refusal', () => !!old.pm.summary().refused);
    assert.match(warned.join('\n'), /refused a connection from 127\.0\.0\.1 \(the connector token's hash file .* is missing\)/);
    assert.match(old.pm.statusLine()!, /enabled, but the connector token's hash file .* is missing/);
    assert.ok(!warned.join('\n').includes(tokenSha256(s.token)) && !warned.join('\n').includes(s.token));

    const r = repairCellConfig(s.cellConfig, s.cellSecrets);
    assert.equal(r.changes.length, 2);
    assert.deepEqual(r.warnings, []);
    assert.equal(fs.readFileSync(r.backup!, 'utf8'), before, 'the file as it was is kept');
    assert.deepEqual(repairCellConfig(s.cellConfig, s.cellSecrets), { changes: [], warnings: [] }, 'once');
    const now = await serve(t, s);
    now.connect(mintProviderToken());
    await until('a wrong token refused', () => now.pm.summary().refused?.why === 'bad or missing token');
    await now.connect(s.token).hello();
    await until('FFBox online in the cell', () => now.pm.summary().online);
    assert.equal(now.pm.summary().refused, undefined);
  });

  it('says so when the cell has no copy of the hash file, and never writes the main portal\'s', async (t) => {
    const s = await split();
    asSplitBefore(s);
    fs.rmSync(s.ownHash);
    assert.deepEqual(repairCellConfig(s.cellConfig, s.cellSecrets).warnings.filter((w) => /FFBox/.test(w)), [], 'the named file still reads: nothing is broken');
    assert.equal(read(s.cellConfig).providers.ffbox.tokenSha256File, s.hubHash);
    const was = fs.readFileSync(s.hubHash, 'utf8');
    const next = mintProviderToken();
    const secretsEnv = process.env.FFSB_SECRETS_DIR;
    delete process.env.FFSB_SECRETS_DIR;
    t.after(() => void (secretsEnv === undefined || (process.env.FFSB_SECRETS_DIR = secretsEnv)));
    setAppConfig(s.cellConfig, read(s.cellConfig) as Config, 'providers.ffbox.token', next);
    assert.equal(fs.readFileSync(s.hubHash, 'utf8'), was);
    assert.equal(fs.readFileSync(s.ownHash, 'utf8').trim(), tokenSha256(next));
    assert.equal(read(s.cellConfig).providers.ffbox.tokenSha256File, s.ownHash);

    asSplitBefore(s);
    fs.rmSync(s.ownHash);
    hideHubSecrets(s);
    assert.match(repairCellConfig(s.cellConfig, s.cellSecrets).warnings.join('\n'), /FFBox cannot connect: .* its own copy .* is missing/);
  });

  it('names other main-portal paths, leaves a portal that is no cell alone, and the join puts the paths back', async () => {
    const s = await split();
    write(s.cellConfig, { ...read(s.cellConfig), anthropicApiKeyFile: path.join(s.hub, 'secrets', 'api-key'), voice: { uvPath: path.join(s.hub, 'app', 'uv') } });
    assert.match(repairCellConfig(s.cellConfig, s.cellSecrets).warnings.join('\n'), /cannot see: anthropicApiKeyFile \([^,]*\)$/);
    const hubConfig = path.join(s.hub, 'config', 'config.json');
    assert.deepEqual(repairCellConfig(hubConfig, path.join(s.hub, 'secrets')), { changes: [], warnings: [] });
    joinH4Cell(s.hub, s.cell);
    const joined = read(hubConfig);
    assert.equal(joined.providers.ffbox.tokenSha256File, s.hubHash);
    assert.equal(joined.providers.ffbox.enabled, true);
    assert.deepEqual(joined.hostDiskPaths, [s.hub]);
  });

  it("shows on the main portal what Final Factory's portal says of FFBox: linked, unlinked, unreachable, older", async (t) => {
    const s = await split();
    hideHubSecrets(s);
    const { pm, connect, hubPm, cellProxy, clock, cell, stopCell } = await serve(t, s);
    const seen: unknown[] = [];
    const onEvent = (e: { type: string; provider?: { home?: { state: string } } }) => {
      if (e.type === 'provider' && e.provider?.home) seen.push(e.provider.home.state);
    };
    bus.on('event', onEvent);
    t.after(() => bus.off('event', onEvent));
    const poll = async () => {
      await cellProxy.pollBadges();
      hubPm.homePolled();
      return hubPm.summary();
    };

    assert.equal(hubPm.summary().home?.state, 'unknown', 'nothing is claimed before the first answer');
    assert.equal((await poll()).home?.state, 'offline');
    assert.equal(hubPm.statusLine(), "FFBox: offline in Final Factory's portal (never connected)");

    const c = connect(s.token);
    await c.hello({ version: '1.0.0' });
    await until('the cell to have FFBox', () => pm.online);
    const on = await poll();
    assert.deepEqual(on.home, { project: HUB_PROJECT, name: 'Final Factory', state: 'online' });
    assert.equal(on.online, true);
    assert.equal(on.lastSeen, pm.summary().lastSeen);
    assert.match(hubPm.statusLine()!, /^FFBox: online, in Final Factory's portal \(last seen \d{4}-/);
    assert.ok(!('remote' in on) && !('tokenFingerprint' in on), 'no address and no fingerprint leave the cell');
    assert.equal(hubPm.enabled, false, "the main portal's own link stays off");
    assert.equal(hubPm.visibleTo('ben'), true);
    assert.equal(hubPm.visibleTo('scott'), false);
    await poll();
    assert.deepEqual(seen, ['offline', 'online'], 'the pages hear a change once');

    clock.now += BADGE_MAX_AGE_MS + 1;
    assert.equal(hubPm.summary().home?.state, 'unknown', 'an old answer is not today\'s state');
    clock.now -= BADGE_MAX_AGE_MS + 1;
    cell.older = true;
    assert.equal((await poll()).home?.state, 'unknown', 'a release that does not say');
    cell.older = false;
    assert.equal((await poll()).home?.state, 'online');

    c.close();
    await until('the cell to lose FFBox', () => !pm.online);
    assert.equal((await poll()).home?.state, 'offline');
    assert.match(hubPm.statusLine()!, /offline in Final Factory's portal \(last seen /);

    stopCell();
    assert.equal((await poll()).home?.state, 'unknown', 'an unreachable portal is not an offline FFBox');
    assert.match(hubPm.statusLine()!, /^FFBox: not known/);
  });

  it('drops only the detail a cell got wrong, and all of it without a state', () => {
    const r = checkCellProvider({ enabled: true, tokenSet: true, online: true, lastSeen: 'soon', metrics: { disks: 'x' }, counts: null });
    assert.equal(r?.online, true);
    assert.equal(r?.lastSeen, undefined);
    assert.equal(r?.metrics, undefined);
    assert.equal(r?.counts.active, 0);
    assert.equal(checkCellProvider({ online: 'yes' }), undefined);
    assert.equal(checkCellProvider(undefined), undefined);
  });

  it('tells an unreadable or damaged hash file from a missing token', () => {
    const file = path.join(tmpDir('ff-w11558-hash-'), FFBOX_HASH_FILE);
    const why = () => ffboxTokenProblem({ providers: { ffbox: { enabled: true, tokenSha256File: file } } });
    write(file, 'not a hash');
    assert.match(why()!, /does not hold one SHA-256$/);
    fs.rmSync(file);
    fs.mkdirSync(file);
    assert.match(why()!, /cannot be read \(EISDIR\)$/);
    assert.equal(ffboxTokenProblem({ providers: { ffbox: { enabled: true } } }), 'no connector token is set');
  });
});
