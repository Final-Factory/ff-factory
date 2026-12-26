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
import { CellIdentity } from './cellIdentity.ts';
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
function split() {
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
  applyH4Split(hub, cell, { port: 7412, agyOwner: 'hub', onCopy: true });
  return { hub, cell, token, hubHash, original, cellConfig: path.join(cell, 'config', 'config.json'), cellSecrets: path.join(cell, 'secrets'), ownHash: path.join(cell, 'secrets', FFBOX_HASH_FILE) };
}

/** The cell's config as the split wrote it before w11558. */
function asSplitBefore(s: ReturnType<typeof split>) {
  const cfg = read(s.cellConfig);
  cfg.providers.ffbox.tokenSha256File = s.hubHash;
  cfg.hostDiskPaths = [s.hub];
  write(s.cellConfig, cfg);
}

/** What the cell's service sees of the main portal's secrets: nothing. */
const hideHubSecrets = (s: ReturnType<typeof split>) => fs.renameSync(path.join(s.hub, 'secrets'), path.join(s.hub, 'hidden'));

/** The main portal and the cell, each on the config in its folder, and FFBox's connector dialling the main portal. */
async function serve(t: { after: (fn: () => void) => void }, s: ReturnType<typeof split>) {
  const hubSecrets = tmpDir('ff-w11558-hubsecrets-');
  const secretFile = path.join(s.cellSecrets, 'hub-secret');
  write(secretFile, `${cellSecret(hubSecrets, HUB_PROJECT)}\n`);
  const pm = new ProviderManager(read(s.cellConfig) as Config);
  pm.statusPollMs = 0;
  const identity = new CellIdentity({ project: HUB_PROJECT, hubPeer: 'loopback', secretFile }, () => true);
  const cellServer = http.createServer();
  cellServer.on('upgrade', (req, socket, head) => {
    if (!identity.verify(req, new URL(req.url!, 'http://x').pathname).ok) return socket.destroy();
    pm.upgrade(req, socket, head, '127.0.0.1');
  });
  await new Promise<void>((r) => cellServer.listen(0, '127.0.0.1', r));

  const data = path.join(s.hub, 'data');
  write(path.join(data, 'projects.json'), { projects: [{ id: HUB_PROJECT, name: 'Final Factory', cell: { port: (cellServer.address() as AddressInfo).port } }] });
  const auth = new Auth(data, { trustProxy: false, portalOnly: true, onTailnet: () => true });
  const projects = new Projects(data, () => 'Final Factory', { finalFactoryCell: true });
  const send = (res: http.ServerResponse, status: number) => void res.writeHead(status).end();
  const cellProxy = new CellProxy({ auth, projects, secretsDir: hubSecrets, send, machineLinkMode: () => 'off', publicUrl: () => 'http://127.0.0.1' });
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
    hubServer.close();
    cellServer.close();
  });
  const connect = (token: string) => {
    const c = new MockConnector(`http://127.0.0.1:${(hubServer.address() as AddressInfo).port}`, token);
    connectors.push(c);
    return c;
  };
  return { pm, connect };
}

describe("w11558: FFBox's connector after the Final Factory split", () => {
  it('connects through the main portal to a cell that was just split', async (t) => {
    const s = split();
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
    const s = split();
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

  it('says so when the cell has no copy of the hash file, and never writes the main portal\'s', (t) => {
    const s = split();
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

  it('names other main-portal paths, leaves a portal that is no cell alone, and the join puts the paths back', () => {
    const s = split();
    write(s.cellConfig, { ...read(s.cellConfig), anthropicApiKeyFile: path.join(s.hub, 'secrets', 'api-key'), voice: { uvPath: path.join(s.hub, 'app', 'uv') } });
    assert.match(repairCellConfig(s.cellConfig, s.cellSecrets).warnings.join('\n'), /cannot see: anthropicApiKeyFile \([^,]*\)$/);
    const hubConfig = path.join(s.hub, 'config', 'config.json');
    assert.deepEqual(repairCellConfig(hubConfig, path.join(s.hub, 'secrets')), { changes: [], warnings: [] });
    const pm = new ProviderManager({ ...read(hubConfig), dataDir: tmpDir('ff-w11558-pm-') } as Config);
    assert.equal(pm.statusLine(), "FFBox: moved to Final Factory's portal");
    pm.close();
    joinH4Cell(s.hub, s.cell);
    const joined = read(hubConfig);
    assert.equal(joined.providers.ffbox.tokenSha256File, s.hubHash);
    assert.equal(joined.providers.ffbox.enabled, true);
    assert.deepEqual(joined.hostDiskPaths, [s.hub]);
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
