import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { PINNED_AGY } from "./uvGhPin.ts";
import {
  Vault,
  newKeyText,
  valueProblem,
  eligible,
  type KeySource,
} from "./vault.ts";
import {
  AgyAccounts,
  AgyRunner,
  AgySignIn,
  agyEnv,
  codeFromPaste,
  collectBundle,
  maskSecrets,
  probeAnswers,
  parseAgyUsage,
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
  echo "Signed in as ben@example.com (Google AI Pro)"; echo "Gemini Models Weekly Limit Remaining 83% 2026-12-17T05:36:48Z"; echo "Gemini Models Five Hour Limit Remaining 97% 2026-12-11T23:13:26Z"; echo "Claude and GPT models Weekly Limit Remaining 100%"`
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

test("agy: collect and restore keep only the sign-in files, under their home", async (t) => {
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
  await restoreBundle(h2, b);
  assert.equal(
    fs.readFileSync(
      path.join(h2, ".gemini/antigravity-cli/antigravity-oauth-token"),
      "utf8",
    ),
    "T",
  );
  // Windows has no POSIX modes: a file reads back 0o666 whatever it was written with (w8914: the nightly whole-suite run).
  if (process.platform !== "win32")
    assert.equal(
      fs.statSync(
        path.join(h2, ".gemini/antigravity-cli/antigravity-oauth-token"),
      ).mode & 0o777,
      0o600,
    );
  assert.equal(collectBundle(path.join(dir, "none")), undefined);
});

test("agy: a sign-in on the vault page gives the link, takes the code, seals the files and checks the account", { skip: process.platform === "win32" && "fakeAgy is a sh script; the Windows sign-in has its own test (w8912)" }, async (t) => {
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
    /agy-ben \(ben, ben@example\.com\): checked at .*gemini-4-neon answered "ok".*Gemini Models Five Hour Limit Remaining 97%/,
  );
  const fp = v.list()[0].fingerprint;
  const [plan] = accounts.plans([
    { id: "s-live", source: `agy:${fp}`, live: true },
    { id: "s-old", source: `agy:${fp}`, live: false },
    { id: "s-claude", source: `token:${fp}`, live: true },
    { id: "s-other", source: "agy:000000000000", live: true },
  ]);
  assert.deepEqual(
    { name: plan.name, owner: plan.owner, ok: plan.ok, sessionIds: plan.sessionIds, live: plan.live },
    { name: "agy-ben", owner: "ben", ok: true, sessionIds: ["s-live", "s-old"], live: 1 },
    "w9018: the agents on a sign-in are the sessions whose process started on its bundle",
  );
  assert.deepEqual(plan.quota?.map((g) => [g.group, g.fiveHour?.percent, g.weekly?.percent]), [
    ["Gemini Models", 3, 17],
    ["Claude and GPT models", undefined, 0],
  ]);
  assert.equal("email" in plan, false, "w9018: the usage sheet never gets the Google account's email");
  for (const text of [
    JSON.stringify(accounts.plans([])),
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

test("agy: on a Windows portal the sign-in runs `agy acp --login` on pipes, with a Windows env, and ends the code with a line end (w8912)", async (t) => {
  const { dir, v } = setup(t);
  // A fake Windows agy in node: `acp --login` prints the link as plain text (as agy 1.5.23 does on Windows, measured), reads
  // one line ending in "\n", and writes the token under USERPROFILE; `usage` and `-p` answer the account check.
  const fake = path.join(dir, "fake-agy.mjs");
  const link =
    "https://accounts.google.com/o/oauth2/auth?access_type=offline&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=win_1";
  fs.writeFileSync(
    fake,
    `import fs from "node:fs"; import path from "node:path";
const a = process.argv.slice(2); const home = process.env.USERPROFILE;
const tok = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
if (a[0] === "usage") { if (!fs.existsSync(tok)) { console.log("Error: Please sign in"); process.exit(1); } console.log("Signed in as ben@example.com (Google AI Pro)"); process.exit(0); }
if (a[0] === "-p") { console.log('{"model":"gemini-4-neon","result":"ok"}'); process.exit(0); }
if (a.join(" ") !== "acp --login" || !process.env.SystemRoot || process.env.HOME !== home || process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1") { console.log("bad start " + a.join(" ")); process.exit(2); }
process.stdout.write("Open this link in a browser to log in with Google:\\n\\n  ${link}\\n\\nThen paste the authorization code, or the full URL of the page you land on, and press Enter:\\n");
let buf = "";
process.stdin.on("data", (b) => { buf += b; const i = buf.indexOf("\\n"); if (i < 0) return;
  if (buf.slice(0, i).trim() !== "4/0AbCdEfGhIj") { console.log("invalid code"); process.exit(1); }
  fs.mkdirSync(path.dirname(tok), { recursive: true });
  fs.writeFileSync(tok, JSON.stringify({ access_token: ${JSON.stringify(TOKEN)}, refresh_token: ${JSON.stringify(REFRESH)} }));
  console.log("Logged in."); process.exit(0); });
`,
  );
  const started: { args: string[]; env: Record<string, string> }[] = [];
  const deps = {
    dataDir: path.join(dir, "data"),
    vault: () => v,
    agyPath: "C:\\ffw\\data\\tools\\agy-1.5.23\\bin\\agy.exe",
    platform: "win32" as const,
    spawn: (_c: string, args: string[], o: { cwd: string; env: Record<string, string> }) => {
      started.push({ args, env: o.env });
      return nodeSpawn(process.execPath, [fake, ...args], {
        cwd: o.cwd,
        env: { ...o.env, PATH: process.env.PATH ?? "" },
        stdio: "pipe",
      });
    },
  };
  fs.mkdirSync(deps.dataDir);
  const accounts = new AgyAccounts(deps);
  const s = new AgySignIn(accounts, deps);
  t.after(() => s.cancel());
  const view = await s.start("agy-ben", "ben");
  assert.equal(view.state, "link", view.error ?? "");
  assert.equal(view.url, link);
  assert.deepEqual(started[0].args, ["acp", "--login"]);
  const env = started[0].env;
  assert.equal(env.USERPROFILE, env.HOME, "agy finds its home through USERPROFILE on Windows");
  assert.match(env.PATH, /System32/);
  assert.ok(env.APPDATA.startsWith(env.HOME) && env.TEMP.startsWith(env.HOME), "nothing lands outside the private home");
  // The page takes the whole address of the page Google lands on, too (w8013): the portal hands agy only its code.
  const state = new URL(view.url!).searchParams.get("state");
  const got = await s.code(view.id, `https://antigravity.google/oauth-callback?code=4%2F0AbCdEfGhIj&state=${state}`);
  assert.equal(got.view.state, "done", got.view.error ?? "");
  assert.deepEqual(Object.keys(JSON.parse(v.agySignIns()[0].token).files), [
    ".gemini/antigravity-cli/antigravity-oauth-token",
  ]);
  assert.equal(got.health?.ok, true, got.health?.error ?? "");
});

test("agy: the env is POSIX's off Windows and Windows' on it", () => {
  const posix = agyEnv("/h", "linux");
  assert.equal(posix.HOME, "/h");
  assert.equal(posix.USERPROFILE, undefined);
  const win = agyEnv("C:\\h", "win32");
  assert.equal(win.USERPROFILE, "C:\\h");
  assert.ok(win.SystemRoot);
});

test("agy: a wrong code fails the sign-in and stores nothing", { skip: process.platform === "win32" && "fakeAgy is a sh script; the Windows sign-in has its own test (w8912)" }, async (t) => {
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

test("agy: the daily check takes refreshed files into the vault, and a signed-out sign-in is a warning", { skip: process.platform === "win32" && "fakeAgy is a sh script; the Windows sign-in has its own test (w8912)" }, async (t) => {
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

test("agy: a pasted code, or the whole address Google lands on, gives agy the code; another sign-in's address is refused (w8013)", () => {
  const link = "https://accounts.google.com/o/oauth2/auth?client_id=x&state=abc123";
  assert.equal(codeFromPaste("  4/0AbCdEfGhIj \n", link), "4/0AbCdEfGhIj");
  assert.equal(codeFromPaste("https://antigravity.google/oauth-callback?code=4%2F0AbCdEfGhIj&state=abc123&scope=x", link), "4/0AbCdEfGhIj");
  assert.equal(codeFromPaste("https://antigravity.google/oauth-callback?code=4%2F0AbCdEfGhIj", link), "4/0AbCdEfGhIj");
  assert.throws(() => codeFromPaste("https://antigravity.google/oauth-callback?code=4%2F0X&state=other", link), /another sign-in/);
  assert.throws(() => codeFromPaste("https://antigravity.google/oauth-callback?error=access_denied", link), /no code/);
});

test("w8912: a portal with no data/tools folder yet downloads its pinned agy (the Wingman cell: ENOENT at mkdtemp)", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dl-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const src = path.join(tmp, "src");
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, "antigravity"), "#!/bin/sh" + String.fromCharCode(10));
  const r = spawnSync("tar", ["-czf", "../agy.tgz", "antigravity"], { cwd: src });
  assert.equal(r.status, 0, String(r.stderr));
  const buf = fs.readFileSync(path.join(tmp, "agy.tgz"));
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const pinned = { ...PINNED_AGY, version: "9.9.9", base: "https://example.invalid", assets: { [`linux-${process.arch}`]: { file: "agy.tgz", sha256 } } } as unknown as typeof PINNED_AGY;
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(dataDir);
  assert.equal(fs.existsSync(path.join(dataDir, "tools")), false);
  const runner = new AgyRunner({
    dataDir,
    vault: () => undefined,
    platform: "linux",
    pinned,
    fetch: async () => ({ ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) }),
  });
  const bin = await runner.agy();
  assert.equal(bin, path.join(dataDir, "tools", "agy-9.9.9", "bin", "agy"));
  assert.ok(fs.existsSync(bin));
  assert.deepEqual(fs.readdirSync(path.join(dataDir, "tools")), ["agy-9.9.9"], "no stage folder left behind");
});

test("w8912: two callers at once share one agy download (Wingman: the second rename failed with EPERM)", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-dl2-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const src = path.join(tmp, "src");
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, "antigravity"), "#!/bin/sh" + String.fromCharCode(10));
  const r = spawnSync("tar", ["-czf", "../agy.tgz", "antigravity"], { cwd: src });
  assert.equal(r.status, 0, String(r.stderr));
  const buf = fs.readFileSync(path.join(tmp, "agy.tgz"));
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  const pinned = { ...PINNED_AGY, version: "9.9.8", base: "https://example.invalid", assets: { [`linux-${process.arch}`]: { file: "agy.tgz", sha256 } } } as unknown as typeof PINNED_AGY;
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(dataDir);
  let fetches = 0;
  const runner = new AgyRunner({
    dataDir,
    vault: () => undefined,
    platform: "linux",
    pinned,
    fetch: async () => {
      fetches++;
      await new Promise((res) => setTimeout(res, 20));
      return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
    },
  });
  const [a, b] = await Promise.all([runner.agy(), runner.agy()]);
  assert.equal(a, b);
  assert.ok(fs.existsSync(a));
  assert.equal(fetches, 1, "one download, not two racing to rename");
  assert.deepEqual(fs.readdirSync(path.join(dataDir, "tools")), ["agy-9.9.8"]);
  assert.equal(await runner.agy(), a, "later calls find it on disk");
  assert.equal(fetches, 1);
});

test("w9018: agy usage's quota lines read as meters of the share used; lines without a window and a percent are no meter", () => {
  // as agy 1.5.23 printed them for agy-ben (the hub's daily check, 2026-12-11)
  assert.deepEqual(
    parseAgyUsage([
      "Signed in as ben@example.com (Google AI Pro)",
      "Gemini Models Weekly Limit Remaining 83% 2026-12-17T05:36:48Z",
      "Gemini Models Five Hour Limit Remaining 90% 2026-12-11T23:13:26Z",
      "Claude and GPT models Weekly Limit Remaining 100%",
      "Claude and GPT models Five Hour Limit Remaining 100%",
    ]),
    [
      {
        group: "Gemini Models",
        weekly: { label: "Gemini Models weekly", percent: 17, resetsAt: "2026-12-17T05:36:48.000Z" },
        fiveHour: { label: "Gemini Models 5-hour", percent: 10, resetsAt: "2026-12-11T23:13:26.000Z" },
      },
      {
        group: "Claude and GPT models",
        weekly: { label: "Claude and GPT models weekly", percent: 0 },
        fiveHour: { label: "Claude and GPT models 5-hour", percent: 0 },
      },
    ],
  );
  // a table with column bars, and a "used" share, read the same way
  assert.deepEqual(parseAgyUsage(["│ Gemini Models │ 5h limit │ 42.5% used │ 2026-12-11T23:13:26+00:00 │"]), [
    { group: "Gemini Models", fiveHour: { label: "Gemini Models 5-hour", percent: 42.5, resetsAt: "2026-12-11T23:13:26.000Z" } },
  ]);
  assert.deepEqual(parseAgyUsage(["Error: Please sign in to view account usage.", "Gemini 4 Neon: 3% used, resets in 4h 2m", "Weekly"]), []);
});

test("w9097: each check, a sign-in going and a Refresh mid-pass tell the portal (changed), and a forced tick during a pass runs after it", { skip: process.platform === "win32" && "fakeAgy is a sh script" }, async (t) => {
  const { dir, v } = setup(t);
  const bundle = JSON.stringify({ v: 1, files: { ".gemini/antigravity-cli/antigravity-oauth-token": Buffer.from('{"n":1}').toString("base64") } });
  v.add({ name: "agy-ben", kind: "antigravity", value: bundle, owner: "ben", share: "owner" });
  const { agy } = fakeAgy(dir);
  let now = Date.parse("2026-12-05T00:00:00Z");
  let pushes = 0;
  const deps = { dataDir: path.join(dir, "data"), vault: () => v, agyPath: agy, now: () => now, changed: () => pushes++ };
  fs.mkdirSync(deps.dataDir);
  const a = new AgyAccounts(deps);
  const plan = () => a.plans([])[0];
  assert.equal(plan().checkedAt, 0, "listed before its first check: not checked yet");
  await a.tick();
  await new Promise((r) => setImmediate(r));
  assert.ok(pushes >= 1, "the startup check's end is pushed");
  assert.equal(plan().ok, true);
  assert.equal(plan().quota?.[0]?.weekly?.percent, 17);
  const first = plan().checkedAt;

  // Refresh usage while the daily pass runs: the forced pass runs after it, and both callers wait for it.
  // Refresh usage while a pass is checking: one more pass after it, and the caller waits for that one.
  const check = a.check.bind(a);
  let checks = 0;
  let second: Promise<void> | undefined;
  a.check = (...args) => {
    checks++;
    second ??= a.tick(true);
    return check(...args);
  };
  const running = a.tick(true);
  await running;
  assert.equal(second, running, "one promise: the pass that covers both calls");
  assert.equal(checks, 2, "the Refresh asked mid-check ran a check of its own after it");
  assert.ok(plan().checkedAt >= first);
  pushes = 0;
  v.remove("agy-ben");
  await a.tick();
  await new Promise((r) => setImmediate(r));
  assert.equal(a.plans([]).length, 0);
  assert.equal(pushes, 1, "a sign-in that went is pushed once (the notices of one step are one)");
});
