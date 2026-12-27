/**
 * w11642: the deploy scripts' GitHub steps (server/githubStep.ts and github_step in deploy/vm/guest/lib.sh): the vault token
 * first, then the login the computer has, each said in the log and the token in none of it. The step here is git's own
 * credential machinery for https://github.com with no network: ask the helpers for a login, take one, then approve or reject
 * it, as git does on GitHub's answer.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type TestContext, test } from 'node:test';
import { answerText, deployToken } from './deployToken.ts';
import { type StepToken, githubStepSync, parseAnswer, readToken } from './githubStep.ts';
import { Vault, newKeyText } from './vault.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const VAULT_TOKEN = `ghp_${'V'.repeat(32)}vlt1`;
const OWN_TOKEN = `ghp_${'O'.repeat(32)}own1`;
const noBash = process.platform === 'win32' && !process.env.FFF_VM_TESTS_ON_WINDOWS ? "lib.sh is the Linux VM's" : false;

// argv or TAKES: what "GitHub" takes ("" = the repository is public, so git asks for no login).
const FAKE_GITHUB = `
import { spawnSync } from 'node:child_process';
const takes = process.argv[2] ?? process.env.TAKES;
if (!takes) process.exit(process.env.FAIL ? 1 : 0);
const git = (verb, input) => spawnSync('git', ['credential', verb], { input, encoding: 'utf8' });
const url = 'protocol=https\\nhost=github.com\\n';
const got = git('fill', url + '\\n');
if (got.status !== 0) { console.error('could not read Username'); process.exit(128); }
const ok = got.stdout.includes('password=' + takes + '\\n');
git(ok ? 'approve' : 'reject', got.stdout + '\\n');
process.exit(ok ? 0 : 128);
`;

interface Fix {
  dir: string;
  config: string;
  key: string;
  fake: string;
  env: Record<string, string | undefined>;
  add(value?: string, owner?: string): void;
}

/** A portal's folders (config, key, vault made by `add`) and a computer with its own GitHub login. */
function fixture(t: TestContext): Fix {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ghstep-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // As in the VM: the config at <root>/config/config.json, the release at <root>/app/current.
  const [data, config, key, home] = [path.join(dir, 'data'), path.join(dir, 'config', 'config.json'), path.join(dir, 'vault.key'), path.join(dir, 'home')];
  for (const d of [data, path.dirname(config), home, path.join(dir, 'base')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(key, newKeyText(), { mode: 0o600 });
  fs.writeFileSync(config, JSON.stringify({ dataDir: data, sandboxRoot: path.join(dir, 'sandboxes'), repo: { url: 'https://github.com/x/y.git', basePath: path.join(dir, 'base') }, vault: { keyFile: key } }));
  fs.writeFileSync(path.join(home, '.gitconfig'), `[credential]\n\thelper = "!f() { test \\"$1\\" = get && echo username=own && echo password=${OWN_TOKEN}; }; f"\n`);
  const fake = path.join(dir, 'fakeGithub.mjs');
  fs.writeFileSync(fake, FAKE_GITHUB);
  // Without the runner's own login: a worker's session carries a credential helper in GIT_CONFIG_*.
  const rest = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|FF_GITHUB|FFSB_|FFF_|GH_|GITHUB_TOKEN$|CREDENTIALS_DIRECTORY$)/.test(k)));
  const env = { ...rest, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '' };
  const add = (value = VAULT_TOKEN, owner = 'lothsahn') =>
    void new Vault({ file: path.join(data, 'vault.json'), key: () => ({ file: key }) }).add({ name: `${owner}-github`, kind: 'github', value, owner, share: 'owner' });
  return { dir, config, key, fake, env, add };
}

/** Every file under the portal's folders and its text, to show that a read changed none. */
const files = (dir: string) => Object.fromEntries((fs.readdirSync(dir, { recursive: true, encoding: 'utf8' }) as string[]).sort().filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));

interface Ran { code: number; lines: string; all: string }

function runTs(f: Fix, takes: string, token: () => StepToken = () => readToken(f.config, f.env), extra: Record<string, string> = {}): Ran {
  const lines: string[] = [];
  let printed = '';
  const r = githubStepSync(
    { step: 'app: fetch', log: (l) => lines.push(l), token, env: { ...f.env, ...extra } },
    (env) => {
      const x = spawnSync(process.execPath, [f.fake, takes], { env: env as NodeJS.ProcessEnv, encoding: 'utf8' });
      printed += x.stdout + x.stderr;
      return x;
    },
    (x) => x.status === 0,
  );
  return { code: r.status ?? 1, lines: lines.join('\n'), all: lines.join('\n') + printed };
}

function runBash(f: Fix, takes: string, o: { release?: string; extra?: Record<string, string> } = {}): Ran {
  const script = `. "$FFF_LIB/lib.sh"; set -o errexit -o nounset -o pipefail; [ -z "\${TRACE:-}" ] || set -x; step() { "$@"; }; rc=0; github_step "app: fetch" step node "$FAKE" || rc=$?; echo "token here: \${GH_TOKEN:-none}, mark here: \${FF_GITHUB_MARK:-none}"; exit "$rc"`;
  const nodeDir = path.dirname(process.execPath);
  const r = spawnSync('bash', ['-c', script], {
    encoding: 'utf8',
    env: { ...f.env, ...o.extra, FFF_TEST_NOROOT: '1', FFF_LIB: path.join(ROOT, 'deploy/vm/guest'), FFF_PATH_PREFIX: nodeDir, PATH: `${nodeDir}${path.delimiter}${process.env.PATH}`, FFF_ROOT: f.dir, FFF_VAULT_KEY: f.key, CURRENT: o.release ?? ROOT, FAKE: f.fake, TAKES: takes },
  });
  assert.match(r.stdout, /token here: none, mark here: none/, `${r.stdout}${r.stderr}`);
  return { code: r.status ?? 1, lines: r.stderr.split('\n').filter((l) => l.includes('github login:')).map((l) => l.replace(/^.*?(?=github login:)/, '')).join('\n'), all: r.stdout + r.stderr };
}

const noSecret = (r: Ran) => {
  assert.doesNotMatch(r.all, new RegExp(`${VAULT_TOKEN}|${OWN_TOKEN}`));
  for (const l of r.lines.split('\n')) assert.match(l, /^github login: app: fetch: .* \(w11642\)$/);
};

for (const [name, run, skip] of [['githubStep', runTs, false], ['github_step (lib.sh)', runBash, noBash]] as const) {
  test(`${name}: token present: the step uses it, not the computer's own login`, { skip }, (t) => {
    const f = fixture(t);
    f.add();
    const before = files(f.dir);
    const r = run(f, VAULT_TOKEN);
    assert.equal(r.code, 0, r.all);
    assert.equal(r.lines, 'github login: app: fetch: vault token lothsahn-github …vlt1 (w11642)');
    noSecret(r);
    assert.deepEqual(files(f.dir), before, 'nothing of the portal changed');
  });

  test(`${name}: token missing: the reason, then the computer's own login`, { skip }, (t) => {
    const f = fixture(t);
    const cases: [string, () => void, RegExp][] = [
      ['no vault', () => {}, /first-time set-up: this portal has no vault yet/],
      ['somebody else\'s token only', () => f.add(VAULT_TOKEN, 'someone'), /no usable GitHub token for lothsahn/],
      ['the wrong key', () => fs.writeFileSync(f.key, newKeyText(), { mode: 0o600 }), /the vault is locked: its key is wrong/],
      ['no key', () => fs.rmSync(f.key), /the vault is locked: its key is unreadable/],
      ['a damaged vault', () => fs.writeFileSync(path.join(f.dir, 'data', 'vault.json'), '{"version":1,'), /the vault is damaged/],
      ['no config', () => fs.rmSync(f.config), /first-time set-up: no portal config at/],
    ];
    for (const [what, change, why] of cases) {
      change();
      const before = files(f.dir);
      const r = run(f, OWN_TOKEN);
      assert.equal(r.code, 0, `${what}: ${r.all}`);
      const [first, second, ...more] = r.lines.split('\n');
      assert.match(first!, /FALLBACK to this (computer|machine)'s own login: /, what);
      assert.match(first!, why, what);
      assert.match(second!, /fetch: this (computer|machine)'s own login \(w11642\)$/, what);
      assert.deepEqual(more, []);
      noSecret(r);
      assert.deepEqual(files(f.dir), before, `${what}: nothing of the portal changed`);
    }
  });

  test(`${name}: token refused by GitHub: said, then the computer's own login`, { skip }, (t) => {
    const f = fixture(t);
    f.add();
    const r = run(f, OWN_TOKEN);
    assert.equal(r.code, 0, r.all);
    assert.match(r.lines, /^github login: app: fetch: FALLBACK to this \w+'s own login: GitHub refused vault token lothsahn-github …vlt1 \(w11642\)\ngithub login: app: fetch: this \w+'s own login \(w11642\)$/);
    noSecret(r);
    const both = run(f, 'neither');
    assert.equal(both.code, 128);
    assert.match(both.lines, /failed with this \w+'s own login too \(w11642\)$/);
    noSecret(both);
  });

  test(`${name}: a public repository: no login is asked for, and the log says so`, { skip }, (t) => {
    const f = fixture(t);
    f.add();
    assert.match(run(f, '').lines, /^github login: app: fetch: no login asked for \(a public repository\); vault token lothsahn-github …vlt1 was ready \(w11642\)$/);
  });
}

test('githubStep: a vault reader that breaks, says nothing or hangs costs the token, not the step', (t) => {
  const f = fixture(t);
  const cli = (text: string) => {
    const p = path.join(f.dir, 'reader.mjs');
    fs.writeFileSync(p, text);
    return () => readToken(f.config, f.env, { cli: p, timeoutMs: 1500 });
  };
  for (const [text, why] of [["import './gone.ts';", /the vault reader failed \(exit 1\)/], ['', /the vault reader failed \(exit 0\)/], ['setInterval(() => {}, 1000);', /the vault did not answer in time/]] as const) {
    const r = runTs(f, OWN_TOKEN, cli(text));
    assert.equal(r.code, 0, r.all);
    assert.match(r.lines, why);
    assert.match(r.lines, /this computer's own login \(w11642\)$/);
  }
});

test('github_step: no release yet, one from before w11642, a broken one, and a script that is traced', { skip: noBash }, (t) => {
  const f = fixture(t);
  f.add();
  const broken = path.join(f.dir, 'broken');
  fs.mkdirSync(path.join(broken, 'server'), { recursive: true });
  fs.writeFileSync(path.join(broken, 'server', 'deployToken.ts'), "import './gone.ts';\n");
  for (const [release, why] of [[path.join(f.dir, 'none'), /no current release that can read the vault/], [broken, /the vault reader failed/]] as const) {
    const r = runBash(f, OWN_TOKEN, { release });
    assert.equal(r.code, 0, r.all);
    assert.match(r.lines, why);
  }
  const traced = runBash(f, VAULT_TOKEN, { extra: { TRACE: '1' } });
  assert.equal(traced.code, 0);
  noSecret(traced);
});

test("the git settings a caller already has stay, on both logins", (t) => {
  const f = fixture(t);
  f.add();
  const prior = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'kept' };
  const names: string[] = [];
  githubStepSync({ step: 's', log: () => {}, token: () => readToken(f.config, { ...f.env, ...prior }), env: { ...f.env, ...prior } }, (env) => names.push(spawnSync('git', ['config', 'user.name'], { env: env as NodeJS.ProcessEnv, encoding: 'utf8' }).stdout.trim()), () => false);
  assert.deepEqual(names, ['kept', 'kept']);
});

test('deployToken run by hand prints no token; its answer has one line per value', (t) => {
  const f = fixture(t);
  f.add();
  const r = spawnSync(process.execPath, [path.join(ROOT, 'server', 'deployToken.ts')], { env: { ...f.env, FFSB_CONFIG: f.config } as NodeJS.ProcessEnv, encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /file descriptor 3 only/);
  const was = process.env.FFSB_CONFIG;
  process.env.FFSB_CONFIG = f.config;
  t.after(() => void (was === undefined ? delete process.env.FFSB_CONFIG : (process.env.FFSB_CONFIG = was)));
  const token = deployToken({});
  assert.deepEqual(token, { token: VAULT_TOKEN, label: 'lothsahn-github …vlt1' });
  const a = parseAnswer(answerText(token, {}));
  assert.equal('env' in a && a.env.GH_TOKEN, VAULT_TOKEN);
  assert.equal('env' in a && a.env.GIT_CONFIG_COUNT, '2');
  assert.deepEqual(parseAnswer(answerText({ missing: 'two\nlines' })), { missing: 'two lines' });
});

test('githubStep on the command line runs the step and passes its exit code', (t) => {
  const f = fixture(t);
  f.add();
  const go = (takes: string) => spawnSync(process.execPath, [path.join(ROOT, 'server', 'githubStep.ts'), 'portal: git fetch', '--', process.execPath, f.fake, takes], { env: { ...f.env, FFSB_CONFIG: f.config } as NodeJS.ProcessEnv, encoding: 'utf8' });
  const ok = go(VAULT_TOKEN);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^github login: portal: git fetch: vault token lothsahn-github …vlt1 \(w11642\)/);
  assert.equal(go('neither').status, 128);
});
