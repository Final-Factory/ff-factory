import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Vault,
  newKeyText,
  valueProblem,
  eligible,
  type KeySource,
} from "./vault.ts";
import {
  AgyAccounts,
  AgySignIn,
  agyEnv,
  collectBundle,
  maskSecrets,
  probeAnswers,
  readPrintJson,
  restoreBundle,
  signInLink,
} from "./agyAccounts.ts";

/** Antigravity CLI sign-ins in the vault (w8013, docs/vault.md section 16). A fake agy plays Google's CLI; fake tokens are built at run time. */

const TOKEN = ["ya29", "a0".repeat(30)].join(".");
const REFRESH = ["1/", "/0g", "x".repeat(40)].join("");

function setup(t: { after: (fn: () => void) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ffsb-agy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, "vault.key");
  fs.writeFileSync(keyFile, newKeyText(), { mode: 0o600 });
  const v = new Vault({
    file: path.join(dir, "vault.json"),
    key: (): KeySource => ({ file: keyFile }),
  });
  return { dir, v };
}

/** A fake agy: the sign-in menu, an OSC 8 link, a code read back, two files written; `usage` and `-p` answers. */
function fakeAgy(
  dir: string,
  opts: { usageFails?: boolean; refresh?: boolean } = {},
) {
  const f = path.join(dir, "agy");
  const link =
    "https://accounts.google.com/o/oauth2/auth?access_type=offline&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abc_DEF-1";
  fs.writeFileSync(
    f,
    `#!/bin/sh
case "$1" in
usage)
  ${
    opts.usageFails
      ? 'echo "Error: Please sign in to view account usage."; exit 1'
      : `test -s "$HOME/.gemini/antigravity-cli/antigravity-oauth-token" || { echo "Error: Please sign in"; exit 1; }
  echo "Signed in as ben@example.com (Google AI Pro)"; echo "Gemini 4 Neon: 3% used, resets in 4h 2m"`
  }
  ${opts.refresh ? `printf '{"access_token":"%s","refresh_token":"%s","n":2}' "${TOKEN}b" "${REFRESH}" > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"` : ""}
  exit 0;;
-p) test "$AGY_CLI_FORCE_FILE_TOKEN_STORAGE" = 1 || exit 3; test -z "$FF_SECRET" || exit 4
  echo '{"model":"gemini-4-neon","result":"ok"}'; exit 0;;
esac
printf 'Welcome to the Antigravity CLI.\\nSelect login method:\\n> 1. Google OAuth\\n'
read choice
printf 'Open the URL below in your browser:\\n\\033]8;id=x;%s\\007%s\\033]8;;\\007\\nauthorization code...\\n' '${link}' '${link.slice(0, 50)}'
read code
test "$code" = "4/0AbCdEfGhIj" || { echo "invalid code"; exit 1; }
mkdir -p "$HOME/.gemini/antigravity-cli" "$HOME/.config/antigravity"
printf '{"access_token":"%s","refresh_token":"%s"}' "${TOKEN}" "${REFRESH}" > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
printf 'user' > "$HOME/.config/antigravity/credential-user-scope"
printf 'signed in\\n'
sleep 30
`,
    { mode: 0o755 },
  );
  return { agy: f, link };
}

test("agy: the vault takes a sign-in bundle as kind antigravity, and refuses anything else; no run is given one", (t) => {
  const { v } = setup(t);
  const ok = JSON.stringify({
    v: 1,
    files: {
      ".gemini/antigravity-cli/antigravity-oauth-token":
        Buffer.from('{"a":1}').toString("base64"),
    },
  });
  assert.equal(valueProblem("antigravity", ok), undefined);
  for (const bad of [
    "x",
    '{"v":1,"files":{}}',
    JSON.stringify({ v: 1, files: { "../etc/passwd": "AA==" } }),
    JSON.stringify({ v: 1, files: { ".gemini/../x": "AA==" } }),
    JSON.stringify({ v: 1, files: { ".ssh/id_rsa": "AA==" } }),
  ]) {
    assert.match(
      valueProblem("antigravity", bad) ?? "",
      /not an Antigravity CLI sign-in/,
      bad,
    );
  }
  const e = v.add({
    name: "agy-ben",
    kind: "antigravity",
    value: ok,
    owner: "ben",
    email: "ben@example.com",
    share: "anyone",
    roles: ["workers", "standing"],
    machines: ["*"],
  });
  assert.ok(
    !JSON.stringify(v.list()).includes("antigravity-oauth-token"),
    "the value never lists",
  );
  assert.notEqual(e.last4, ok.slice(-4), "last4 is a digest, not the value");
  for (const role of [
    "workers",
    "standing",
    "releases",
    "ops",
    "orchestrator",
  ] as const) {
    const run = { machineId: "m5", role, userId: "ben" };
    assert.equal(eligible(v.list()[0], run), false, role);
    assert.ok(
      !JSON.stringify(v.forRun(run, { claude: true })).includes(ok),
      role,
    );
  }
});

test("agy: helpers find the link, answer the terminal probes, mask tokens and read -p json", () => {
  const link = "https://accounts.google.com/o/oauth2/auth?a=1&state=xyz";
  assert.equal(
    signInLink(`junk\x1b]8;id=q;${link}\x07visible\x1b]8;;\x07`),
    link,
  );
  assert.equal(signInLink("no link here"), undefined);
  assert.equal(probeAnswers("\x1b[>c"), "\x1b[>1;10;0c");
  assert.equal(probeAnswers("\x1b[6n"), "\x1b[1;1R");
  const masked = maskSecrets(`a ${TOKEN} b ${REFRESH} c 4/0AbCdEfGhIjKlMn`);
  assert.ok(
    !masked.includes(TOKEN) &&
      !masked.includes(REFRESH) &&
      !masked.includes("4/0AbCdEfGhIjKlMn"),
    masked,
  );
  assert.deepEqual(readPrintJson('{"model":"gemini-4-neon","result":"ok"}'), {
    model: "gemini-4-neon",
    reply: "ok",
  });
  assert.deepEqual(readPrintJson("ok"), { reply: "ok" });
  const env = agyEnv("/h");
  assert.equal(env.HOME, "/h");
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  assert.ok(
    !Object.keys(env).some((k) => /SECRET|TOKEN$|KEY$/.test(k)),
    "none of the portal environment",
  );
});

test("agy: collect and restore keep only the sign-in files, under their home", (t) => {
  const { dir } = setup(t);
  const a = path.join(dir, "a");
  fs.mkdirSync(path.join(a, ".gemini/antigravity-cli/log"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(a, ".config/antigravity"), { recursive: true });
  fs.writeFileSync(
    path.join(a, ".gemini/antigravity-cli/antigravity-oauth-token"),
    "T",
  );
  fs.writeFileSync(
    path.join(a, ".config/antigravity/credential-user-scope"),
    "S",
  );
  fs.writeFileSync(
    path.join(a, ".gemini/antigravity-cli/installation_id"),
    "I",
  );
  fs.writeFileSync(path.join(a, ".gemini/antigravity-cli/log/token.log"), "L");
  const b = collectBundle(a)!;
  assert.deepEqual(Object.keys(JSON.parse(b).files), [
    ".config/antigravity/credential-user-scope",
    ".gemini/antigravity-cli/antigravity-oauth-token",
  ]);
  const h2 = path.join(dir, "b");
  fs.mkdirSync(h2);
  restoreBundle(h2, b);
  assert.equal(
    fs.readFileSync(
      path.join(h2, ".gemini/antigravity-cli/antigravity-oauth-token"),
      "utf8",
    ),
    "T",
  );
  assert.equal(
    fs.statSync(
      path.join(h2, ".gemini/antigravity-cli/antigravity-oauth-token"),
    ).mode & 0o777,
    0o600,
  );
  assert.equal(collectBundle(path.join(dir, "none")), undefined);
});

test("agy: a sign-in on the vault page gives the link, takes the code, seals the files and checks the account", async (t) => {
  const { dir, v } = setup(t);
  const { agy, link } = fakeAgy(dir);
  const logs: string[] = [];
  const deps = {
    dataDir: path.join(dir, "data"),
    vault: () => v,
    agyPath: agy,
    log: (l: string) => logs.push(l),
  };
  fs.mkdirSync(deps.dataDir);
  const accounts = new AgyAccounts(deps);
  const s = new AgySignIn(accounts, deps);
  t.after(() => s.cancel());
  const view = await s.start("agy-ben", "ben");
  assert.equal(view.state, "link", view.error ?? "");
  assert.equal(view.url, link);
  await assert.rejects(s.start("agy-other", "ben"), /already in progress/);
  await assert.rejects(
    s.code(view.id, "not a code!"),
    /does not look like the code/,
  );
  const got = await s.code(view.id, "4/0AbCdEfGhIj");
  assert.equal(got.view.state, "done", got.view.error ?? "");
  assert.equal(got.view.url, undefined);
  const [e] = v.list();
  assert.equal(e.kind, "antigravity");
  assert.equal(e.owner, "ben");
  const files = JSON.parse(v.agySignIns()[0].token).files;
  assert.deepEqual(Object.keys(files).sort(), [
    ".config/antigravity/credential-user-scope",
    ".gemini/antigravity-cli/antigravity-oauth-token",
  ]);
  assert.equal(got.health?.ok, true, got.health?.error ?? "");
  assert.equal(got.health?.model, "gemini-4-neon");
  assert.equal(got.health?.reply, "ok");
  assert.equal(
    v.list()[0].email,
    "ben@example.com",
    "the email agy usage names is kept",
  );
  assert.match(
    accounts.statusLines()[0],
    /agy-ben \(ben, ben@example\.com\): checked at .*gemini-4-neon answered "ok".*3% used.*no run uses it yet/,
  );
  for (const text of [
    JSON.stringify(accounts.list()),
    JSON.stringify(s.view()),
    logs.join("\n"),
    accounts.statusLines().join("\n"),
  ]) {
    assert.ok(
      !text.includes(TOKEN) &&
        !text.includes(REFRESH) &&
        !text.includes("4/0AbCdEfGhIj"),
      text,
    );
  }
  assert.deepEqual(
    fs.readdirSync(path.join(deps.dataDir, "agy-home")),
    [],
    "every private home is removed",
  );
});

test("agy: a wrong code fails the sign-in and stores nothing", async (t) => {
  const { dir, v } = setup(t);
  const { agy } = fakeAgy(dir);
  const deps = {
    dataDir: path.join(dir, "data"),
    vault: () => v,
    agyPath: agy,
  };
  fs.mkdirSync(deps.dataDir);
  const s = new AgySignIn(new AgyAccounts(deps), deps);
  t.after(() => s.cancel());
  const view = await s.start("agy-ben", "ben");
  const got = await s.code(view.id, "4/0WrongCode1");
  assert.equal(got.view.state, "failed");
  assert.match(got.view.error ?? "", /invalid code|agy stopped|did not finish/);
  assert.deepEqual(v.list(), []);
  assert.deepEqual(fs.readdirSync(path.join(deps.dataDir, "agy-home")), []);
});

test("agy: the daily check takes refreshed files into the vault, and a signed-out sign-in is a warning", async (t) => {
  const { dir, v } = setup(t);
  const bundle = JSON.stringify({
    v: 1,
    files: {
      ".gemini/antigravity-cli/antigravity-oauth-token":
        Buffer.from('{"n":1}').toString("base64"),
    },
  });
  v.add({
    name: "agy-ben",
    kind: "antigravity",
    value: bundle,
    owner: "ben",
    share: "owner",
  });
  const { agy } = fakeAgy(dir, { refresh: true });
  let now = Date.parse("2026-12-05T00:00:00Z");
  const deps = {
    dataDir: path.join(dir, "data"),
    vault: () => v,
    agyPath: agy,
    now: () => now,
  };
  fs.mkdirSync(deps.dataDir);
  const a = new AgyAccounts(deps);
  await a.tick();
  const [h] = a.list();
  assert.equal(h.ok, true, h.error ?? "");
  assert.equal(h.refreshed, true);
  assert.notEqual(
    v.agySignIns()[0].token,
    bundle,
    "the vault holds the refreshed files",
  );
  assert.ok(
    Buffer.from(
      JSON.parse(v.agySignIns()[0].token).files[
        ".gemini/antigravity-cli/antigravity-oauth-token"
      ],
      "base64",
    )
      .toString()
      .includes('"n":2'),
  );
  const calls = h.checkedAt;
  now += 60_000;
  await a.tick();
  assert.equal(a.list()[0].checkedAt, calls, "not again within a day");
  const out = fakeAgy(dir, { usageFails: true });
  const b = new AgyAccounts({ ...deps, agyPath: out.agy });
  await b.tick();
  assert.equal(b.list()[0].ok, false);
  assert.match(
    b.statusLines()[0],
    /^WARNING: Antigravity CLI sign-in \(w8013\): agy-ben \(ben, ben@example\.com\): the check at .* failed: agy usage: .*sign in/,
  );
  v.remove("agy-ben");
  await b.tick();
  assert.deepEqual(b.statusLines(), []);
});
