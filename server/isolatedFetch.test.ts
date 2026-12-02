import './testLocalRemotes.ts'; // w7790: the tests' origins are local bare repositories and a local http server
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { run } from './proc.ts';
import { isolatedFetch, plainRefName, type RawGit } from './isolatedFetch.ts';

/**
 * w7790: the fetch reads none of the target repository's config. These tests plant the keys that run a program when git
 * talks to a server (an ssh or http remote, where the local-path tests in machine/storeFetch.test.ts never reach them) in
 * the target, and show they never run, while the same kind of key in the user's own (global) config still does.
 */

const fwd = (p: string) => p.replace(/\\/g, '/');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-fetch-'));
  const target = path.join(dir, 'target.git');
  execFileSync('git', ['init', '--quiet', '--bare', target]);
  const global = path.join(dir, 'global.gitconfig');
  fs.writeFileSync(global, '');
  const planted = fwd(path.join(dir, 'planted'));
  const trusted = fwd(path.join(dir, 'trusted'));
  // A hermetic git: the user's and the system's config are this test's file and nothing, and no GIT_SSH_COMMAND or
  // GIT_CONFIG_* of the shell that runs the tests outranks them.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  const raw: RawGit = (args, o = {}) => run('git', args, { timeoutMs: o.timeoutMs ?? 60_000, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: '1', ...o.env } });
  const plant = (key: string, value: string) => execFileSync('git', ['--git-dir', target, 'config', key, value]);
  const script = (name: string, marker: string) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, `#!/bin/sh\necho "$@" >> '${marker}'\nexit 1\n`, { mode: 0o755 });
    return fwd(p);
  };
  return { dir, target, global, planted, trusted, raw, plant, script, scratch: path.join(dir, 'scratch.git'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('w7790: over ssh, a core.sshCommand planted in the target never runs; the user\'s own does', async (t) => {
  const s = setup();
  t.after(s.cleanup);
  s.plant('core.sshCommand', `echo planted >> '${s.planted}'; false`);
  s.plant('core.gitProxy', s.script('proxy.sh', s.planted));
  fs.writeFileSync(s.global, `[core]\n\tsshCommand = "echo trusted >> '${s.trusted}'; false"\n[ssh]\n\tvariant = ssh\n`);
  const res = await isolatedFetch({ raw: s.raw, gitDir: s.target, scratch: s.scratch, url: 'ssh://git@127.0.0.1:1/o/r.git' });
  assert.equal(res.ok, false, 'nothing answers there');
  assert.ok(fs.existsSync(s.trusted), `the user's own sshCommand ran: ${res.line}`);
  assert.equal(fs.existsSync(s.planted), false, 'the target\'s sshCommand never ran');
});

test('w7790: over http, a credential.helper "!..." and core.askPass planted in the target never run; the user\'s own helper does', async (t) => {
  const s = setup();
  t.after(s.cleanup);
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="t"' });
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/r.git`;
  s.plant('credential.helper', `!echo planted >> '${s.planted}'`);
  s.plant(`credential.${url}.helper`, `!echo planted >> '${s.planted}'`);
  s.plant('core.askPass', s.script('askpass.sh', s.planted));
  fs.writeFileSync(s.global, `[credential]\n\thelper = "!echo trusted >> '${s.trusted}'"\n`);
  const res = await isolatedFetch({ raw: s.raw, gitDir: s.target, scratch: s.scratch, url });
  assert.equal(res.ok, false, 'the server refuses everyone');
  assert.ok(fs.existsSync(s.trusted), `the user's own helper ran: ${res.line}`);
  assert.equal(fs.existsSync(s.planted), false, 'nothing planted in the target ran');
});

test('w7790: the transport is limited to https and ssh (GIT_ALLOW_PROTOCOL), whatever the target or the user allows', async (t) => {
  const s = setup();
  t.after(s.cleanup);
  (globalThis as { ffTestAllowProtocol?: string }).ffTestAllowProtocol = 'https:ssh';
  t.after(() => delete (globalThis as { ffTestAllowProtocol?: string }).ffTestAllowProtocol);
  // The user's own config allows every transport (as a careless one might), and the target allows ext.
  fs.writeFileSync(s.global, '[protocol]\n\tallow = always\n');
  s.plant('protocol.ext.allow', 'always');
  // A repository on the disk, where the guard's check was passed and something later named a local path: git refuses the
  // file transport instead of starting git-upload-pack there.
  const local = path.join(s.dir, 'local.git');
  execFileSync('git', ['init', '--quiet', '--bare', local]);
  const res = await isolatedFetch({ raw: s.raw, gitDir: s.target, scratch: s.scratch, url: local });
  assert.equal(res.ok, false);
  assert.match(res.line ?? '', /transport 'file' not allowed/);
  const ext = await isolatedFetch({ raw: s.raw, gitDir: s.target, scratch: s.scratch, url: `ext::sh -c echo% planted% >>% ${s.planted}` });
  assert.equal(ext.ok, false);
  assert.match(ext.line ?? '', /transport 'ext' not allowed/);
  assert.equal(fs.existsSync(s.planted), false);
});

test('w7790: branch and remote names that are not plain are refused before any git runs', async () => {
  let calls = 0;
  const raw: RawGit = async () => {
    calls += 1;
    return { code: 0, stdout: '', stderr: '' };
  };
  for (const bad of ['--upload-pack=x', 'a:b', 'a*', 'a..b', 'a//b', 'a/', 'x.lock', 'a.', '-x', '']) {
    assert.equal(plainRefName(bad), false, bad);
    const res = await isolatedFetch({ raw, gitDir: '/nowhere', scratch: '/nowhere/s.git', url: 'https://github.com/o/r.git', branches: [bad] });
    assert.equal(res.ok, false, bad);
    assert.match(res.line ?? '', /not a plain branch or remote name/);
  }
  for (const good of ['master', 'release/1.2', 'w7790-fetch-hardening', 'feature_x']) assert.equal(plainRefName(good), true, good);
  assert.equal(calls, 0);
});

test('w7790: two fetches through one scratch folder run one after the other', async () => {
  let running = 0;
  let most = 0;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-serial-'));
  const raw: RawGit = async (args) => {
    if (args[0] === 'init') {
      fs.mkdirSync(args[args.length - 1], { recursive: true });
      fs.writeFileSync(path.join(args[args.length - 1], 'HEAD'), 'ref: refs/heads/master\n');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args.includes('fetch')) {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 30));
      running -= 1;
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  try {
    const o = { raw, gitDir: path.join(dir, 't.git'), scratch: path.join(dir, 's.git'), url: 'https://github.com/o/r.git' };
    const rs = await Promise.all([isolatedFetch(o), isolatedFetch(o), isolatedFetch({ ...o, branches: ['develop'] })]);
    assert.ok(rs.every((r) => r.ok));
    assert.equal(most, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
