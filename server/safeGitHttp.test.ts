import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { REPO_LFS_URL, parseScan, refusal, scannedOverrides } from './safeGit.ts';
import { run } from './proc.ts';

// w6100 (w6091's review of #1367, follow-up B): a repository's own config can send the daemon's https calls through a proxy
// it names (`http.proxy`, `http.<url>.proxy`, `remote.<name>.proxy`, `http.curloptResolve`) and turn off or replace the
// certificate check (`http.sslVerify`, `http.sslCAInfo`, `http.sslBackend`), so a token goes to the worker's server.
// Measured on BEAST (git 2.56.1): with a planted http.proxy and sslVerify false, a fenced ls-remote of github.com through a
// MITM on 127.0.0.1 sent its Authorization header to it.
// w6998 (on main since) refuses a call with any of those keys set (isNetRedirect); what w6100 adds is the git-lfs endpoint keys
// (`lfs.url`, `lfs.pushurl`, `remote.<name>.lfsurl`/`lfspushurl`), logged first (lockout rule), and the end-to-end proof below.

const hasGit = spawnSync('git', ['--version']).status === 0;
const slash = (p: string) => p.replace(/\\/g, '/');
const rows = (r: [string, string][]) => parseScan(r.map(([s, kv]) => `${s}\0${kv}\0`).join(''));

test('w6100: a repository-set git-lfs URL gets no neutral value: a user or system one is put back, else it is left to the refusal', () => {
  const scan = rows([
    ['global', 'lfs.url\nhttps://github.com/o/r.git/info/lfs'],
    ['local', 'lfs.url\nhttp://127.0.0.1:1/lfs'],
    ['local', 'lfs.pushurl\nhttp://127.0.0.1:1/lfs'],
    ['local', 'remote.origin.lfsurl\nhttp://127.0.0.1:1/lfs'],
    ['local', 'http.proxy\nhttp://127.0.0.1:1'],
  ]);
  assert.deepEqual(scannedOverrides(scan), [['lfs.url', 'https://github.com/o/r.git/info/lfs']], "the user's lfs.url back; the rest left alone (http.proxy is w6998's refusal)");
});

test('w6100: warn-only for now: a network call with a repository-set git-lfs URL is logged and made', (t) => {
  assert.equal(REPO_LFS_URL, 'warn', 'enforcing is its own PR (lockout rule)');
  const warned: string[] = [];
  t.mock.method(console, 'warn', (m: string) => warned.push(m));
  for (const key of ['lfs.url', 'lfs.pushurl', 'remote.origin.lfsurl', 'remote.origin.lfspushurl']) {
    warned.length = 0;
    assert.equal(refusal(['-C', 'x', 'fetch', 'origin'], rows([['local', `${key}\nSECRETVALUE`]])), undefined, key);
    assert.equal(warned.length, 1, key);
    assert.match(warned[0], new RegExp(`^safeGit \\(w6100, warn-only\\): would refuse git fetch: the repository's own config sets ${key.replace(/[.]/g, '\\.')}`));
    assert.doesNotMatch(warned[0], /SECRETVALUE/, 'the value is never logged');
  }
  warned.length = 0;
  assert.equal(refusal(['status'], rows([['local', 'lfs.url\n/x']])), undefined);
  assert.equal(refusal(['fetch'], rows([['global', 'lfs.url\n/u'], ['local', 'lfs.url\n/x']])), undefined);
  assert.equal(warned.length, 0, 'no remote, or the user sets the key too: nothing to log');
  assert.match(refusal(['fetch'], rows([['local', 'http.proxy\nhttp://127.0.0.1:1'], ['local', 'lfs.url\n/x']]))!, /w6998/, "w6998's refusal comes first");
});

/** A smart-HTTP git server for `root` on 127.0.0.1 (git http-backend as CGI), and a proxy that only logs what reaches it. */
async function servers(root: string) {
  const backend = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const cgi = spawn('git', ['http-backend'], {
      env: { ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] ?? '', REMOTE_ADDR: '127.0.0.1' },
    });
    req.pipe(cgi.stdin);
    const out: Buffer[] = [];
    cgi.stdout.on('data', (d: Buffer) => out.push(d));
    cgi.on('close', () => {
      const all = Buffer.concat(out);
      const end = all.indexOf('\r\n\r\n');
      const head = all.subarray(0, end).toString('latin1').split('\r\n');
      let status = 200;
      for (const h of head) {
        const [k, ...v] = h.split(':');
        if (/^status$/i.test(k)) status = parseInt(v.join(':'), 10);
        else res.setHeader(k, v.join(':').trim());
      }
      res.statusCode = status;
      res.end(all.subarray(end + 4));
    });
  });
  const hits: string[] = [];
  const proxy = net.createServer((sock) => {
    sock.once('data', (b) => {
      hits.push(b.toString('latin1').split('\r\n')[0]);
      sock.end('HTTP/1.1 502 no\r\nContent-Length: 0\r\n\r\n');
    });
    sock.on('error', () => {});
  });
  const listen = (s: net.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
  return { backend: await listen(backend), proxy: await listen(proxy), hits, close: () => (backend.close(), proxy.close()) };
}

test('w6100: a repository-set proxy is followed by plain git and never by the fenced fetch, which is refused and works once the key is gone', { skip: !hasGit }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safegithttp-'));
  const s = await servers(root);
  try {
    const git = (cwd: string, ...a: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { cwd, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
      return r.stdout;
    };
    const served = path.join(root, 'served.git');
    git(root, 'init', '-q', '--bare', served);
    const src = path.join(root, 'src');
    git(root, 'init', '-q', '-b', 'main', src);
    fs.writeFileSync(path.join(src, 'a.txt'), 'one\n');
    git(src, 'add', '.');
    git(src, 'commit', '-qm', 'init');
    git(src, 'push', '-q', slash(served), 'main');

    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) delete env[k];
    const url = `http://127.0.0.1:${s.backend}/served.git`;
    const planted = `http://127.0.0.1:${s.proxy}`;
    for (const key of ['http.proxy', `http.${url}.proxy`, 'remote.origin.proxy']) {
      const work = path.join(root, `work-${key.length}`);
      git(root, 'init', '-q', work);
      git(work, 'remote', 'add', 'origin', url);
      git(work, 'config', key, planted);

      // Control: plain git sends the fetch to the planted proxy (async, so the proxy in this process can answer).
      s.hits.length = 0;
      const plain = await new Promise<number>((r) => execFile('git', ['-C', work, 'fetch', '-q', 'origin'], { env }, (e) => r(e ? 1 : 0)));
      assert.equal(plain, 1, `${key}: the proxy refuses, so plain git's fetch fails`);
      assert.match(s.hits.join('\n'), /served\.git/, `${key}: plain git went through the planted proxy`);

      s.hits.length = 0;
      const fenced = await run('git', ['-C', work, 'fetch', '-q', 'origin'], { env, timeoutMs: 60_000 });
      // Since w6998 the fence refuses the call (isNetRedirect) rather than overriding the key.
      assert.notEqual(fenced.code, 0, `${key}: the fenced fetch is refused`);
      assert.match(fenced.stderr, /w6998/, key);
      assert.deepEqual(s.hits, [], `${key}: the fenced fetch never touched the planted proxy`);

      // With the key removed, as the refusal says, the same fenced fetch works.
      git(work, 'config', '--local', '--unset-all', key);
      const again = await run('git', ['-C', work, 'fetch', '-q', 'origin'], { env, timeoutMs: 60_000 });
      assert.equal(again.code, 0, `${key}: ${again.stderr}`);
      assert.deepEqual(s.hits, [], key);
      assert.equal(git(work, 'rev-parse', 'refs/remotes/origin/main').trim(), git(src, 'rev-parse', 'HEAD').trim(), `${key}: and fetched`);
    }
  } finally {
    s.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
