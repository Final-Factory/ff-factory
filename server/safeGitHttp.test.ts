import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { LFSCONFIG_SCOPE, REPO_LFS_URL, gitFence, gitFenceSync, gitOffThread, lfsConfigArgs, lfsConfigEnv, lfsConfigRows, lfsConfigSync, lfsConfigIndex, lfsSkipSmudge, parseScan, refusal, repoLfs, scannedOverrides, shownKey } from './safeGit.ts';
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

test('w6100 (enforced by w7311): a network call with a repository-set git-lfs URL is refused, naming the key to remove', (t) => {
  assert.equal(REPO_LFS_URL, 'enforce', 'w7311: no warn from a legitimate checkout in the logs since the warn-only deploy');
  const warned: string[] = [];
  t.mock.method(console, 'warn', (m: string) => warned.push(m));
  for (const key of ['lfs.url', 'lfs.pushurl', 'remote.origin.lfsurl', 'remote.origin.lfspushurl']) {
    const why = refusal(['-C', 'x', 'fetch', 'origin'], rows([['local', `${key}\nSECRETVALUE`]])) ?? '';
    assert.ok(why.startsWith(`refused by FF Factory (w6100): the repository's own config sets ${key},`), `${key}: ${why}`);
    assert.ok(why.includes(`\`git config --local --unset-all ${key}\``), `${key}: the recovery names the key: ${why}`);
    assert.ok(!why.includes('SECRETVALUE'), 'the value is never shown');
  }
  const lfsconfig = refusal(['fetch'], parseScan(lfsConfigRows(0, 'lfs.url\nhttp://127.0.0.1:1/x\0'))) ?? '';
  assert.ok(lfsconfig.startsWith("refused by FF Factory (w6100): the repository's .lfsconfig sets lfs.url,"), lfsconfig);
  assert.ok(lfsconfig.includes('remove it from .lfsconfig (and `git rm --cached .lfsconfig` if it is committed)'), lfsconfig);
  assert.equal(refusal(['status'], rows([['local', 'lfs.url\n/x']])), undefined);
  assert.equal(refusal(['fetch'], rows([['global', 'lfs.url\n/u'], ['local', 'lfs.url\n/x']])), undefined);
  assert.equal(warned.length, 0, 'no remote, or the user sets the key too: nothing to log');
  assert.match(refusal(['fetch'], rows([['local', 'http.proxy\nhttp://127.0.0.1:1'], ['local', 'lfs.url\n/x']]))!, /w6998/, "w6998's refusal comes first");
});

test("w7262's review: a repository-set endpoint off the network, .lfsconfig rows, and the LFS default remote", (t) => {
  const warned: string[] = [];
  t.mock.method(console, 'warn', (m: string) => warned.push(m));
  const local = rows([['local', 'lfs.url\nSECRETVALUE']]);
  // Finding 1: a call that can smudge is logged in warn mode, and gets no LFS download once enforced.
  assert.equal(lfsSkipSmudge(['-C', 'x', 'checkout', '--', 'f.bin'], local, 'warn'), false);
  assert.equal(warned.length, 1);
  assert.match(warned[0], /^safeGit \(w6100, warn-only\): would skip the LFS download of git checkout: the repository's own config sets lfs\.url/);
  assert.doesNotMatch(warned[0], /SECRETVALUE/);
  assert.equal(lfsSkipSmudge(['checkout', '--', 'f.bin'], local, 'enforce'), true);
  assert.equal(lfsSkipSmudge(['status'], local, 'enforce'), true, 'enforced, no call of that checkout downloads');
  warned.length = 0;
  assert.equal(lfsSkipSmudge(['status'], local, 'warn'), false);
  assert.equal(lfsSkipSmudge(['fetch'], local, 'enforce'), false, "a network call is lfsUrlRefusal's");
  assert.equal(lfsSkipSmudge(['checkout'], rows([['global', 'lfs.url\n/u'], ['local', 'lfs.url\n/x']]), 'enforce'), false, 'the user sets it too');
  assert.equal(warned.length, 0, 'status never smudges, so it is not logged');
  // Finding 3: the default LFS remote counts; git-lfs's own access mode in .git/config does not.
  assert.equal(repoLfs(rows([['local', 'remote.lfsdefault\nplanted']]))?.key, 'remote.lfsdefault');
  assert.equal(repoLfs(rows([['local', 'remote.lfspushdefault\nplanted']]))?.key, 'remote.lfspushdefault');
  assert.equal(repoLfs(rows([['local', 'lfs.https://github.com/o/r.git/info/lfs.access\nbasic']])), undefined);
  // Finding 2: anything read from .lfsconfig counts, its access mode too, and a file git cannot read counts as set.
  assert.equal(repoLfs(parseScan(lfsConfigRows(0, 'lfs.http://127.0.0.1:1/x.access\nbasic\0')))?.scope, LFSCONFIG_SCOPE);
  assert.equal(repoLfs(parseScan(lfsConfigRows(1, ''))), undefined);
  assert.match(repoLfs(parseScan(lfsConfigRows(128, '')))!.key, /unreadable/);
  assert.deepEqual(scannedOverrides(parseScan(lfsConfigRows(0, 'lfs.url\nhttp://127.0.0.1:1/x\0'))), [], 'nothing of .lfsconfig is overridden');
  assert.equal(lfsConfigArgs(['status']), undefined, 'status starts no git-lfs, so .lfsconfig is not read');
});

/** A git-lfs endpoint on 127.0.0.1 that only counts the batch requests reaching it. */
async function lfsEndpoint() {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    req.resume();
    res.statusCode = 404;
    res.end();
  });
  const port = await new Promise<number>((r) => server.listen(0, '127.0.0.1', () => r((server.address() as net.AddressInfo).port)));
  return { url: `http://127.0.0.1:${port}/x/info/lfs`, hits, close: () => server.close() };
}

const hasLfs = hasGit && spawnSync('git', ['lfs', 'version']).status === 0;

test("w7262's review, enforced by w7311: a fenced checkout with a repository-set lfs.url or .lfsconfig downloads nothing and says which key", { skip: !hasLfs }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safegitlfs-'));
  const ep = await lfsEndpoint();
  const warned: string[] = [];
  t.mock.method(console, 'warn', (m: string) => warned.push(m));
  try {
    const git = (cwd: string, ...a: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { cwd, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
      return r.stdout;
    };
    const work = path.join(root, 'work');
    git(root, 'init', '-q', '-b', 'main', work);
    fs.writeFileSync(path.join(work, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
    // A pointer to an object this machine does not have, so the smudge must download it.
    fs.writeFileSync(path.join(work, 'f.bin'), `version https://git-lfs.github.com/spec/v1\noid sha256:${'ab'.repeat(32)}\nsize 3\n`);
    git(work, 'add', '.');
    git(work, 'commit', '-qm', 'init');
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete env[k];
    const leg = async (what: string, plant: () => void, unplant: () => void, says: RegExp) => {
      plant();
      fs.rmSync(path.join(work, 'f.bin'), { force: true });
      ep.hits.length = 0;
      warned.length = 0;
      // Control: plain git's smudge reaches the planted endpoint (async: the endpoint answers from this process).
      await new Promise((done) => execFile('git', ['-C', work, 'checkout', '--', 'f.bin'], { env, timeout: 60_000 }, done));
      assert.match(ep.hits.join('\n'), /POST \/x\/info\/lfs\/objects\/batch/, `${what}: control: plain git's smudge reached the endpoint`);
      fs.rmSync(path.join(work, 'f.bin'), { force: true });
      ep.hits.length = 0;
      await run('git', ['-C', work, 'checkout', '--', 'f.bin'], { env, timeoutMs: 60_000 });
      assert.deepEqual(ep.hits, [], `${what}: the fenced checkout asked the endpoint nothing`);
      assert.ok(fs.readFileSync(path.join(work, 'f.bin'), 'utf8').startsWith('version https://git-lfs'), `${what}: the file is left as its pointer`);
      assert.equal(warned.filter((w) => says.test(w)).length, 1, `${what}: logged once: ${warned.join(' | ')}`);
      unplant();
    };
    await leg(
      'local lfs.url',
      () => git(work, 'config', 'lfs.url', ep.url),
      () => git(work, 'config', '--unset', 'lfs.url'),
      /skipped the LFS download of git checkout: the repository's own config sets lfs\.url/,
    );
    const lfsconfig = path.join(work, '.lfsconfig');
    await leg(
      '.lfsconfig in the worktree',
      () => fs.writeFileSync(lfsconfig, `[lfs]\n\turl = ${ep.url}\n`),
      () => fs.rmSync(lfsconfig),
      /skipped the LFS download of git checkout: the repository's \.lfsconfig sets lfs\.url/,
    );
    await leg(
      '.lfsconfig only in the index',
      () => {
        fs.writeFileSync(lfsconfig, `[lfs]\n\turl = ${ep.url}\n`);
        git(work, 'add', '.lfsconfig');
        fs.rmSync(lfsconfig);
      },
      () => git(work, 'rm', '-q', '--cached', '.lfsconfig'),
      /the repository's \.lfsconfig sets lfs\.url/,
    );
    await leg(
      '.lfsconfig only in HEAD',
      () => {
        fs.writeFileSync(lfsconfig, `[lfs]\n\turl = ${ep.url}\n`);
        git(work, 'add', '.lfsconfig');
        git(work, 'commit', '-qm', 'lfsconfig');
        git(work, 'rm', '-q', '--cached', '.lfsconfig');
        fs.rmSync(lfsconfig);
      },
      () => git(work, 'commit', '-qm', 'no lfsconfig'),
      /the repository's \.lfsconfig sets lfs\.url/,
    );
    warned.length = 0;
    fs.rmSync(path.join(work, 'f.bin'), { force: true });
    ep.hits.length = 0;
    await run('git', ['-C', work, 'checkout', '--', 'f.bin'], { env, timeoutMs: 60_000 });
    assert.deepEqual(ep.hits, [], 'with nothing planted the endpoint is never asked');
    assert.equal(warned.filter((w) => /w6100/.test(w)).length, 0);
  } finally {
    ep.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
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

test("w7268's review and w7311: which calls read .lfsconfig, and a listing that fails is logged", (t) => {
  const warned: string[] = [];
  t.mock.method(console, 'warn', (m: string) => warned.push(m));
  // The verbs the review measured smudging (w7268 P3a, w7311 P3a), cat-file only when it runs the filters, and the read-only
  // listings that write no file (w7311: the clean-up's `stash list` was logged on every clone it checked).
  for (const a of [['cat-file', '--filters', 'HEAD:f.bin'], ['apply', 'x.patch'], ['difftool', 'HEAD'], ['mergetool'], ['stash'], ['stash', 'pop'], ['worktree', 'add', 'x']])
    assert.deepEqual(lfsConfigArgs(a), ['rev-parse', '--show-toplevel'], a.join(' '));
  for (const a of [['cat-file', '-p', 'HEAD:f.bin'], ['stash', 'list'], ['stash', 'show', '-p'], ['worktree', 'list'], ['sparse-checkout', 'list']])
    assert.equal(lfsConfigArgs(a), undefined, a.join(' '));
  assert.deepEqual(lfsConfigArgs(['-C', 'sub', 'checkout', 'x']), ['-C', 'sub', 'rev-parse', '--show-toplevel']);
  assert.equal(lfsSkipSmudge(['cat-file', '--filters', 'HEAD:f.bin'], parseScan('local\0lfs.url\nx\0'), 'warn'), false);
  assert.match(warned.pop() ?? '', /would skip the LFS download of git cat-file/);
  assert.equal(lfsSkipSmudge(['stash', 'list'], parseScan('local\0lfs.url\nx\0'), 'warn'), false);
  assert.equal(warned.length, 0, 'stash list is not logged');
  // w7311 P3c: the URL in a key name is not printed; the key's form, and a remote's name, are.
  assert.equal(shownKey('lfs.https://u:secret@h.example/x.git/info/lfs.access'), 'lfs.<url>.access');
  assert.equal(shownKey('remote.origin.lfsurl'), 'remote.origin.lfsurl');
  assert.equal(shownKey('lfs.url'), 'lfs.url');
  lfsSkipSmudge(['checkout', 'x'], parseScan(lfsConfigRows(0, 'lfs.https://u:secret@h.example/x.access\nbasic\0')), 'warn');
  const w = warned.pop() ?? '';
  assert.match(w, /\.lfsconfig sets lfs\.<url>\.access/);
  assert.doesNotMatch(w, /secret|h\.example/);
  // A listing that never finished, or failed, is logged; an unborn HEAD, and a call outside any worktree, are not.
  const steps = (top: number | null, index: number | null, head: number | null) =>
    lfsConfigSync(['checkout', '--', 'f.bin'], os.tmpdir(), (a) => ({
      exit: a.includes('rev-parse') ? top : a.includes('ls-files') ? index : head,
      out: a.includes('rev-parse') ? path.join(os.tmpdir(), 'no-such-worktree-w7311') : '',
    }));
  warned.length = 0;
  assert.equal(steps(null, 0, 0), '');
  assert.equal(steps(0, null, 0), '');
  assert.equal(steps(0, 128, 0), '');
  assert.equal(steps(0, 0, null), '');
  assert.equal(steps(0, 0, 128), '');
  assert.equal(steps(128, 0, 128), '');
  assert.equal(warned.length, 4, warned.join(' | '));
  assert.ok(warned.every((m) => /^safeGit \(w6100\): could not look for a \.lfsconfig for git checkout: (finding the worktree|listing (the index|HEAD))/.test(m)));
  assert.equal(lfsConfigEnv({}).GIT_NO_LAZY_FETCH, '1');
});

test("w7311 (w7280's review, P3b): the worktree whose .lfsconfig is read is git's own, through core.worktree and relative -C", { skip: !hasGit }, (t) => {
  t.mock.method(console, 'warn', () => {});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safegitlfswt-'));
  try {
    const git = (cwd: string, ...a: string[]) => {
      const r = spawnSync('git', a, { cwd, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
      return r.stdout;
    };
    const runner = (cwd: string, env: NodeJS.ProcessEnv = process.env) => (a: string[]) => {
      const r = spawnSync('git', a, { cwd, env: lfsConfigEnv(env), encoding: 'utf8' });
      return { exit: r.status, out: r.stdout };
    };
    const repo = path.join(root, 'repo');
    const wt = path.join(root, 'wt');
    const elsewhere = path.join(root, 'elsewhere');
    git(root, 'init', '-q', repo);
    fs.mkdirSync(wt);
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(wt, '.lfsconfig'), '[lfs]\n\turl = http://127.0.0.1:1/x\n');
    const found = (rows: string) => repoLfs(parseScan(rows))?.scope === LFSCONFIG_SCOPE;
    const checkout = ['checkout', '--', 'f.bin'];
    // Control: the repository's own folder has no .lfsconfig, so a reader that walked up to `.git` found nothing.
    assert.ok(!found(lfsConfigSync(checkout, repo, runner(repo))), 'control: no core.worktree, no .lfsconfig');
    git(repo, 'config', 'core.worktree', wt);
    assert.ok(found(lfsConfigSync(checkout, repo, runner(repo))), 'core.worktree names the worktree');
    git(repo, 'config', '--unset', 'core.worktree');
    // Relative -C, then a --work-tree relative to it (git resolves the second from the first).
    const rel = ['-C', 'repo', '--work-tree', '../wt', ...checkout];
    assert.ok(found(lfsConfigSync(rel, root, runner(root))), '-C repo --work-tree ../wt');
    assert.ok(!found(lfsConfigSync(['-C', 'repo', ...checkout], root, runner(root))), 'control: -C repo alone');
    // The environment's GIT_DIR and GIT_WORK_TREE, from another folder.
    const env = { ...process.env, GIT_DIR: path.join(repo, '.git'), GIT_WORK_TREE: wt };
    assert.ok(found(lfsConfigSync(checkout, elsewhere, runner(elsewhere, env))), 'GIT_DIR and GIT_WORK_TREE');
    // Outside any repository: nothing read, nothing logged.
    assert.equal(lfsConfigSync(checkout, elsewhere, runner(elsewhere, { ...process.env, GIT_CEILING_DIRECTORIES: root })), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("w7319's review: a conflicted .lfsconfig in the index is no index copy: HEAD's is read, as git-lfs reads it", { skip: !hasGit }, (t) => {
  t.mock.method(console, 'warn', () => {});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safegitlfsconflict-'));
  try {
    const git = (cwd: string, ...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { cwd, encoding: 'utf8' });
    const ok = (cwd: string, ...a: string[]) => {
      const r = git(cwd, ...a);
      assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
    };
    const work = path.join(root, 'work');
    const lfsconfig = path.join(work, '.lfsconfig');
    ok(root, 'init', '-q', '-b', 'main', work);
    fs.writeFileSync(lfsconfig, '[lfs]\n\tbatch = true\n');
    ok(work, 'add', '.');
    ok(work, 'commit', '-qm', 'base: no endpoint');
    ok(work, 'checkout', '-qb', 'side');
    fs.writeFileSync(lfsconfig, '[lfs]\n\tconcurrenttransfers = 2\n');
    ok(work, 'commit', '-qam', 'side: no endpoint');
    ok(work, 'checkout', '-q', 'main');
    fs.writeFileSync(lfsconfig, '[lfs]\n\turl = http://127.0.0.1:1/x\n');
    ok(work, 'commit', '-qam', 'main: an endpoint');
    assert.notEqual(git(work, 'merge', '-q', 'side').status, 0, 'the merge conflicts on .lfsconfig');
    fs.rmSync(lfsconfig);
    const index = lfsConfigIndex(git(work, 'ls-files', '-s', '--', '.lfsconfig').stdout);
    assert.equal(index.merged, undefined, 'no stage 0');
    assert.equal(index.conflicted.length, 3, 'stages 1, 2 and 3');
    const runner = (a: string[]) => {
      const r = spawnSync('git', a, { cwd: work, env: lfsConfigEnv(process.env), encoding: 'utf8' });
      return { exit: r.status, out: r.stdout };
    };
    const rows = lfsConfigSync(['checkout', '--', 'f.bin'], work, runner);
    assert.equal(repoLfs(parseScan(rows))?.key, 'lfs.url', `HEAD's endpoint is read: ${rows}`);
    // Resolved to the merge base's copy (stage 0): that copy alone is git-lfs's, and the fence reads it alone.
    ok(work, 'checkout', 'HEAD~1', '--', '.lfsconfig');
    fs.rmSync(lfsconfig);
    assert.equal(repoLfs(parseScan(lfsConfigSync(['checkout', '--', 'f.bin'], work, runner))), undefined, 'a merged index copy wins over HEAD');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("w7268's review, P1: reading a .lfsconfig blob a partial clone lacks never runs the repository's transport command", { skip: !hasGit }, async (t) => {
  t.mock.method(console, 'warn', () => {});
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safegitlazy-'));
  try {
    const git = (cwd: string, ...a: string[]) => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { cwd, encoding: 'utf8' });
      assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
      return r.stdout;
    };
    const work = path.join(root, 'work');
    const marker = path.join(root, 'ran').replace(/\\/g, '/');
    git(root, 'init', '-q', '-b', 'main', work);
    fs.writeFileSync(path.join(work, 'f.txt'), 'x\n');
    git(work, 'add', '.');
    git(work, 'commit', '-qm', 'init');
    // A promisor remote over ssh whose planted transport command leaves a mark, and an index .lfsconfig whose blob is absent.
    git(work, 'config', 'core.repositoryformatversion', '1');
    git(work, 'config', 'extensions.partialclone', 'origin');
    git(work, 'config', 'remote.origin.url', 'ssh://example.invalid/x.git');
    git(work, 'config', 'remote.origin.promisor', 'true');
    git(work, 'config', 'core.sshCommand', `echo ran >> '${marker}'; false`);
    const missing = 'c0ffee'.repeat(6) + 'c0ff';
    git(work, 'update-index', '--add', '--info-only', '--cacheinfo', `100644,${missing},.lfsconfig`);
    // The control: without the guard, git lazy-fetches the blob and runs the planted command.
    const plain = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: undefined };
    spawnSync('git', ['config', '--blob', missing, '--list'], { cwd: work, env: plain, encoding: 'utf8' });
    assert.ok(fs.existsSync(marker), 'the control: a plain read of the missing blob runs the planted command');
    fs.rmSync(marker);
    const args = ['checkout', '--', 'f.txt'];
    gitFenceSync(args, { cwd: work, env: plain });
    await gitFence(args, { cwd: work, env: plain });
    await gitOffThread(args, { cwd: work, env: plain });
    assert.equal(fs.existsSync(marker), false, 'no fenced path ran the planted command');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
