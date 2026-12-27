import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { checkOpsShell, OPS_PATHS, opsSpawner } from './opsWorker.ts';
import { checkStandingShell, scanShell } from './standingGuard.ts';
import { agentProviderFor, checkProviderConfig } from './config.ts';
import { poolRunEnv, runsOnAgy } from './secrets.ts';
import { agyQuery, isFencedSpawner, isOpsSpawner, markOpsSpawner } from './agyQuery.ts';
import { Vault, newKeyText, type VaultContext } from './vault.ts';
import { removeTmp, tmpDir } from './testTmp.ts';

const read = { platform: 'linux' as const, home: OPS_PATHS.home, cwd: OPS_PATHS.scratch, fsx: { realpath: () => undefined } };
const shell = (cmd: string) => checkOpsShell(cmd, read);

test('w10806: checkOpsShell allows quoted heredocs piped to ssh while refusing local git, unquoted $(...) and local shell heredocs', () => {
  // Quoted PowerShell heredoc piped to ssh: git, $(), and backticks inside the remote script are not local VM commands.
  assert.equal(
    shell("ssh beast 'powershell -NoProfile -Command -' <<'EOF'\ngit status\nEOF"),
    undefined,
    'simple quoted ssh heredoc with git status',
  );
  assert.equal(
    shell("ssh beast 'powershell -NoProfile -Command -' <<'EOF'\n$d = $(Get-Date)\nWrite-Host \"line1`nline2\"\ngit -C F:\\ffw status\nEOF"),
    undefined,
    'quoted ssh heredoc with PowerShell $(), backticks, and git',
  );
  assert.equal(
    shell("ssh beast 'powershell -NoProfile -Command -' <<-'EOF'\n\tgit status\n\tEOF"),
    undefined,
    'tab-stripped quoted ssh heredoc',
  );
  assert.equal(
    shell("ssh beast 'powershell -NoProfile -Command -' <<'EOF' | head -n 20\ngit status\nEOF"),
    undefined,
    'quoted ssh heredoc piped into allowed local utility',
  );

  // Local git alone or after a quoted heredoc is still refused.
  assert.match(shell('git status') ?? '', /no git here/);
  assert.match(
    shell("ssh beast 'powershell -NoProfile -Command -' <<'EOF'\ngit status\nEOF\ngit status") ?? '',
    /no git here/,
    'local git after heredoc terminator is still scanned and refused',
  );

  // Unquoted $(...) or backticks on the command line or inside an unquoted heredoc are still refused.
  assert.match(
    shell("ssh beast 'powershell -NoProfile -Command -' <<EOF\n$(whoami)\nEOF") ?? '',
    /command substitution/,
    'unquoted heredoc with $(...) is refused',
  );
  assert.match(
    shell("ssh beast 'powershell -NoProfile -Command -' <<EOF\n`whoami`\nEOF") ?? '',
    /command substitution/,
    'unquoted heredoc with backtick substitution is refused',
  );
  assert.match(
    shell("ssh beast \"echo $(whoami)\" <<'EOF'\ngit status\nEOF") ?? '',
    /command substitution/,
    'unquoted local $(...) on command line is still refused',
  );

  // Unterminated heredoc is refused.
  assert.match(
    shell("ssh beast 'powershell -NoProfile -Command -' <<'EOF'\ngit status") ?? '',
    /unterminated heredoc/,
  );

  // Local shell fed a heredoc still checks the body locally.
  assert.match(
    shell("bash <<'EOF'\ngit status\nEOF") ?? '',
    /no git here/,
    'local bash heredoc still checks denied commands',
  );
});

test('w10806: scanShell keeps heredocs refused for standing agents while not tokenizing quoted bodies', () => {
  const s = scanShell("ssh beast 'cat' <<'EOF'\ngit status\n$(whoami)\nEOF");
  assert.deepEqual(s.commands, [['ssh', 'beast', 'cat']]);
  assert.equal(s.heredocs.length, 1);
  assert.equal(s.heredocs[0].quoted, true);
  assert.equal(s.heredocs[0].body, 'git status\n$(whoami)');
  assert.ok(s.problems.some((p) => p.includes('heredoc')));
  assert.ok(!s.problems.some((p) => p.includes('substitution')));

  const why = checkStandingShell("cat <<'EOF'\nhello\nEOF", { groups: ['shell_read'], folder: '/tmp/s', offLimits: [] });
  assert.match(why ?? '', /heredoc/);
});

test('w10806: ops-worker: the pool env never hands it an agy of its own, and a spawner without the sandbox one is refused', async (t) => {
  // w11734: ops may be on agy, by its own route (Agents.opsRun, opsAgyEnv), only inside the fff-ops sandbox.
  assert.doesNotThrow(() => checkProviderConfig({ agentProvider: { ops: 'agy' } }));
  assert.doesNotThrow(() => checkProviderConfig({ agentProvider: { ops: 'claude', workers: 'agy' } }));
  assert.doesNotThrow(() => checkProviderConfig({ agentProvider: 'agy' }));
  assert.equal(agentProviderFor({ agentProvider: 'agy' }, 'ops'), 'agy');
  assert.equal(agentProviderFor({ agentProvider: { ops: 'claude', workers: 'agy' } }, 'ops'), 'claude');

  // runsOnAgy and poolRunEnv keep ops on Claude even when providerOf returns 'agy'.
  const dir = tmpDir('ffsb-w10806-ops-');
  t.after(() => removeTmp(dir));
  const keyFile = path.join(dir, 'vault.key');
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const vault = new Vault({ file: path.join(dir, 'vault.json'), key: () => ({ file: keyFile }) });
  const B1 = 'sk-ant-oat01-ben-1-' + 'a'.repeat(50);
  const BUNDLE = JSON.stringify({ v: 1, files: { '.gemini/antigravity-cli/oauth_token.json': Buffer.from('{}').toString('base64') } });
  vault.add({ name: 'vault-ben-1', kind: 'claude', owner: 'ben', value: B1, share: 'owner' });
  vault.add({ name: 'agy-ben', kind: 'antigravity', owner: 'ben', value: BUNDLE, share: 'owner' });

  const ctx: VaultContext = {
    vault,
    providerOf: () => 'agy',
    agyPath: () => '/opt/agy',
  };
  assert.equal(runsOnAgy('ops', ctx), false);
  const env = poolRunEnv({ role: 'ops', personId: 'ben', sessionId: 'ops-worker' }, ctx);
  assert.equal(env.env.CLAUDE_CODE_OAUTH_TOKEN, B1);
  assert.equal(env.env.FF_AGY_BUNDLE, undefined);

  // Defense in depth: opsSpawner is marked, and agyQuery refuses a marked spawner that has no sandboxed agy.
  assert.equal(isOpsSpawner(opsSpawner('/nonexistent/ops.sock')), true);
  const sp = markOpsSpawner(() => assert.fail('nothing may start'));
  assert.equal(isOpsSpawner(sp), true);
  assert.equal(isFencedSpawner(sp), false);
  const q = agyQuery()({
    prompt: (async function* () {})(),
    options: {
      cwd: dir,
      env: { FF_AGY_BUNDLE: BUNDLE, FF_AGY_HOME: path.join(dir, 'agy-home') },
      spawnClaudeCodeProcess: sp,
    },
  });
  await assert.rejects(
    async () => {
      for await (const _ of q) {
        // should reject before yielding
      }
    },
    /agyQuery refuses to run ops-worker/,
  );
});
