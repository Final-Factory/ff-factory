import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { AttachmentStore } from './attachments.ts';
import { Auth, HUB_PROJECT } from './auth.ts';
import { CellIdentity } from './cellIdentity.ts';
import { CellProxy, matchCellPath } from './cellProxy.ts';
import { H4Forward, hubMedia, LEGACY_FF_API } from './h4Forward.ts';
import { REVIEW_DEFAULTS, ReviewStore } from './review.ts';
import { Projects, cellSecret } from './projects.ts';
import { tmpDir } from './testTmp.ts';

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('w8946 PR 4: Old-URL forwarding & /p/final-factory provider/intake proxy', () => {
  it('matchCellPath recognizes provider alongside api/ws/live/mcp/machine', () => {
    assert.deepEqual(matchCellPath('/p/final-factory/provider'), {
      id: 'final-factory',
      kind: 'provider',
      cellPath: '/provider',
    });
    assert.ok(LEGACY_FF_API.test('/api/max/activity'));
    assert.ok(LEGACY_FF_API.test('/api/providers/ffbox/conversations'));
    assert.ok(LEGACY_FF_API.test('/api/reports/r441'));
    for (const p of ['scoreboard', 'breaks', 'markers']) assert.ok(LEGACY_FF_API.test(`/api/ci-metrics/${p}`));
    assert.equal(LEGACY_FF_API.test('/api/me'), false);
    assert.equal(LEGACY_FF_API.test('/api/projects'), false);
  });

  it('forwards /api/intake/*, /mcp, and legacy FF /api/* to final-factory cell while enforcing w8913 isolation', async () => {
    const dir = tmpDir('ff-w8946-h4fwd-');
    const hubData = path.join(dir, 'hub-data');
    const hubSecrets = path.join(dir, 'hub-secrets');
    const cellData = path.join(dir, 'cell-data');
    fs.mkdirSync(hubData, { recursive: true });
    fs.mkdirSync(hubSecrets, { recursive: true });
    fs.mkdirSync(cellData, { recursive: true });

    const secretHex = cellSecret(hubSecrets, HUB_PROJECT);
    const cellSecretFile = path.join(cellData, 'hub-secret');
    fs.writeFileSync(cellSecretFile, secretHex + '\n', { mode: 0o600 });

    const hubAuth = new Auth(hubData, { trustProxy: false, portalOnly: true, onTailnet: () => true });
    await hubAuth.setUser('ben', 'password-123456', { displayName: 'Ben' }, { admin: true, portal: true, projects: { [HUB_PROJECT]: 'owner' } });
    await hubAuth.setUser('scott', 'password-123456', { displayName: 'Scott' }, { portal: false, projects: { wingman: 'owner' } });

    await hubAuth.setUser('mia', 'password-123456', { displayName: 'Mia' }, { portal: false, projects: { [HUB_PROJECT]: 'member' } });

    const benKey = hubAuth.createApiKey('ben-mcp', 'ben');
    const scottKey = hubAuth.createApiKey('scott-mcp', 'scott');

    const cellAuth = new Auth(cellData, {
      trustProxy: false,
      project: HUB_PROJECT,
      signedUser: () => 'ben',
    });
    cellAuth.writeHubPeople([{ userId: 'ben', displayName: 'Ben', role: 'owner' }]);
    const nightlyKey = cellAuth.createApiKey('nightly', undefined, 'nightly');

    const cellId = new CellIdentity({ project: HUB_PROJECT, hubPeer: 'loopback', secretFile: cellSecretFile }, (u) => u === 'ben' || u === 'mia');
    const cellHits: string[] = [];

    const cellServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const v = cellId.verify(req, url.pathname);
      if (!v.ok) return sendJson(res, v.status, { error: v.why });
      if (url.pathname === '/internal/people') return sendJson(res, 200, { ok: true, changed: false, removed: [] });
      if (url.pathname === '/api/intake/nightly') {
        const who = cellAuth.bearer(req, { scopedOnly: true });
        if (!who.ok) return sendJson(res, who.status, { error: 'bad key' });
        cellHits.push(`intake:${who.scope}`);
        return sendJson(res, 200, { ok: true, scope: who.scope });
      }
      cellHits.push(`${url.pathname}:${v.user}`);
      if (url.href.includes('cutoff')) {
        // Half a 404, then the connection breaks
        res.writeHead(404, { 'content-length': '1000' });
        res.write('half');
        return void setTimeout(() => res.socket?.resetAndDestroy(), 20);
      }
      if (url.href.includes('broken')) return sendJson(res, 500, { cell: true, path: url.pathname });
      if (url.href.includes('nowhere')) return sendJson(res, 404, { cell: true, path: url.pathname, user: v.user });
      return sendJson(res, 200, { cell: true, path: url.pathname, user: v.user });
    });

    await new Promise<void>((r) => cellServer.listen(0, '127.0.0.1', r));
    const cellPort = (cellServer.address() as { port: number }).port;

    const projects = new Projects(hubData, () => 'Final Factory', { finalFactoryCell: true });
    fs.writeFileSync(
      path.join(hubData, 'projects.json'),
      JSON.stringify({ projects: [{ id: HUB_PROJECT, name: 'Final Factory', cell: { port: cellPort } }] }),
    );

    const proxy = new CellProxy({
      auth: hubAuth,
      projects,
      secretsDir: hubSecrets,
      send: sendJson,
      machineLinkMode: () => 'off',
      publicUrl: () => 'http://127.0.0.1',
    });

    const review = new ReviewStore(() => ({ ...REVIEW_DEFAULTS, root: path.join(dir, 'review') }));
    const shown = path.join(dir, 'review', 'w1', 'here.png');
    fs.mkdirSync(path.dirname(shown), { recursive: true });
    fs.writeFileSync(shown, 'x');

    const fwd = new H4Forward({
      cfg: () => ({ hub: { finalFactoryCell: true, forwardLegacyFinalFactory: true, forwardUnboundMcp: true } }),
      auth: hubAuth,
      projects,
      cellProxy: proxy,
      send: sendJson,
      hasHubLiveView: () => false,
      hasHubReport: (id) => id === 'r100',
      hubMedia: (url) =>
        hubMedia(url, {
          store: { imagePath: (_s, id) => (id === 'here' ? shown : undefined) },
          attachments: {
            resolve: (ids) => {
              if (String(ids).includes('gone')) throw new Error('removed');
              return [{ sha256: String(ids) }] as any;
            },
            pathOf: (r) => (r.sha256.includes('here') ? shown : path.join(dir, 'no-such-file')),
          },
          review,
        }),
      ownerUserId: () => 'ben',
      log: () => {},
    });

    const hubServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (await proxy.handle(req, res, url)) return;
      if (await fwd.handle(req, res, url)) return;
      if (url.href.includes('cutoff')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"hub":');
        return void setTimeout(() => res.end('true}'), 80); // still being sent when the cell breaks off
      }
      return sendJson(res, 200, { hub: true, path: url.pathname, query: url.search });
    });

    await new Promise<void>((r) => hubServer.listen(0, '127.0.0.1', r));
    const hubPort = (hubServer.address() as { port: number }).port;
    const base = `http://127.0.0.1:${hubPort}`;

    try {
      // 1. Legacy POST /api/intake/nightly forwards to FF cell and validates scoped key
      const rIntakeOk = await fetch(`${base}/api/intake/nightly`, {
        method: 'POST',
        headers: { authorization: `Bearer ${nightlyKey}`, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rIntakeOk.status, 200);
      assert.equal(((await rIntakeOk.json()) as { scope: string }).scope, 'nightly');

      // 2. Direct /p/final-factory/api/intake/nightly also works
      const rCellIntake = await fetch(`${base}/p/final-factory/api/intake/nightly`, {
        method: 'POST',
        headers: { authorization: `Bearer ${nightlyKey}`, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rCellIntake.status, 200);

      // 3. POST /mcp with Ben's key forwards to FF cell
      const rMcpBen = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${benKey}`, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rMcpBen.status, 200);
      assert.deepEqual(await rMcpBen.json(), { cell: true, path: '/mcp', user: 'ben' });

      // 4. POST /mcp?portal=1 stays at hub
      const rMcpPortal = await fetch(`${base}/mcp?portal=1`, {
        method: 'POST',
        headers: { authorization: `Bearer ${benKey}`, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rMcpPortal.status, 200);
      assert.equal(((await rMcpPortal.json()) as { hub?: boolean }).hub, true);

      // 5. POST /mcp with Scott's Wingman-only key returns 404 (never reaches FF cell!)
      const rMcpScott = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${scottKey}`, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(rMcpScott.status, 404);

      // 6. Legacy /api/max/activity: Ben forwards to cell, Scott gets 404
      const benLogin = await hubAuth.login({ headers: {}, socket: { remoteAddress: '127.0.0.1' } } as any, 'ben', 'password-123456');
      const scottLogin = await hubAuth.login({ headers: {}, socket: { remoteAddress: '127.0.0.1' } } as any, 'scott', 'password-123456');
      assert.equal(benLogin.ok, true);
      assert.equal(scottLogin.ok, true);
      const benCookie = benLogin.ok ? benLogin.cookie.split(';')[0] : '';
      const scottCookie = scottLogin.ok ? scottLogin.cookie.split(';')[0] : '';

      const rMaxBen = await fetch(`${base}/api/max/activity`, { headers: { cookie: benCookie } });
      assert.equal(rMaxBen.status, 200);
      assert.deepEqual(await rMaxBen.json(), { cell: true, path: '/api/max/activity', user: 'ben' });

      const rMaxScott = await fetch(`${base}/api/max/activity`, { headers: { cookie: scottCookie } });
      assert.equal(rMaxScott.status, 404);

      // 7. Hub report r100 stays on hub; FF report r441 forwards to FF cell
      const rRepHub = await fetch(`${base}/api/reports/r100`, { headers: { cookie: benCookie } });
      assert.equal(rRepHub.status, 200);
      assert.equal(((await rRepHub.json()) as { hub?: boolean }).hub, true);

      const rRepCell = await fetch(`${base}/api/reports/r441`, { headers: { cookie: benCookie } });
      assert.equal(rRepCell.status, 200);
      assert.deepEqual(await rRepCell.json(), { cell: true, path: '/api/reports/r441', user: 'ben' });

      // 8. w11647: an old link to a file this portal no longer has leads to the cell's; one it has stays here
      const miaLogin = await hubAuth.login({ headers: {}, socket: { remoteAddress: '127.0.0.1' } } as any, 'mia', 'password-123456');
      const miaCookie = miaLogin.ok ? miaLogin.cookie.split(';')[0] : '';
      assert.ok(miaCookie);
      const get = async (p: string, cookie: string, init: RequestInit = {}) =>
        (await (await fetch(`${base}${p}`, { ...init, headers: { cookie } })).json()) as { cell?: boolean; hub?: boolean; path: string; user?: string };
      const gone = ['/api/uploads/s1/gone', '/api/attachments/att_gonegonegone', '/api/attachments/att_gonegonegone/download', '/api/attachments/att_lostlostlost', `/api/image?path=${path.join(dir, 'review/w1/gone.png')}`, '/api/image?path=/srv/fff/review/w1/gone.png'];
      const here = ['/api/uploads/s1/here', '/api/attachments/att_herehereher1', `/api/image?path=${shown}`, '/api/image?path=/srv/fff/review/w1/here.png'];
      for (const p of gone) assert.deepEqual(await get(p, benCookie), { cell: true, path: p.split('?')[0], user: 'ben' }, p);
      for (const p of here) assert.equal((await get(p, benCookie)).hub, true, p);
      // A member who may not open this portal's files gets the cell's answer either way, so it does not tell what is here
      for (const p of [...gone, ...here]) assert.equal((await get(p, miaCookie)).user, 'mia', p);
      // Neither portal has it: an owner gets this portal's own words, a member the cell's
      assert.equal((await get('/api/uploads/s1/nowhere', benCookie)).hub, true);
      assert.equal((await get('/api/uploads/s1/nowhere', miaCookie)).cell, true);
      assert.ok(cellHits.includes('/api/uploads/s1/nowhere:ben'));
      // A cell that breaks off after its 404 does not cut this portal's own answer; one that fails does not count as "no file"
      const cut = await fetch(`${base}/api/uploads/s1/cutoff`, { headers: { cookie: benCookie } });
      assert.equal(((await cut.json()) as { hub?: boolean }).hub, true);
      assert.equal((await fetch(`${base}/api/uploads/s1/broken`, { headers: { cookie: benCookie } })).status, 500);
      // No Final Factory grant, signed out, a file outside the review folder, a write: this portal's own answer
      for (const p of [...gone, ...here]) for (const c of [scottCookie, '']) assert.equal((await get(p, c)).hub, true, p);
      const outside = ['/etc/gone.png', path.join(dir, 'review/../gone.png'), path.join(dir, 'review/.uploads/gone.png')];
      for (const p of outside) for (const c of [benCookie, miaCookie]) assert.equal((await get(`/api/image?path=${p}`, c)).hub, true, p);
      assert.equal((await get(gone[0], benCookie, { method: 'DELETE' })).hub, true);

      // The cell is down: an owner still gets this portal's own answer
      cellServer.closeAllConnections();
      await new Promise((r) => cellServer.close(r));
      assert.equal((await get(gone[0], benCookie)).hub, true);
      assert.equal((await fetch(`${base}${gone[0]}`, { headers: { cookie: miaCookie } })).status, 502);

      // Scott never reached the cell at all
      assert.equal(cellHits.some((h) => h.includes('scott')), false);
    } finally {
      hubServer.closeAllConnections();
      cellServer.closeAllConnections();
      hubServer.close();
      cellServer.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('w11647: forwards legacy media over HTTPS/Funnel through real cell Auth + AttachmentStore + ReviewStore, and answers 503 (never hangs) on cell 401 with onlyIfFound', async () => {
    const dir = tmpDir('ff-w11647-media-e2e-');
    const hubData = path.join(dir, 'hub-data');
    const hubSecrets = path.join(dir, 'hub-secrets');
    const cellData = path.join(dir, 'cell-data');
    fs.mkdirSync(hubData, { recursive: true });
    fs.mkdirSync(hubSecrets, { recursive: true });
    fs.mkdirSync(cellData, { recursive: true });

    const secretHex = cellSecret(hubSecrets, HUB_PROJECT);
    const cellSecretFile = path.join(cellData, 'hub-secret');
    fs.writeFileSync(cellSecretFile, secretHex + '\n', { mode: 0o600 });

    const hubAuth = new Auth(hubData, { trustProxy: true, portalOnly: true, onTailnet: () => false });
    await hubAuth.setUser('lothsahn', 'password-123456', { displayName: 'Lothsahn' }, { admin: true, portal: true, projects: { [HUB_PROJECT]: 'owner' } });
    const login = await hubAuth.login(
      { headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '2601:403:280:2508:74c7:d4b:aa70:72e', 'tailscale-funnel-request': '?1' }, socket: { remoteAddress: '127.0.0.1' } } as any,
      'lothsahn',
      'password-123456',
    );
    assert.equal(login.ok, true);
    const sessionCookie = login.ok ? login.cookie.split(';')[0] : '';
    assert.ok(sessionCookie.startsWith('__Host-'));

    const cellId = new CellIdentity({ project: HUB_PROJECT, hubPeer: 'loopback', secretFile: cellSecretFile }, (u) => !!cellAuth.userInfo(u));
    const cellAuth = new Auth(cellData, {
      trustProxy: false,
      project: HUB_PROJECT,
      signedUser: (req) => cellId.signed(req),
    });
    cellAuth.writeHubPeople([{ userId: 'lothsahn', displayName: 'Lothsahn', role: 'owner' }]);

    const cellAttachments = new AttachmentStore(cellData);
    const up = cellAttachments.begin({ name: 'fins.png', size: 11, uploadedBy: 'lothsahn' });
    const done = await cellAttachments.append(up.uploadId, 0, Readable.from([Buffer.from('PNG-CONTENT')]));
    const attId = done.attachment!.id;

    const hubReview = new ReviewStore(() => ({ ...REVIEW_DEFAULTS, root: path.join(dir, 'hub-review') }));
    const cellReview = new ReviewStore(() => ({ ...REVIEW_DEFAULTS, root: path.join(dir, 'cell-review') }));
    const cellImg = path.join(dir, 'cell-review', 'w100318', 'fins.png');
    fs.mkdirSync(path.dirname(cellImg), { recursive: true });
    fs.writeFileSync(cellImg, Buffer.from('REVIEW-PNG'));

    const hubAttachments = new AttachmentStore(hubData);
    let forceCell401 = false;

    const cellServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (forceCell401 && url.pathname !== '/internal/people') return sendJson(res, 401, { error: "refused: not one of this project's people" });
      const v = cellId.verify(req, url.pathname);
      if (!v.ok) return sendJson(res, v.status, { error: `refused: ${v.why}` });
      if (url.pathname === '/internal/people') return sendJson(res, 200, { ok: true, people: 1, removed: 0 });
      const signedIn = cellAuth.user(req);
      if (!signedIn) return sendJson(res, 401, { error: 'login required' });
      const dl = /^\/api\/attachments\/(att_[a-z0-9]{12})\/download$/.exec(url.pathname);
      if (dl) {
        const [a] = cellAttachments.resolve([dl[1]]);
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${a.name}"` });
        return void fs.createReadStream(cellAttachments.pathOf(a)).pipe(res);
      }
      if (url.pathname === '/api/image') {
        const file = cellReview.here(url.searchParams.get('path') ?? '');
        if (!cellReview.contains(file) || !fs.existsSync(file)) return sendJson(res, 404, { error: 'no such image' });
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(fs.readFileSync(file));
      }
      if (url.pathname === '/api/uploads/s1/u1') {
        res.writeHead(200, { 'content-type': 'image/png' });
        return res.end(Buffer.from('UPLOAD-PNG'));
      }
      return sendJson(res, 404, { error: 'no such endpoint' });
    });

    await new Promise<void>((r) => cellServer.listen(0, '127.0.0.1', r));
    const cellPort = (cellServer.address() as { port: number }).port;

    const projects = new Projects(hubData, () => 'Final Factory', { finalFactoryCell: true });
    fs.writeFileSync(
      path.join(hubData, 'projects.json'),
      JSON.stringify({ projects: [{ id: HUB_PROJECT, name: 'Final Factory', cell: { port: cellPort } }] }),
    );

    const proxy = new CellProxy({
      auth: hubAuth,
      projects,
      secretsDir: hubSecrets,
      send: sendJson,
      machineLinkMode: () => 'off',
      publicUrl: () => 'https://fff.example',
      log: () => {},
    });

    const fwd = new H4Forward({
      cfg: () => ({ hub: { finalFactoryCell: true, forwardLegacyFinalFactory: true } }),
      auth: hubAuth,
      projects,
      cellProxy: proxy,
      send: sendJson,
      hasHubLiveView: () => false,
      hasHubReport: () => false,
      hubMedia: (url) => hubMedia(url, { store: { imagePath: () => undefined }, attachments: hubAttachments, review: hubReview }),
      ownerUserId: () => 'lothsahn',
      log: () => {},
    });

    const hubServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (await proxy.handle(req, res, url)) return;
      if (await fwd.handle(req, res, url)) return;
      const signedIn = hubAuth.user(req);
      if (!signedIn) return sendJson(res, 401, { error: 'login required' });
      return sendJson(res, 404, { error: 'hub 404' });
    });

    await new Promise<void>((r) => hubServer.listen(0, '127.0.0.1', r));
    const hubPort = (hubServer.address() as { port: number }).port;
    const base = `http://127.0.0.1:${hubPort}`;
    const funnelHeaders = {
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '2601:403:280:2508:74c7:d4b:aa70:72e',
      'tailscale-funnel-request': '?1',
      cookie: sessionCookie,
    };

    try {
      // 1. Forwarded attachment download, review image (with legacy /srv/fff/review path), and upload all succeed
      const rAtt = await fetch(`${base}/api/attachments/${attId}/download`, { headers: funnelHeaders });
      assert.equal(rAtt.status, 200);
      assert.equal(await rAtt.text(), 'PNG-CONTENT');

      const rImg = await fetch(`${base}/api/image?path=/srv/fff/review/w100318/fins.png`, { headers: funnelHeaders });
      assert.equal(rImg.status, 200);
      assert.equal(await rImg.text(), 'REVIEW-PNG');

      const rUp = await fetch(`${base}/api/uploads/s1/u1`, { headers: funnelHeaders });
      assert.equal(rUp.status, 200);
      assert.equal(await rUp.text(), 'UPLOAD-PNG');

      // 2. Without cookie: hub returns 401 login required
      const rNoCookie = await fetch(`${base}/api/attachments/${attId}/download`, {
        headers: { 'x-forwarded-proto': 'https', 'tailscale-funnel-request': '?1' },
      });
      assert.equal(rNoCookie.status, 401);
      assert.deepEqual(await rNoCookie.json(), { error: 'login required' });

      // 3. Cell returns 401 while onlyIfFound is true: hub answers 503 project getting ready (does not hang)
      forceCell401 = true;
      const r401 = await fetch(`${base}/api/attachments/${attId}/download`, { headers: funnelHeaders });
      assert.equal(r401.status, 503);
      assert.deepEqual(await r401.json(), { error: 'project getting ready' });
    } finally {
      hubServer.closeAllConnections();
      cellServer.closeAllConnections();
      hubServer.close();
      cellServer.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
