import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  CLAUDE_SMOKE_MODEL_DEFAULT,
  claudeSmokeBudgetMs,
  installedSdkVersion,
  isLinuxMusl,
  parseClaudeVersion,
  resolveSdkBinary,
  runClaudeSmoke,
  type SmokeQueryFn,
} from './claudeSmoke.ts';
import { run } from './proc.ts';
import { tmpDir } from './testTmp.ts';

function fakeQueryStream(messages: Partial<SDKMessage>[], delayMs = 0): SmokeQueryFn {
  return () =>
    ({
      async *[Symbol.asyncIterator]() {
        for (const m of messages) {
          if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
          yield m as SDKMessage;
        }
      },
    }) as unknown as Query;
}

test('w10137: parseClaudeVersion extracts semver from claude --version output', () => {
  assert.equal(parseClaudeVersion('2.1.355 (Claude Code)\n'), '2.1.355');
  assert.equal(parseClaudeVersion('Claude Code 2.1.356-beta.1'), '2.1.356-beta.1');
  assert.equal(parseClaudeVersion('no version here'), undefined);
});

test('w10137: installedSdkVersion and resolveSdkBinary locate the bundled Agent SDK', () => {
  const v = installedSdkVersion();
  assert.ok(v && /^\d+\.\d+\.\d+/.test(v), `expected installed SDK version, got ${v}`);
  const bin = resolveSdkBinary();
  assert.ok(bin, 'expected platform SDK binary to exist in node_modules');
});

test('w10137: runClaudeSmoke succeeds when CLI --version and 1-turn smoke session report a resolved model id', async () => {
  let seenModel: string | undefined;
  let seenDisableAutoUpdater: string | undefined;
  const queryFn: SmokeQueryFn = ({ options }) => {
    seenModel = options?.model;
    seenDisableAutoUpdater = options?.env?.DISABLE_AUTOUPDATER;
    return fakeQueryStream([
      { type: 'system', subtype: 'init', model: 'claude-sonnet-5-6' } as unknown as SDKMessage,
      { type: 'assistant', message: { model: 'claude-sonnet-5-6' } } as unknown as SDKMessage,
      { type: 'result', subtype: 'success', is_error: false } as unknown as SDKMessage,
    ])({ prompt: '', options });
  };
  const r = await runClaudeSmoke({
    claudeExecutable: '/fake/claude',
    runVersion: async () => ({ code: 0, stdout: '2.1.355 (Claude Code)\n', stderr: '' }),
    queryFn,
  });
  assert.equal(r.ok, true);
  assert.equal(r.cliVersion, '2.1.355');
  assert.equal(r.modelId, 'claude-sonnet-5-6');
  assert.equal(seenModel, CLAUDE_SMOKE_MODEL_DEFAULT);
  assert.equal(seenDisableAutoUpdater, '1', 'DISABLE_AUTOUPDATER=1 is always forced');
});

test('w10137: runClaudeSmoke fails when claude --version exits non-zero or returns no semver', async () => {
  const badExit = await runClaudeSmoke({
    claudeExecutable: '/fake/claude',
    runVersion: async () => ({ code: 127, stdout: '', stderr: 'bad binary' }),
    queryFn: fakeQueryStream([]),
  });
  assert.equal(badExit.ok, false);
  assert.match(badExit.error ?? '', /claude --version failed/);

  const noVer = await runClaudeSmoke({
    claudeExecutable: '/fake/claude',
    runVersion: async () => ({ code: 0, stdout: 'garbage', stderr: '' }),
    queryFn: fakeQueryStream([]),
  });
  assert.equal(noVer.ok, false);
  assert.match(noVer.error ?? '', /no semver/);
});

test('w10137: runClaudeSmoke fails on SDK error result, missing model id, or timeout', async () => {
  const okVer = async () => ({ code: 0, stdout: '2.1.355 (Claude Code)\n', stderr: '' });

  const errRes = await runClaudeSmoke({
    claudeExecutable: '/fake/claude',
    runVersion: okVer,
    queryFn: fakeQueryStream([{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['auth failed'] } as unknown as SDKMessage]),
  });
  assert.equal(errRes.ok, false);
  assert.match(errRes.error ?? '', /auth failed/);

  const noModel = await runClaudeSmoke({
    claudeExecutable: '/fake/claude',
    runVersion: okVer,
    queryFn: fakeQueryStream([{ type: 'result', subtype: 'success', is_error: false } as unknown as SDKMessage]),
  });
  assert.equal(noModel.ok, false);
  assert.match(noModel.error ?? '', /without reporting a resolved model id/);

  const timedOut = await runClaudeSmoke({
    claudeExecutable: '/fake/claude',
    runVersion: okVer,
    timeoutMs: 25,
    queryFn: ({ options }) =>
      ({
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((_, reject) => {
            options?.abortController?.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        },
      }) as unknown as Query,
  });
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error ?? '', /timed out/);
});

test('w10281: isLinuxMusl detects glibc vs musl without process.report.getReport', () => {
  const origGetReport = process.report?.getReport;
  if (process.report) {
    process.report.getReport = () => {
      throw new Error('process.report.getReport must not be called');
    };
  }
  try {
    // Non-Linux platforms never read /proc/self/maps or /lib.
    assert.equal(
      isLinuxMusl({
        platform: 'win32',
        readFile: () => assert.fail('must not read /proc/self/maps on win32'),
        readdir: () => assert.fail('must not read /lib on win32'),
      }),
      false,
    );
    assert.equal(
      isLinuxMusl({
        platform: 'darwin',
        readFile: () => assert.fail('must not read /proc/self/maps on darwin'),
        readdir: () => assert.fail('must not read /lib on darwin'),
      }),
      false,
    );

    // Linux glibc detected from /proc/self/maps even if /lib has a musl loader installed.
    assert.equal(
      isLinuxMusl({
        platform: 'linux',
        readFile: () => '7f0000-7f1000 r-xp 00000000 08:01 123 /lib/x86_64-linux-gnu/libc.so.6\n',
        readdir: () => ['ld-musl-x86_64.so.1'],
      }),
      false,
    );

    // Linux musl detected from /proc/self/maps.
    assert.equal(
      isLinuxMusl({
        platform: 'linux',
        readFile: () => '7f0000-7f1000 r-xp 00000000 08:01 123 /lib/ld-musl-x86_64.so.1\n',
        readdir: () => [],
      }),
      true,
    );
    assert.equal(
      isLinuxMusl({
        platform: 'linux',
        readFile: () => '7f0000-7f1000 r-xp 00000000 08:01 123 /usr/lib/libc.musl-aarch64.so.1\n',
        readdir: () => [],
      }),
      true,
    );

    // Fallback to /lib/ld-musl-*.so.1 when /proc/self/maps is unreadable.
    assert.equal(
      isLinuxMusl({
        platform: 'linux',
        readFile: () => {
          throw new Error('EACCES');
        },
        readdir: () => ['ld-musl-aarch64.so.1'],
      }),
      true,
    );
    assert.equal(
      isLinuxMusl({
        platform: 'linux',
        readFile: () => {
          throw new Error('EACCES');
        },
        readdir: () => ['x86_64-linux-gnu'],
      }),
      false,
    );
    assert.equal(
      isLinuxMusl({
        platform: 'linux',
        readFile: () => {
          throw new Error('EACCES');
        },
        readdir: () => {
          throw new Error('ENOENT');
        },
      }),
      false,
    );
  } finally {
    if (process.report && origGetReport) process.report.getReport = origGetReport;
  }
});

test('w10281: resolveSdkBinary handles win32, darwin, linux glibc, and linux musl without calling process.report.getReport', () => {
  const dir = tmpDir('sdk-bin-');
  const place = (pkg: string, bin: string) => {
    const full = path.join(dir, 'node_modules', pkg, bin);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'bin');
    return full;
  };
  const winBin = place('@anthropic-ai/claude-agent-sdk-win32-x64', 'claude.exe');
  const macBin = place('@anthropic-ai/claude-agent-sdk-darwin-arm64', 'claude');
  const glibcBin = place('@anthropic-ai/claude-agent-sdk-linux-x64', 'claude');
  const muslBin = place('@anthropic-ai/claude-agent-sdk-linux-x64-musl', 'claude');
  const glibcArmBin = place('@anthropic-ai/claude-agent-sdk-linux-arm64', 'claude');

  const origGetReport = process.report?.getReport;
  if (process.report) {
    process.report.getReport = () => {
      throw new Error('process.report.getReport must not be called');
    };
  }
  try {
    assert.equal(resolveSdkBinary(dir, 'win32', 'x64'), winBin);
    assert.equal(resolveSdkBinary(dir, 'darwin', 'arm64'), macBin);
    assert.equal(resolveSdkBinary(dir, 'linux', 'x64', { musl: false }), glibcBin);
    assert.equal(resolveSdkBinary(dir, 'linux', 'x64', { musl: true }), muslBin);
    assert.equal(resolveSdkBinary(dir, 'linux', 'arm64', { musl: true }), glibcArmBin, 'musl falls back to glibc package when -musl is absent');
    assert.equal(resolveSdkBinary(dir, 'linux', 'x64'), glibcBin, 'default resolution never calls getReport');
    // On glibc, a musl-only package is not selected.
    const muslOnlyDir = tmpDir('sdk-bin-musl-only-');
    const onlyMusl = path.join(muslOnlyDir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-linux-x64-musl', 'claude');
    fs.mkdirSync(path.dirname(onlyMusl), { recursive: true });
    fs.writeFileSync(onlyMusl, 'bin');
    assert.equal(resolveSdkBinary(muslOnlyDir, 'linux', 'x64', { musl: false }), undefined);
    assert.equal(resolveSdkBinary(muslOnlyDir, 'linux', 'x64', { musl: true }), onlyMusl);
  } finally {
    if (process.report && origGetReport) process.report.getReport = origGetReport;
  }
});

const okQuery = fakeQueryStream([{ type: 'system', subtype: 'init', model: 'claude-sonnet-5-6' } as Partial<SDKMessage>, { type: 'result', subtype: 'success', is_error: false } as Partial<SDKMessage>]);

test('w11146: a slow first `claude --version` is a time-out, not a broken program: it is asked again with more time', async () => {
  // BEAST 2026-12-24 18:23:07Z: the check failed 17 s after its update job ended, and the program itself was fine.
  const limits: number[] = [];
  const res = await runClaudeSmoke({
    claudeExecutable: '/x/claude',
    runVersion: async (_c, _a, o) => {
      limits.push(o.timeoutMs!);
      if (limits.length === 1) return { code: -1, stdout: '', stderr: 'Command failed: /x/claude --version', signal: 'SIGTERM', timedOut: true };
      return { code: 0, stdout: '2.1.358 (Claude Code)\n', stderr: '' };
    },
    queryFn: okQuery,
  });
  assert.equal(res.error, undefined);
  assert.equal(res.ok, true);
  assert.equal(res.cliVersion, '2.1.358');
  assert.equal(limits.length, 2);
  assert.ok(limits[1] > limits[0], 'the second try gets longer');
});

test('w11146: a `claude --version` that never answers fails, saying it timed out, after how long, and what the program said', async () => {
  let tries = 0;
  const run = (stderr: string) =>
    runClaudeSmoke({ claudeExecutable: '/x/claude', runVersion: async () => (tries++, { code: -1, stdout: '', stderr, signal: 'SIGTERM', timedOut: true }), queryFn: okQuery });
  const silent = await run('Command failed: /x/claude --version');
  assert.equal(silent.ok, false);
  assert.match(silent.error ?? '', /^claude --version timed out after 30 s, then after 60 s \(it printed nothing\)$/);
  assert.equal(tries, 2, 'bounded');
  assert.match((await run('waiting for a lock\nmore')).error ?? '', /timed out after 30 s, then after 60 s \(it said: waiting for a lock\)/);
});

test('w11146: a program that is missing, corrupt or exits non-zero still fails at once, with no second try', async () => {
  for (const [r, want] of [
    [{ code: -1, stdout: '', stderr: 'spawn /x/claude ENOENT' }, /failed \(spawn \/x\/claude ENOENT\)/],
    [{ code: -1, stdout: '', stderr: 'spawn UNKNOWN' }, /failed \(spawn UNKNOWN\)/],
    [{ code: 3, stdout: '', stderr: 'Command failed: /x/claude --version' }, /failed \(exit 3\)/],
    [{ code: -1, stdout: '', stderr: 'Segmentation fault', signal: 'SIGSEGV' }, /failed \(Segmentation fault\)/],
  ] as const) {
    let tries = 0;
    const res = await runClaudeSmoke({ claudeExecutable: '/x/claude', runVersion: async () => (tries++, { ...r }), queryFn: okQuery });
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', want);
    assert.equal(tries, 1, r.stderr);
  }
});

test('w11146: a real program that is slow the first time passes; one that is missing fails', async () => {
  const dir = tmpDir('w11146-smoke-');
  // The real run() and its real time limit, on Node standing in for the program.
  const js = path.join(dir, 'slow.mjs');
  fs.writeFileSync(js, `import fs from 'node:fs'; const f = ${JSON.stringify(path.join(dir, 'ran'))}; if (!fs.existsSync(f)) { fs.writeFileSync(f, ''); setTimeout(() => {}, 60_000); } else console.log('2.1.358 (Claude Code)');`);
  const res = await runClaudeSmoke({ claudeExecutable: process.execPath, versionTriesMs: [3_000, 30_000], runVersion: (c, _a, o) => run(c, [js], o), queryFn: okQuery });
  assert.equal(res.error, undefined);
  assert.equal(res.cliVersion, '2.1.358');
  const gone = await runClaudeSmoke({ claudeExecutable: path.join(dir, 'no-such-claude'), queryFn: okQuery });
  assert.equal(gone.ok, false);
  assert.match(gone.error ?? '', /claude --version failed \(.*ENOENT/);
});

test('w11146: a session that does not answer in time is tried once more with more time; an answer or its own end is the verdict', async () => {
  const init = { type: 'system', subtype: 'init', model: 'claude-sonnet-5-6' } as unknown as SDKMessage;
  const done = { type: 'result', subtype: 'success', is_error: false, result: 'OK' } as unknown as SDKMessage;
  // One session: its messages, then either its end or silence until it is stopped (which throws, or just ends the stream).
  const go = async (sessions: { msgs: SDKMessage[]; hang?: 'throws' | 'ends'; error?: string }[]) => {
    let n = 0;
    const queryFn: SmokeQueryFn = ({ options }) => {
      const s = sessions[Math.min(n++, sessions.length - 1)];
      return {
        async *[Symbol.asyncIterator]() {
          yield* s.msgs;
          if (s.error) throw new Error(s.error);
          if (!s.hang) return;
          const sig = options!.abortController!.signal;
          const hold = setTimeout(() => {}, 60_000);
          await new Promise<void>((r) => (sig.aborted ? r() : sig.addEventListener('abort', () => r(), { once: true })));
          clearTimeout(hold);
          if (s.hang === 'throws') throw new Error('aborted');
        },
      } as unknown as Query;
    };
    const res = await runClaudeSmoke({ claudeExecutable: '/x/claude', runVersion: async () => ({ code: 0, stdout: '2.1.358 (Claude Code)', stderr: '' }), queryFn, timeoutMs: 30 });
    return { res, n };
  };
  // BEAST 2026-12-24 22:03Z: started, named its model, no answer in time.
  for (const hang of ['throws', 'ends'] as const) {
    const slow = await go([{ msgs: [init], hang }, { msgs: [init, done] }]);
    assert.equal(slow.res.ok, true, slow.res.error ?? '');
    assert.equal(slow.res.modelId, 'claude-sonnet-5-6');
    assert.equal(slow.n, 2);
    const dead = await go([{ msgs: [init], hang }]);
    assert.equal(dead.res.ok, false, 'a session that never answers fails');
    assert.match(dead.res.error ?? '', /^smoke session timed out after 0 s, then after 0 s \(it had started, no answer came\)$/);
    assert.equal(dead.n, 2, 'bounded');
  }
  assert.match((await go([{ msgs: [], hang: 'throws' }])).res.error ?? '', /it never started/);
  const refused = await go([{ msgs: [init, { type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key' } as unknown as SDKMessage] }]);
  assert.deepEqual([refused.res.ok, refused.res.error, refused.n], [false, 'Invalid API key', 1]);
  const crashed = await go([{ msgs: [], error: 'process exited with code 1' }]);
  assert.deepEqual([crashed.res.ok, crashed.res.error, crashed.n], [false, 'process exited with code 1', 1]);
});

test('w11146: who waits for a smoke check allows for every try of the version and of the session', () => {
  assert.equal(claudeSmokeBudgetMs(70_000), 30_000 + 60_000 + 70_000 + 140_000);
});
