import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Query, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  CLAUDE_SMOKE_MODEL_DEFAULT,
  installedSdkVersion,
  parseClaudeVersion,
  resolveSdkBinary,
  runClaudeSmoke,
  type SmokeQueryFn,
} from './claudeSmoke.ts';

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
