import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { pickAltPortalLink, readStoredPortalUrls, serializePortalUrls } from '../shared/altUrl.ts';
import { setAppConfig } from './appConfig.ts';
import type { Config } from './config.ts';

test('w9248: pickAltPortalLink offers LAN on Tailscale/public, and Tailscale on LAN (never LAN on LAN)', () => {
  const urls = { publicUrl: 'https://fff.tailedfcad.ts.net', lanUrl: 'https://192.168.51.10:18790' };

  const fromTs = pickAltPortalLink(urls, 'https://fff.tailedfcad.ts.net');
  assert.deepEqual(fromTs, {
    kind: 'lan',
    url: 'https://192.168.51.10:18790',
    host: '192.168.51.10:18790',
    label: 'Open LAN (192.168.51.10:18790)',
  });

  const fromLan = pickAltPortalLink(urls, 'https://192.168.51.10:18790');
  assert.deepEqual(fromLan, {
    kind: 'public',
    url: 'https://fff.tailedfcad.ts.net',
    host: 'fff.tailedfcad.ts.net',
    label: 'Open via Tailscale',
  });

  // On LAN with no publicUrl configured: nothing offered (never offer the LAN URL itself).
  assert.equal(pickAltPortalLink({ lanUrl: 'https://192.168.51.10:18790' }, 'https://192.168.51.10:18790'), undefined);

  // Non-http(s) URLs are ignored.
  assert.equal(pickAltPortalLink({ lanUrl: 'javascript:alert(1)', publicUrl: 'ftp://example.com' }, 'https://fff.tailedfcad.ts.net'), undefined);

  // Round-trip serialization strips paths/trailing slashes.
  const s = serializePortalUrls({ publicUrl: 'https://fff.tailedfcad.ts.net/', lanUrl: 'https://192.168.51.10:18790/' });
  assert.deepEqual(readStoredPortalUrls(s), urls);
});

test('w9248: appConfig lanUrl validates base URL, applies live, clears with null, and refuses cellMode', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fff-lanurl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ port: 8790 }, null, 2));
  const cfg = { port: 8790 } as Config;

  setAppConfig(file, cfg, 'lanUrl', 'https://192.168.51.10:18790/');
  assert.equal(cfg.lanUrl, 'https://192.168.51.10:18790');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).lanUrl, 'https://192.168.51.10:18790');

  for (const bad of ['192.168.51.10:18790', 'https://192.168.51.10:18790/api', 'ftp://192.168.51.10', 'javascript:alert(1)']) {
    assert.throws(() => setAppConfig(file, cfg, 'lanUrl', bad), /LAN base URL/, bad);
  }

  setAppConfig(file, cfg, 'lanUrl', null);
  assert.equal(cfg.lanUrl, undefined);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).lanUrl, undefined);

  const cellCfg = { port: 8790, cellMode: true } as unknown as Config;
  assert.throws(() => setAppConfig(file, cellCfg, 'lanUrl', 'https://192.168.51.10:18790'), /project cell/);
});

test('w9248: sw.js caches only static app shell and falls back offline; never intercepts or caches /api, /ws, /live or POST', async () => {
  const ORIGIN = 'https://fff.tailedfcad.ts.net';
  const handlers: Record<string, (e: unknown) => void> = {};
  const store = new Map<string, { ok: boolean; status: number; body: string; headers: Map<string, string>; clone: () => unknown }>();
  const makeRes = (body: string, status = 200, contentType = 'text/html; charset=utf-8') => {
    const headers = new Map([['content-type', contentType]]);
    const res = {
      ok: status >= 200 && status < 300,
      status,
      body,
      headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null } as unknown as Map<string, string>,
      clone: () => res,
    };
    return res;
  };
  const keyOf = (k: unknown) => (typeof k === 'string' ? k : (k as { url: string }).url);
  const cacheObj = {
    match: async (k: unknown) => store.get(keyOf(k)),
    put: async (k: unknown, v: unknown) => {
      store.set(keyOf(k), v as ReturnType<typeof makeRes>);
    },
  };
  let online = true;
  let navStatus = 200;
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (n: string, h: (e: unknown) => void) => (handlers[n] = h),
    clients: { claim: async () => {} },
    skipWaiting: () => {},
  };
  const caches = { open: async () => cacheObj, keys: async () => [], delete: async () => true };
  const fakeFetch = async (req: { url: string }) => {
    if (!online) throw new TypeError('Failed to fetch');
    if (req.url.includes('/assets/')) return makeRes('console.log(1)', 200, 'text/javascript');
    return makeRes('<html>shell</html>', navStatus, 'text/html; charset=utf-8');
  };
  vm.runInNewContext(fs.readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8'), { self, URL, console, caches, fetch: fakeFetch });

  const dispatch = async (req: { url: string; method?: string; mode?: string }) => {
    let responded: Promise<unknown> | undefined;
    handlers.fetch({
      request: { method: 'GET', mode: 'cors', ...req },
      respondWith: (p: Promise<unknown>) => (responded = p),
    });
    return responded ? await responded : undefined;
  };

  // Online navigation caches the HTML shell.
  const r1 = (await dispatch({ url: `${ORIGIN}/`, mode: 'navigate' })) as ReturnType<typeof makeRes>;
  assert.equal(r1.body, '<html>shell</html>');
  assert.ok(store.has('/'));

  // Online asset caches /assets/*.
  const a1 = (await dispatch({ url: `${ORIGIN}/assets/index-abc.js` })) as ReturnType<typeof makeRes>;
  assert.equal(a1.body, 'console.log(1)');

  // Offline navigation and 502 gateway errors both fall back to cached shell.
  online = false;
  const rOffline = (await dispatch({ url: `${ORIGIN}/`, mode: 'navigate' })) as ReturnType<typeof makeRes>;
  assert.equal(rOffline.body, '<html>shell</html>');
  const aOffline = (await dispatch({ url: `${ORIGIN}/assets/index-abc.js` })) as ReturnType<typeof makeRes>;
  assert.equal(aOffline.body, 'console.log(1)');

  online = true;
  navStatus = 502;
  const r502 = (await dispatch({ url: `${ORIGIN}/`, mode: 'navigate' })) as ReturnType<typeof makeRes>;
  assert.equal(r502.body, '<html>shell</html>');

  // API, WebSocket, live, internal, mcp, non-GET, and cross-origin requests are NEVER intercepted.
  for (const req of [
    { url: `${ORIGIN}/api/state` },
    { url: `${ORIGIN}/api/health` },
    { url: `${ORIGIN}/ws` },
    { url: `${ORIGIN}/live/s1` },
    { url: `${ORIGIN}/internal/project` },
    { url: `${ORIGIN}/mcp` },
    { url: `${ORIGIN}/`, method: 'POST', mode: 'navigate' },
    { url: 'https://192.168.51.10:18790/', mode: 'navigate' },
  ]) {
    assert.equal(await dispatch(req), undefined, `should not intercept ${req.method ?? 'GET'} ${req.url}`);
  }
  // Cache contains ONLY '/' and the asset — zero API entries.
  for (const k of store.keys()) {
    assert.ok(!k.includes('/api/'), `unexpected cached key: ${k}`);
  }
});
