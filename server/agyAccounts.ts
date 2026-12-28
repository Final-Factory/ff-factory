// Antigravity CLI sign-ins in the vault (w8013, docs/vault.md section 16). ben: "i want to use the antigravity cli, like we use
// claude code, not api".
//
// Google's Antigravity CLI (`agy`, pinned in server/uvGhPin.ts) signs in with a Google account through a browser link and a code
// the person pastes back (measured on m5 2026-12-05, agy 1.5.23: with SSH_CONNECTION set it prints an accounts.google.com link
// whose redirect is antigravity.google/oauth-callback, which shows the code). It keeps the sign-in in the OS keychain, or in
// files under its HOME when AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set (a name in the agy binary) or no keyring is reachable
// (agy's changelog). So the portal runs that sign-in itself in a private HOME, with file storage forced: the person opens the
// link and pastes the code on the vault page, the portal seals the files agy wrote as one `antigravity` vault entry
// (vault.ts agyBundleProblem) and deletes the HOME. Neither the code nor the files pass through a chat, a log or config.json.
//
// A run on agy gets its person's entry (server/secrets.ts, vault.ts agyFor). AgyAccounts checks each as often as the Claude
// accounts are polled (w9097: config usagePollMinutes, default 15; it was once a day) with `agy usage` (the plan's quota as agy
// prints it, no model call) in a fresh private HOME holding the entry's files, and once at sign-in with a one-word prompt; when agy
// refreshed the sign-in during a check, the vault takes the new files. Every agy process gets a minimal environment of its own
// (never the portal's), and everything it prints is masked before it is kept.
import { fencedFiles, type FencedOp } from "./fencedFiles.ts";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  AGY_FILE_PATH,
  agyBundleProblem,
  type Vault,
  type VaultEntryMeta,
} from "./vault.ts";
import { guardStdin } from "./childStdin.ts";
import { PINNED_AGY } from "./uvGhPin.ts";
import type { AgyAccountHealth, AgyPlan, AgyQuotaGroup, AgySignInView, UsageMeter, VaultShare } from "../shared/types.ts";

/** How often each sign-in's quota is read when the portal gives no interval (AgyDeps.checkEveryMs). */
export const AGY_CHECK_EVERY_MS = 15 * 60_000;
export const AGY_SIGNIN_TTL_MS = 15 * 60_000;
const LINK_WAIT_MS = 60_000;
const CODE_WAIT_MS = 90_000;
const RUN_MS = 120_000;
const OUT_MAX = 256 * 1024;

export type AgySpawn = (
  cmd: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string> },
) => ChildProcess;

export interface AgyDeps {
  /** The portal's data folder: the pinned agy goes in tools/, private HOMEs in agy-home/. */
  dataDir: string;
  vault: () => Vault | undefined;
  /** Tests: the agy to run instead of the pinned download. */
  agyPath?: string;
  spawn?: AgySpawn;
  /** Tests: how long a failed write waits for agy's exit before agy counts as still running (childStdin.ts). */
  stdinGraceMs?: number;
  /**
   * w8628: the `--model` id agy runs with for an account's owner (their Settings, "Claude pool" > "Default Gemini model",
   * server/modelPrefs.ts geminiModelIdOf), or undefined for Auto: no --model, agy's own default (Neon).
   */
  geminiModelFor?: (owner: string | undefined) => string | undefined;
  /** Tests: the platform whose pinned agy is downloaded. */
  platform?: NodeJS.Platform;
  /** Tests: the release to download instead of the pinned one (server/uvGhPin.ts PINNED_AGY). */
  pinned?: typeof PINNED_AGY;
  now?: () => number;
  log?: (line: string) => void;
  /**
   * w9097: what open pages show of the sign-ins may have changed (a check finished, a sign-in came or went), as UsageTracker's
   * `changed` for the Claude accounts: the portal pushes the new list over /ws. Called after the change, never inside it.
   */
  changed?: () => void;
  /** w9097: how often each sign-in is checked, read afresh: the Claude accounts' poll interval (UsageTracker.interval). */
  checkEveryMs?: () => number;
  /** w9226: called whenever `agy usage` returns a Gemini quota reading, so QuotaCalibration can record the time series. */
  onQuota?: (sample: { at: string; name: string; fingerprint: string; weeklyPct?: number; weeklyResetsAt?: string; fiveHourPct?: number; fiveHourResetsAt?: string }) => void;
  /** w10805: on a cell with an active hub broker lease, returns true for `fromHub` sign-ins so the cell skips `agy usage` & Google OAuth refresh. */
  skipCheck?: (entry: VaultEntryMeta) => boolean;
  fetch?: (url: string) => Promise<{
    ok: boolean;
    status: number;
    arrayBuffer(): Promise<ArrayBuffer>;
  }>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ANSI =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?>=]*[ -/]*[@-~]|\x1b[()][0-9A-B]|\x1b[=>]/g;
export const stripAnsi = (s: string) =>
  s.replace(ANSI, "").replace(/\r/g, "\n");

/** Mask anything token-like (Google access and refresh tokens, codes, long opaque strings) in text agy printed. */
export const maskSecrets = (s: string) =>
  s
    .replace(/ya29\.[\w.-]+/g, "ya29.…")
    .replace(/1\/\/[\w.-]{8,}/g, "1//…")
    .replace(/4\/[\w.-]{8,}/g, "4/…")
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "AIza…")
    .replace(/[A-Za-z0-9_-]{40,}/g, "…");

/** The Google sign-in link in agy's output: the full one from its OSC 8 hyperlink, else a plain one on one line. */
export function signInLink(raw: string): string | undefined {
  const osc =
    /\x1b\]8;[^;\x07\x1b]*;(https:\/\/accounts\.google\.com\/o\/oauth2\/[^\x07\x1b\s]+)/.exec(
      raw,
    )?.[1];
  const url =
    osc ??
    /(https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?[^\s\x07\x1b]+state=[\w-]+)/.exec(
      stripAnsi(raw),
    )?.[1];
  return url && /[?&]state=/.test(url) ? url : undefined;
}

/**
 * What the person pasted, as the code agy reads (w8013): the code Google's page shows, or that page's whole address
 * (`https://antigravity.google/oauth-callback?code=…&state=…`), from which the code is taken. A pasted address whose state
 * is not this sign-in's is refused: it belongs to another sign-in.
 */
export function codeFromPaste(paste: string, link?: string): string {
  const s = paste.trim();
  if (!/^https?:\/\//i.test(s)) return s;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error("that address is not a whole web address; copy the code Google shows, or the page's whole address");
  }
  const code = u.searchParams.get("code");
  if (!code) throw new Error("that address carries no code; copy the code Google shows, or the address of the page Google sent you to");
  const want = link ? new URL(link).searchParams.get("state") : null;
  const got = u.searchParams.get("state");
  if (want && got && want !== got) throw new Error("that address is from another sign-in; open this sign-in's own Google link");
  return code;
}

/** Answers to the terminal probes agy sends at start (it waits for them; measured): device attributes, cursor, colours, size. */
export function probeAnswers(chunk: string): string {
  let out = "";
  if (chunk.includes("\x1b[>c") || chunk.includes("\x1b[>0c"))
    out += "\x1b[>1;10;0c";
  if (/\x1b\[0?c/.test(chunk)) out += "\x1b[?62;22c";
  if (chunk.includes("\x1b[6n")) out += "\x1b[1;1R";
  for (const m of chunk.matchAll(/\x1b\](1[01]);\?(?:\x07|\x1b\\)/g))
    out += `\x1b]${m[1]};rgb:0000/0000/0000\x07`;
  if (chunk.includes("\x1b[14t")) out += "\x1b[4;800;1200t";
  if (chunk.includes("\x1b[18t")) out += "\x1b[8;50;200t";
  return out;
}

/** A pty relay: runs argv on a pseudo-terminal, copying stdin to it and its output to stdout. */
const PY_PTY = [
  "import os,pty,select,sys",
  "pid,fd=pty.fork()",
  "if pid==0: os.execvp(sys.argv[1],sys.argv[1:])",
  "while True:",
  " r,_,_=select.select([fd,0],[],[])",
  " if fd in r:",
  "  try: d=os.read(fd,65536)",
  "  except OSError: break",
  "  if not d: break",
  "  os.write(1,d)",
  " if 0 in r:",
  "  d=os.read(0,65536)",
  "  if not d: break",
  "  os.write(fd,d)",
].join("\n");

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function winRoot(): string {
  return process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows";
}

/** A minimal environment for an agy process in `home`: never the portal's own (it holds secrets). */
export function agyEnv(home: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  // w8912: on Windows agy finds its home through USERPROFILE (measured with agy 1.5.23: .gemini/antigravity-cli under it), and a
  // Windows program needs SystemRoot to start at all; its own temp folder stays inside the private home.
  if (platform === "win32") {
    const root = winRoot();
    return {
      SystemRoot: root,
      PATH: `${root}\\System32;${root}`,
      HOME: home,
      USERPROFILE: home,
      APPDATA: path.join(home, "AppData", "Roaming"),
      LOCALAPPDATA: path.join(home, "AppData", "Local"),
      TEMP: path.join(home, "tmp"),
      TMP: path.join(home, "tmp"),
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
      AGY_CLI_HIDE_LOGO: "1",
      SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22",
    };
  }
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
    COLUMNS: "200",
    LINES: "50",
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
    AGY_CLI_HIDE_LOGO: "1",
    // agy shows the copy-the-code sign-in (no local browser, no localhost callback) in a remote session.
    SSH_CONNECTION: "127.0.0.1 1 127.0.0.1 22",
    SSH_TTY: "/dev/pts/0",
  };
}

/** The files a sign-in left under `home` (vault.ts AGY_FILE_PATH, token-like names, small), as the vault's JSON value. */
export function collectBundle(home: string): string | undefined {
  const files: Record<string, string> = {};
  const walk = (dir: string, depth: number) => {
    if (depth > 6) return;
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) walk(full, depth + 1);
      else if (d.isFile()) {
        const rel = path.relative(home, full).split(path.sep).join("/");
        if (
          !AGY_FILE_PATH.test(rel) ||
          !/oauth|token|credential|secret/i.test(d.name) ||
          /\.(db|log|db-wal|db-shm)$/.test(d.name)
        )
          continue;
        const st = fs.statSync(full);
        if (st.size === 0 || st.size > 16 * 1024) continue;
        files[rel] = fs.readFileSync(full).toString("base64");
      }
    }
  };
  walk(home, 0);
  const keys = Object.keys(files).sort();
  if (!keys.length) return undefined;
  const value = JSON.stringify({
    v: 1,
    files: Object.fromEntries(keys.map((k) => [k, files[k]])),
  });
  return agyBundleProblem(value) ? undefined : value;
}

/**
 * Write an entry's files into `home` (folders 700, files 600). In a fenced project's agent host a node inside the fence writes them
 * (fencedFiles.ts, w11555): the run's temp folder, `home` in it, is the run's to change, so a link may stand there at any moment.
 */
export async function restoreBundle(home: string, value: string): Promise<void> {
  if (agyBundleProblem(value))
    throw new Error("not an Antigravity CLI sign-in");
  const files = (JSON.parse(value) as { files: Record<string, string> }).files;
  const ops: FencedOp[] = [];
  for (const [rel, b64] of Object.entries(files)) {
    const full = path.join(home, ...rel.split("/"));
    if (!full.startsWith(home + path.sep))
      throw new Error("a sign-in file outside its home");
    ops.push({
      op: "file",
      path: full,
      data: Buffer.from(b64, "base64"),
      mode: 0o600,
      dirMode: 0o700,
    });
  }
  if (await fencedFiles(ops, 60_000)) return;
  for (const o of ops) {
    if (o.op !== "file") continue;
    await fs.promises.mkdir(path.dirname(o.path), { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(o.path, o.data, { mode: 0o600 });
  }
}

/** A sign-in token file is among them (the rest, such as agy's credential-user-scope, travel with it). */
const hasToken = (value: string | undefined) =>
  !!value &&
  Object.keys(
    (JSON.parse(value) as { files: Record<string, string> }).files,
  ).some((k) => /token/i.test(k));

/** Removes a folder, retrying while Windows still holds its files; false when it is still there. */
function rmQuietly(p: string): boolean {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    return true;
  } catch {
    return false;
  }
}

export class AgyRunner {
  readonly d: AgyDeps;
  constructor(d: AgyDeps) {
    this.d = d;
  }

  /** The pinned agy for this host, downloaded and checked against its SHA-256 the first time (server/uvGhPin.ts PINNED_AGY). */
  async agy(): Promise<string> {
    if (this.d.agyPath) return this.d.agyPath;
    // w8912: the sign-in check and a session can both ask at once; two downloads raced on Wingman and the second rename
    // onto the first one's folder failed (EPERM on Windows, measured), so one download at a time per runner.
    this.agyDownload ??= this.downloadAgy().finally(() => {
      this.agyDownload = undefined;
    });
    return this.agyDownload;
  }
  private agyDownload?: Promise<string>;

  private async downloadAgy(): Promise<string> {
    const pinned = this.d.pinned ?? PINNED_AGY;
    const key =
      `${this.d.platform ?? process.platform}-${process.arch}` as keyof typeof PINNED_AGY.assets;
    const asset = pinned.assets[key];
    if (!asset)
      throw new Error(`no pinned Antigravity CLI for ${key}`);
    const win = key.startsWith("win32");
    const dir = path.join(this.d.dataDir, "tools", `agy-${pinned.version}`);
    const bin = path.join(dir, "bin", win ? "agy.exe" : "agy");
    if (fs.existsSync(bin)) return bin;
    const f =
      this.d.fetch ??
      (globalThis.fetch as unknown as NonNullable<AgyDeps["fetch"]>);
    const res = await f(`${pinned.base}/${asset.file}`);
    if (!res.ok)
      throw new Error(`downloading the Antigravity CLI: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const sum = crypto.createHash("sha256").update(buf).digest("hex");
    if (sum !== asset.sha256)
      throw new Error(
        `the Antigravity CLI download's SHA-256 is ${sum.slice(0, 12)}…, not the pinned ${asset.sha256.slice(0, 12)}…`,
      );
    // w8912: a portal that has downloaded no tool yet has no data/tools (the Wingman cell: ENOENT at mkdtemp, measured)
    fs.mkdirSync(path.join(this.d.dataDir, "tools"), { recursive: true });
    const stage = fs.mkdtempSync(
      path.join(this.d.dataDir, "tools", `.agy-stage-`),
    );
    try {
      fs.writeFileSync(path.join(stage, asset.file), buf);
      // w8912: Windows ships a .zip holding antigravity.exe (measured, 1.5.23); Windows' own bsdtar opens it.
      if (win) await this.exec(path.join(winRoot(), "System32", "tar.exe"), ["-xf", asset.file], stage);
      else await this.exec("tar", ["-xzf", asset.file], stage);
      fs.mkdirSync(path.join(stage, "bin"));
      fs.renameSync(
        path.join(stage, win ? "antigravity.exe" : "antigravity"),
        path.join(stage, "bin", win ? "agy.exe" : "agy"),
      );
      if (!win) fs.chmodSync(path.join(stage, "bin", "agy"), 0o755);
      fs.rmSync(path.join(stage, asset.file));
      try {
        fs.renameSync(stage, dir);
      } catch (e) {
        // w8912: another portal process sharing data/ put it there first: keep that one
        if (!fs.existsSync(bin)) throw e;
      }
    } finally {
      rmQuietly(stage);
    }
    return bin;
  }

  private exec(cmd: string, args: string[], cwd: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const p = nodeSpawn(cmd, args, { cwd, stdio: "ignore", windowsHide: true });
      p.on("error", reject);
      p.on("exit", (c) =>
        c === 0 ? resolve() : reject(new Error(`${cmd} exited ${c}`)),
      );
    });
  }

  /** A private HOME under the data folder (700), for one sign-in or check; the caller removes it. */
  home(): string {
    const base = path.join(this.d.dataDir, "agy-home");
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    return fs.mkdtempSync(path.join(base, "h-"));
  }

  /** agy in a pseudo-terminal (it shows its sign-in only on one; measured: piped, it asks for a -p prompt). */
  pty(agy: string, args: string[], home: string): ChildProcess {
    const sp =
      this.d.spawn ?? ((c, a, o) => nodeSpawn(c, a, { ...o, stdio: "pipe", windowsHide: true }));
    // w8912: Windows has no pty module, and needs none: `agy acp --login` with plain pipes prints the sign-in link and
    // "Then paste the authorization code ... and press Enter:", reads the code from stdin and exits once signed in, and it
    // waits for the code without a limit (measured on LothDesktop, agy 1.5.23: still waiting at 100 s; `agy -p` gives up
    // after 60 s, too short for a person). The Wingman instance portal runs on Windows (BEAST).
    if ((this.d.platform ?? process.platform) === "win32")
      return sp(agy, [...args, "acp", "--login"], { cwd: home, env: agyEnv(home, "win32") });
    const line = `stty cols 200 rows 50 2>/dev/null; exec ${[agy, ...args].map(shq).join(" ")}`;
    // Python's pty module on every host: BSD script refuses a stdin that is not a terminal (measured on m5: "tcgetattr/ioctl:
    // Operation not supported on socket"); the portal's Ubuntu VM has python3 (fffctl uses it).
    return sp("python3", ["-c", PY_PTY, "sh", "-c", line], {
      cwd: home,
      env: agyEnv(home),
    });
  }

  /** agy with plain pipes (usage, -p), its output masked, killed after RUN_MS. */
  async run(
    args: string[],
    home: string,
  ): Promise<{ code: number | null; out: string; ms: number }> {
    const agy = await this.agy();
    const sp =
      this.d.spawn ??
      ((c, a, o) =>
        nodeSpawn(c, a, { ...o, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }));
    const t0 = Date.now();
    return new Promise((resolve) => {
      const p = sp(agy, args, { cwd: home, env: agyEnv(home, this.d.platform ?? process.platform) });
      let out = "";
      const add = (b: Buffer) => {
        if (out.length < OUT_MAX) out += b.toString("utf8");
      };
      p.stdout?.on("data", add);
      p.stderr?.on("data", add);
      const t = setTimeout(() => p.kill("SIGKILL"), RUN_MS);
      const done = (code: number | null) => {
        clearTimeout(t);
        resolve({
          code,
          out: maskSecrets(stripAnsi(out)),
          ms: Date.now() - t0,
        });
      };
      p.on("error", () => done(-1));
      // "close", not "exit": on Linux "exit" can come before the pipes are drained, losing the output.
      p.on("close", (c) => done(c));
    });
  }
}

/** agy's model flag (agy 1.5.23 --help: "--model  Model for the current CLI session"): none for Auto, agy's default. */
export const agyModelArgs = (model: string | undefined): string[] => (model ? ["--model", model] : []);

/** The model a `-p --output-format json` answer names, and its reply text, wherever agy puts them. */
export function readPrintJson(out: string): { model?: string; reply?: string } {
  const start = out.indexOf("{");
  let j: unknown;
  try {
    j = JSON.parse(out.slice(start, out.lastIndexOf("}") + 1));
  } catch {
    const t = out.trim().split("\n").filter(Boolean).pop();
    return t ? { reply: t.slice(0, 80) } : {};
  }
  let model: string | undefined;
  let reply: string | undefined;
  const walk = (v: unknown, depth: number) => {
    if (!v || typeof v !== "object" || depth > 6) return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (typeof x === "string") {
        if (!model && /model/i.test(k) && x.length < 80) model = x;
        if (!reply && /^(result|response|text|reply|output)$/i.test(k))
          reply = x.trim().slice(0, 80);
      } else walk(x, depth + 1);
    }
  };
  walk(j, 0);
  return { ...(model ? { model } : {}), ...(reply ? { reply } : {}) };
}

const WINDOW =
  /^(.*?)\s*\b(weekly|five[\s-]*hours?|5[\s-]*h(?:ours?)?)\b(?:\s*limit)?\b(.*)$/i;
const PCT = /(\d{1,3}(?:\.\d+)?)\s*%/;
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})/;

/**
 * w9018: `agy usage`'s quota lines as meters. agy 1.5.23 prints one line per group and window (measured on the hub, the
 * daily check of agy-ben, 2026-12-11): "Gemini Models Weekly Limit Remaining 83% 2026-12-17T05:36:48Z", "Gemini Models Five
 * Hour Limit Remaining 90% 2026-12-11T23:13:26Z", "Claude and GPT models Weekly Limit Remaining 100%". The share is what
 * remains unless the line says "used"; the meter holds the share used, as the Claude meters do. Table rules and column bars
 * are ignored; a line without a window and a percent is not a meter, so a format agy changes reads as no quota, not a wrong one.
 */
/**
 * w9202: a sign-in for spend_report's Gemini lines: its name and its last quota reading ("agy-ben: Gemini weekly 100% used,
 * resets 2026-12-17 05:36 UTC, checked 2026-12-14 18:00 UTC"). No email, no token.
 */
export function agySignInLine(h: Pick<AgyAccountHealth, "name" | "checkedAt" | "quota">): string {
  const when = (iso?: string) => (iso ? ` (resets ${iso.slice(0, 16).replace("T", " ")} UTC)` : "");
  const meters = (h.quota ?? []).flatMap((g) => [
    ...(g.weekly ? [`${g.group} weekly ${Math.round(g.weekly.percent)}% used${when(g.weekly.resetsAt)}`] : []),
    ...(g.fiveHour ? [`${g.group} 5-hour ${Math.round(g.fiveHour.percent)}% used${when(g.fiveHour.resetsAt)}`] : []),
  ]);
  const checked = h.checkedAt ? `, checked ${new Date(h.checkedAt).toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
  return meters.length ? `${h.name}: ${meters.join("; ")}${checked}` : `${h.name}${h.checkedAt ? `: no quota read${checked}` : ": not checked yet"}`;
}

export function parseAgyUsage(lines: string[]): AgyQuotaGroup[] {
  const groups = new Map<string, AgyQuotaGroup>();
  for (const raw of lines) {
    const line = raw.replace(/[│┃|║]/g, " ").replace(/\s+/g, " ").trim();
    const w = WINDOW.exec(line);
    const pct = PCT.exec(line);
    if (!w || !pct) continue;
    const name = w[1].replace(/[\s:,-]+$/, "").trim() || "Plan";
    const weekly = /^weekly$/i.test(w[2]);
    const n = Math.max(0, Math.min(100, Number(pct[1])));
    const used = /\bused\b/i.test(line) && !/\bremaining\b|\bleft\b/i.test(line);
    const reset = ISO.exec(line)?.[0];
    const at = reset ? Date.parse(reset) : NaN;
    const meter: UsageMeter = {
      label: `${name} ${weekly ? "weekly" : "5-hour"}`,
      percent: used ? n : 100 - n,
      ...(Number.isFinite(at) ? { resetsAt: new Date(at).toISOString() } : {}),
    };
    const key = name.toLowerCase();
    const g = groups.get(key) ?? { group: name };
    if (weekly) g.weekly ??= meter;
    else g.fiveHour ??= meter;
    groups.set(key, g);
  }
  return [...groups.values()];
}

/** The daily check of every Antigravity CLI sign-in in the vault. */
export class AgyAccounts {
  private readonly health = new Map<string, AgyAccountHealth>();
  private readonly seen = new Map<string, string>();
  /** w9018: every fingerprint each sign-in had in this process: a session keeps the one it started on after a refresh rotates it. */
  private readonly prints = new Map<string, Set<string>>();
  private timer?: ReturnType<typeof setInterval>;
  /** The pass running now, and what was asked while it ran (w9097: a Refresh usage mid-pass is a pass of its own after it). */
  private pass?: Promise<void>;
  private queued?: { force: boolean; prompt: boolean };
  private notifyDue = false;
  readonly runner: AgyRunner;
  readonly d: AgyDeps;

  constructor(d: AgyDeps) {
    this.d = d;
    this.runner = new AgyRunner(d);
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  start() {
    void this.tick();
    // Each minute: a sign-in whose last check is older than checkEveryMs is checked; the rest are left alone.
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref?.();
    return this;
  }

  close() {
    clearInterval(this.timer);
  }

  list(): AgyAccountHealth[] {
    const entries =
      this.d
        .vault()
        ?.list()
        .filter((e) => e.kind === "antigravity" && !e.disabled) ?? [];
    return entries
      .map((e) => ({ ...this.base(e), ...(this.health.get(e.name) ?? {}) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * w9202 / w9226: the sign-in a spend account key names (`account agy:<fingerprint>`, `Antigravity sign-in <name> (...)`,
   * or a bare sign-in name), by its vault entry's fingerprint now or before a refresh, or by entry name. Nothing that names
   * the Google account.
   */
  signInOf(account: string): AgyAccountHealth | undefined {
    const all = this.list();
    const named = /^Antigravity sign-in ([a-z0-9._-]+)/i.exec(account)?.[1];
    if (named) return all.find((h) => h.name.toLowerCase() === named.toLowerCase());
    const fp = account.replace(/^account /, "").replace(/^agy:/, "");
    if (fp && fp !== account) {
      // w11675: the vault remembers the earlier values across portal restarts; this process's own memory covers the rest
      const now = this.d.vault()?.currentKey?.(`agy:${fp}`).slice(4) ?? fp;
      return all.find((h) => h.fingerprint === now || this.prints.get(h.name)?.has(fp));
    }
    return all.find((h) => h.name.toLowerCase() === account.toLowerCase());
  }

  private base(e: VaultEntryMeta): AgyAccountHealth {
    const key = e.id || e.name;
    const seen = this.prints.get(key) ?? this.prints.get(e.name) ?? new Set<string>();
    seen.add(e.fingerprint);
    this.prints.set(key, seen);
    this.prints.set(e.name, seen);
    return {
      name: e.name,
      fingerprint: e.fingerprint,
      checkedAt: 0,
      ok: false,
      ...(e.owner ? { owner: e.owner } : {}),
      ...(e.email ? { email: e.email } : {}),
    };
  }

  /** Tell the portal once, after the current step, that what pages show may have changed (w9097). */
  private notify() {
    if (this.notifyDue || !this.d.changed) return;
    this.notifyDue = true;
    setImmediate(() => {
      this.notifyDue = false;
      try {
        this.d.changed?.();
      } catch (e) {
        this.d.log?.(`antigravity: pushing the sign-ins to open pages failed: ${String((e as Error)?.message ?? e)}`);
      }
    });
  }

  /**
   * Check each sign-in not checked within checkEveryMs (a new one at once, with the prompt); `force` checks all now.
   * One pass at a time: a call during a pass is run again after it (w9097: before, a Refresh usage that came while the
   * daily pass ran did nothing), and the promise is the end of the pass that covers the call.
   */
  tick(force = false, prompt = false): Promise<void> {
    this.queued = { force: force || !!this.queued?.force, prompt: prompt || !!this.queued?.prompt };
    this.pass ??= this.passes();
    return this.pass;
  }

  private async passes(): Promise<void> {
    await null;
    try {
      while (this.queued) {
        const q = this.queued;
        this.queued = undefined;
        await this.checkAll(q.force, q.prompt);
      }
    } finally {
      this.pass = undefined;
      this.notify();
    }
  }

  private async checkAll(force: boolean, prompt: boolean): Promise<void> {
    const all = this.d.vault()?.agySignIns() ?? [];
    const live = new Set(all.map((x) => x.entry.name));
    for (const n of [...this.health.keys()])
      if (!live.has(n)) this.health.delete(n);
    this.notify();
    for (const { entry, token } of all) {
      if (this.d.skipCheck?.(entry)) continue;
      const h = this.health.get(entry.name);
      const fresh = this.seen.get(entry.name) === undefined;
      if (
        !force &&
        h?.checkedAt &&
        this.now() - h.checkedAt < (this.d.checkEveryMs?.() ?? AGY_CHECK_EVERY_MS)
      )
        continue;
      const was = h?.ok;
      const got = await this.check(entry, token, prompt || fresh);
      this.health.set(entry.name, got);
      this.seen.set(entry.name, entry.fingerprint);
      this.notify();
      if (was !== got.ok)
        this.d.log?.(
          `antigravity: ${entry.name} ${got.ok ? `signed in${got.model ? ` (${got.model} answered)` : ""}` : `failed: ${got.error}`}`,
        );
    }
  }

  /**
   * w10805: apply hub-authoritative Antigravity sign-in health & quota on a cell for `hubNames` (fromHub sign-ins only),
   * without running `agy usage` or Google OAuth refresh on the cell. Returns true if anything changed.
   */
  applyHubState(
    items: readonly { name: string; fingerprint: string; owner?: string; email?: string; checkedAt: number; ok: boolean; error?: string; model?: string; quota?: AgyQuotaGroup[]; usage?: string[] }[],
    hubNames: ReadonlySet<string>,
  ): boolean {
    let dirty = false;
    for (const item of items) {
      if (!hubNames.has(item.name)) continue;
      const next: AgyAccountHealth = {
        name: item.name,
        fingerprint: item.fingerprint,
        checkedAt: item.checkedAt,
        ok: item.ok,
        ...(item.owner ? { owner: item.owner } : {}),
        ...(item.email ? { email: item.email } : {}),
        ...(item.error ? { error: item.error } : {}),
        ...(item.model ? { model: item.model } : {}),
        ...(item.quota ? { quota: item.quota } : {}),
        ...(item.usage ? { usage: item.usage } : {}),
      };
      const prev = this.health.get(item.name);
      if (!prev || JSON.stringify(prev) !== JSON.stringify(next)) {
        this.health.set(item.name, next);
        this.seen.set(item.name, item.fingerprint);
        const seenPrints = this.prints.get(item.name) ?? new Set<string>();
        seenPrints.add(item.fingerprint);
        this.prints.set(item.name, seenPrints);
        dirty = true;
      }
    }
    if (dirty) this.notify();
    return dirty;
  }

  /** One check in a fresh private HOME: `agy usage`, and the one-word prompt when asked; the vault takes refreshed files. */
  async check(
    entry: VaultEntryMeta,
    value: string,
    prompt: boolean,
  ): Promise<AgyAccountHealth> {
    const h: AgyAccountHealth = {
      ...this.base(entry),
      checkedAt: this.now(),
      ok: false,
    };
    let home: string | undefined;
    try {
      home = this.runner.home();
      await restoreBundle(home, value);
      const u = await this.runner.run(["usage"], home);
      const lines = u.out
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      h.usage = lines.slice(0, 20);
      const quota = parseAgyUsage(h.usage);
      if (quota.length) {
        h.quota = quota;
        const gem = quota.find((g) => /gemini/i.test(g.group)) ?? quota[0];
        if (gem && (gem.weekly || gem.fiveHour)) {
          this.d.onQuota?.({
            at: new Date(h.checkedAt).toISOString(),
            name: entry.name,
            fingerprint: entry.fingerprint,
            ...(gem.weekly ? { weeklyPct: gem.weekly.percent, ...(gem.weekly.resetsAt ? { weeklyResetsAt: gem.weekly.resetsAt } : {}) } : {}),
            ...(gem.fiveHour ? { fiveHourPct: gem.fiveHour.percent, ...(gem.fiveHour.resetsAt ? { fiveHourResetsAt: gem.fiveHour.resetsAt } : {}) } : {}),
          });
        }
      }
      if (u.code !== 0 || /sign in|not logged|not signed/i.test(u.out)) {
        h.error = `agy usage: ${lines.slice(-2).join(" ").slice(0, 200) || `exit ${u.code}`}`;
        return h;
      }
      const email = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(u.out)?.[0];
      if (email && !h.email) {
        h.email = email;
        try {
          this.d.vault()?.update(entry.name, { email });
        } catch {
          /* kept on the check only */
        }
      }
      if (prompt) {
        const p = await this.runner.run(
          [
            "-p",
            "Reply with the single word: ok",
            "--output-format",
            "json",
            "--print-timeout",
            "90s",
            ...agyModelArgs(this.d.geminiModelFor?.(entry.owner)),
          ],
          home,
        );
        const got = readPrintJson(p.out);
        h.latencyMs = p.ms;
        if (got.model) h.model = got.model;
        if (got.reply) h.reply = got.reply;
        if (p.code !== 0) {
          h.error = `agy -p: exit ${p.code}: ${p.out.trim().split("\n").slice(-2).join(" ").slice(0, 200)}`;
          return h;
        }
      }
      h.ok = true;
      const now = collectBundle(home);
      // w8912: a sign-in lent by the main portal (fromHub) is the hub's to refresh: its own check rotates it and the push
      // brings the new files here, and a copy rotated here would only be put back by the next push.
      if (now && now !== value && hasToken(now) && !entry.fromHub) {
        this.d.vault()?.rotate(entry.name, now);
        h.refreshed = true;
      }
      return h;
    } catch (e) {
      h.error = maskSecrets(String((e as Error)?.message ?? e)).slice(0, 200);
      return h;
    } finally {
      // w8912: on Windows agy's own children can still hold files in its home for a moment (EPERM on Wingman, measured);
      // a throw here was an unhandled rejection that lost the check's result
      if (home && !rmQuietly(home)) this.d.log?.(`agy sign-in check: could not remove its private home ${path.basename(home)} yet`);
    }
  }

  /**
   * w9018: each sign-in for the usage sheet: its last check's quota and the portal's agents on it, by the account key their
   * process started on (`agy:<fingerprint>`, server/usage.ts accountKeyOf). Nothing that names the Google account or opens it.
   */
  plans(
    sessions: { id: string; source: string; live: boolean }[],
  ): AgyPlan[] {
    return this.list().map((h) => {
      const fps = this.prints.get(h.name) ?? new Set<string>();
      const on = sessions.filter(
        (s) => s.source.startsWith("agy:") && fps.has(s.source.slice(4)),
      );
      return {
        name: h.name,
        ...(h.owner ? { owner: h.owner } : {}),
        checkedAt: h.checkedAt,
        ok: h.ok,
        ...(h.error ? { error: h.error } : {}),
        ...(h.quota ? { quota: h.quota } : {}),
        sessionIds: on.map((s) => s.id),
        live: on.filter((s) => s.live).length,
      };
    });
  }

  statusLines(): string[] {
    return this.list().map((h) => {
      const who = `${h.name}${h.owner ? ` (${h.owner}${h.email ? `, ${h.email}` : ""})` : ""}`;
      if (!h.checkedAt)
        return `Antigravity CLI sign-in (w8013): ${who}: not checked yet`;
      const at = new Date(h.checkedAt).toISOString();
      if (!h.ok)
        return `WARNING: Antigravity CLI sign-in (w8013): ${who}: the check at ${at} failed: ${h.error}`;
      const usage = h.usage?.length
        ? `agy usage: ${h.usage.slice(0, 6).join(" | ")}`
        : "agy usage printed nothing";
      const asked =
        h.model || h.reply
          ? `; ${h.model ?? "the default model"} answered "${h.reply ?? ""}" in ${((h.latencyMs ?? 0) / 1000).toFixed(1)} s`
          : "";
      return `Antigravity CLI sign-in (w8013): ${who}: checked at ${at}${asked}; ${usage}${h.refreshed ? "; refreshed" : ""}`;
    });
  }
}

/** The vault page's Antigravity sign-in: one at a time, owner-only routes in server/index.ts. */
export class AgySignIn {
  private cur?: {
    view: AgySignInView;
    proc?: ChildProcess;
    home: string;
    raw: string;
    exited?: boolean;
    /** agy runs on but takes no input: why (w11767). */
    deaf?: string;
  };

  readonly accounts: AgyAccounts;
  readonly d: AgyDeps;

  constructor(accounts: AgyAccounts, d: AgyDeps) {
    this.accounts = accounts;
    this.d = d;
  }

  private now() {
    return this.d.now?.() ?? Date.now();
  }

  view(): AgySignInView | undefined {
    const c = this.cur;
    if (
      c &&
      this.now() - c.view.startedAt > AGY_SIGNIN_TTL_MS &&
      (c.view.state === "link" || c.view.state === "starting")
    )
      this.end("failed", "the sign-in link expired (15 minutes); start again");
    return this.cur ? { ...this.cur.view } : undefined;
  }

  private end(state: "done" | "failed", error?: string) {
    const c = this.cur;
    if (!c) return;
    c.view.state = state;
    if (error) c.view.error = error;
    delete c.view.url;
    const proc = c.proc;
    try {
      proc?.kill("SIGKILL");
    } catch {
      /* gone */
    }
    c.proc = undefined;
    const rm = () => fs.rmSync(c.home, { recursive: true, force: true });
    try {
      rm();
    } catch (e) {
      // w8912: on Windows a killed agy.exe still holds files in its home until it has exited (measured: EBUSY); remove the
      // home once it has.
      if (!proc || c.exited) throw e;
      proc.once("exit", () => {
        try {
          rm();
        } catch (err) {
          this.d.log?.(`agy sign-in: could not remove its private home: ${(err as Error).message}`);
        }
      });
    }
  }

  cancel(): void {
    if (
      this.cur &&
      (this.cur.view.state === "link" || this.cur.view.state === "starting")
    )
      this.end("failed", "cancelled");
    this.cur = undefined;
  }

  /** Start agy's sign-in and wait for its Google link (up to a minute). Defaults to `share: 'anyone'` (portal pool, w10804). */
  async start(name: string, owner: string | undefined, share: VaultShare = "anyone"): Promise<AgySignInView> {
    const v = this.view();
    if (
      v &&
      (v.state === "starting" || v.state === "link" || v.state === "finishing")
    )
      throw new Error(
        "a sign-in is already in progress; finish or cancel it first",
      );
    if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(name))
      throw new Error(
        "a name is 1 to 40 lowercase letters, digits, dots, dashes or underscores",
      );
    if (
      this.d
        .vault()
        ?.list()
        .some((e) => e.name === name)
    )
      throw new Error(`the vault already holds an entry named ${name}`);
    const runner = this.accounts.runner;
    const agy = await runner.agy();
    const home = runner.home();
    const view: AgySignInView = {
      id: crypto.randomBytes(6).toString("hex"),
      name,
      ...(owner ? { owner } : {}),
      share,
      state: "starting",
      startedAt: this.now(),
    };
    const c: {
      view: AgySignInView;
      home: string;
      raw: string;
      proc?: ChildProcess;
      exited?: boolean;
      deaf?: string;
    } = { view, home, raw: "" };
    this.cur = c;
    let chose = false;
    const proc = runner.pty(agy, [], home);
    c.proc = proc;
    // w11767: agy may end while an answer to it is being written; its exit, below, says so. One that runs on but takes no
    // input fails the sign-in (code() reads `deaf` once it has sent the code).
    guardStdin(proc, (e) => {
      c.deaf = `agy still runs but takes no more input: ${e.message}`;
      if (
        this.cur === c &&
        (view.state === "starting" || view.state === "link")
      )
        this.end("failed", c.deaf);
    }, this.d.stdinGraceMs);
    proc.stdout?.on("data", (b: Buffer) => {
      const s = b.toString("utf8");
      if (c.raw.length < OUT_MAX) c.raw += s;
      const a = probeAnswers(s);
      if (a) proc.stdin?.write(a);
      if (!chose && /Select login method/.test(stripAnsi(c.raw))) {
        chose = true;
        setTimeout(() => proc.stdin?.write("\r"), 400);
      }
      if (view.state === "starting") {
        const url = signInLink(c.raw);
        if (url) {
          view.url = url;
          view.state = "link";
        }
      }
    });
    proc.on("exit", () => {
      c.exited = true;
      if (
        this.cur === c &&
        (view.state === "starting" || view.state === "link")
      )
        this.end("failed", `agy stopped: ${this.tail(c.raw)}`);
    });
    const until = Date.now() + LINK_WAIT_MS;
    while (view.state === "starting" && Date.now() < until) await sleep(200);
    if (view.state === "starting")
      this.end(
        "failed",
        `no sign-in link from agy within a minute: ${this.tail(c.raw)}`,
      );
    return { ...view };
  }

  private tail(raw: string) {
    return (
      maskSecrets(stripAnsi(raw))
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(-3)
        .join(" ")
        .slice(0, 240) || "it printed nothing"
    );
  }

  /** Paste the person's code into agy, wait for the files it writes, seal them in the vault and check the sign-in. */
  async code(
    id: string,
    code: string,
  ): Promise<{ view: AgySignInView; health?: AgyAccountHealth }> {
    const c = this.cur;
    if (!c || c.view.id !== id || c.view.state !== "link" || !c.proc)
      throw new Error("no sign-in is waiting for a code; start again");
    const trimmed = codeFromPaste(code, c.view.url);
    if (!/^[A-Za-z0-9/_.~%+-]{8,1024}$/.test(trimmed))
      throw new Error(
        "that does not look like the code Google showed (copy it whole from the page)",
      );
    c.view.state = "finishing";
    const before = c.raw.length;
    c.proc.stdin?.write(trimmed);
    await sleep(300);
    // A Windows pipe has no terminal to turn Enter into a line end: there agy reads up to "\n".
    c.proc.stdin?.write(
      (this.accounts.runner.d.platform ?? process.platform) === "win32" ? "\r\n" : "\r",
    );
    const until = Date.now() + CODE_WAIT_MS;
    let bundle: string | undefined;
    while (Date.now() < until) {
      await sleep(500);
      bundle = collectBundle(c.home);
      if (hasToken(bundle)) {
        await sleep(2000);
        bundle = collectBundle(c.home);
        break;
      }
      if (!c.proc || c.exited || c.deaf) {
        bundle = collectBundle(c.home);
        break;
      }
    }
    if (!hasToken(bundle)) {
      this.end(
        "failed",
        `agy did not finish the sign-in: ${c.deaf ?? this.tail(c.raw.slice(before))}`,
      );
      return { view: { ...c.view } };
    }
    const vault = this.d.vault();
    if (!vault) {
      this.end("failed", "the vault is not open on this portal");
      return { view: { ...c.view } };
    }
    try {
      vault.add({
        name: c.view.name,
        kind: "antigravity",
        value: bundle!,
        ...(c.view.owner ? { owner: c.view.owner } : {}),
        share: c.view.share ?? "anyone",
      });
    } catch (e) {
      this.end(
        "failed",
        `the vault refused it: ${String((e as Error)?.message ?? e)}`,
      );
      return { view: { ...c.view } };
    }
    this.end("done");
    this.d.log?.(
      `antigravity: ${c.view.name} signed in on the vault page${c.view.owner ? ` (owner ${c.view.owner})` : ""}`,
    );
    await this.accounts.tick(true, true);
    return {
      view: { ...c.view },
      health: this.accounts.list().find((h) => h.name === c.view.name),
    };
  }
}
