import { Worker } from 'node:worker_threads';

/**
 * w8416: the daemon's side beat (the portal half is server/sideBeat.ts). On 2026-12-05 BEAST's daemon sat 45 to 186 s inside
 * one synchronous file call while CPU-hog legs ran (F: there is a ReFS dev drive in a VHDX on C:), so its WebSocket answered no
 * ping and the portal dropped the link at 45 s and marked its agents stopped. Above-Normal priority (PR #2008) did not help.
 *
 * This thread has its own event loop, which the held main loop does not hold. The main thread stores Date.now() into a
 * SharedArrayBuffer once a second; once that beat is `lateMs` old, the thread POSTs { mainAgeMs } to <portal>/machine/beat
 * with the machine's token every `everyMs` until the loop is free again. The portal keeps the link while those come, up to
 * just under the freeze watch's kill (machine/freezeWatch.ts, 3 min), which still ends a daemon frozen past that.
 *
 * It sends nothing while the loop is free. The portal's address is looked up while things are well and kept, so a beat needs
 * no DNS lookup (the lookups run on libuv's shared thread pool, which file calls can hold too); TLS still checks the name.
 */

// Plain JavaScript, run as an eval worker (CommonJS), as machine/freezeWatch.ts does.
const WORKER_SOURCE = `
const { workerData, parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const beat = new BigInt64Array(workerData.sab);
const { token, lateMs, everyMs, fd } = workerData;
const out = (line) => { try { fs.writeSync(fd, new Date().toISOString() + ' ' + line + '\\n'); } catch {} };
let url;
let addr; // the portal host's address, looked up while the main loop is free
const setUrl = (u) => {
  try { url = new URL(u.replace(/\\/+$/, '') + '/machine/beat'); } catch { return; }
  addr = undefined;
  lookup();
};
const lookup = () => {
  if (!url) return;
  const host = url.hostname;
  dns.lookup(host, (e, a) => { if (!e && a && url && url.hostname === host) addr = a; });
};
parentPort.on('message', (m) => { if (m && typeof m.url === 'string') setUrl(m.url); });
if (workerData.url) setUrl(workerData.url);
setInterval(() => { if (Date.now() - Number(Atomics.load(beat, 0)) < lateMs) lookup(); }, 10 * 60_000).unref();
let heldSince = 0; // when the current hold was first seen (0: the loop is free)
let sent = 0;
let busy = false;
let answered = 0;
let lastError = '';
const send = (age) => {
  if (!url) return;
  busy = true;
  sent++;
  const body = JSON.stringify({ mainAgeMs: age });
  const tls = url.protocol === 'https:';
  const req = (tls ? https : http).request({
    host: addr || url.hostname, port: url.port || (tls ? 443 : 80), path: url.pathname, method: 'POST', servername: url.hostname, timeout: 8000,
    headers: { host: url.host, authorization: 'Bearer ' + token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
  }, (res) => {
    res.resume();
    res.on('end', () => { busy = false; });
    if (res.statusCode === 200) answered++;
    else if (lastError !== 'HTTP ' + res.statusCode) { lastError = 'HTTP ' + res.statusCode; out('link beat: the portal answered ' + res.statusCode + ' to a side beat (w8416)'); }
  });
  req.on('timeout', () => req.destroy(new Error('no answer in 8 s')));
  req.on('error', (e) => {
    busy = false;
    if (lastError !== e.message) { lastError = e.message; out('link beat: a side beat failed: ' + e.message + ' (w8416)'); }
  });
  req.end(body);
};
let last = 0;
setInterval(() => {
  const now = Date.now();
  const age = now - Number(Atomics.load(beat, 0));
  if (age < lateMs) {
    if (heldSince) out('link beat: the main loop is free again after about ' + Math.round((now - heldSince + lateMs) / 1000) + ' s; ' + sent + ' side beat(s) sent, ' + answered + ' answered (w8416)');
    heldSince = 0; sent = 0; answered = 0; lastError = '';
    return;
  }
  if (!heldSince) { heldSince = now; out('link beat: the main loop is held ' + Math.round(age / 1000) + ' s; sending the portal a side beat every ' + Math.round(everyMs / 1000) + ' s until it is free (w8416)'); }
  if (busy || now - last < everyMs) return;
  last = now;
  send(age);
}, 1000);
`;

export interface LinkBeat {
  /** The portal URL the live link dialled (a relocation can change it). */
  setUrl(url: string): void;
  stop(): void;
}

export function startLinkBeat(o: { url?: string; token: string; lateMs?: number; everyMs?: number; beatMs?: number; fd?: number; onError?: (e: Error) => void }): LinkBeat {
  const sab = new SharedArrayBuffer(8);
  const beat = new BigInt64Array(sab);
  const tick = () => void Atomics.store(beat, 0, BigInt(Date.now()));
  tick();
  const timer = setInterval(tick, o.beatMs ?? 1000);
  timer.unref();
  const w = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { sab, url: o.url ?? '', token: o.token, lateMs: o.lateMs ?? 15_000, everyMs: o.everyMs ?? 10_000, fd: o.fd ?? 1 },
    resourceLimits: { maxOldGenerationSizeMb: 24, maxYoungGenerationSizeMb: 4 },
  });
  w.on('error', (e: unknown) => o.onError?.(e instanceof Error ? e : new Error(String(e))));
  w.unref();
  return {
    setUrl(url: string) {
      w.postMessage({ url });
    },
    stop() {
      clearInterval(timer);
      void w.terminate();
    },
  };
}
