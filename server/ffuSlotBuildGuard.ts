/**
 * w5920 (the enforce step of w5885; lothsahn: "Update instructions so workers block on those slots instead of doing builds in
 * temp directories to workaround and causing space issues"). A worker that holds no ffu slot and runs cargo build, test,
 * check, clippy, run, bench or nextest on ffu outside `<root>/ffu-sandboxes` is refused in the PreToolUse guard
 * (server/guard.ts), and told to wait for a slot: `ffu-slot take --wait 9 --branch <b>`, or blocked_on with ffu_slot: true (w10898).
 * w5885's warn stage (server/ffuSlotBuildHook.ts, #1299) noted the same commands after they ran; it now uses this file's
 * matcher too, so a note and a refusal always agree.
 *
 * What counts as such a build (ffuBuildsOutsideSlots): `cargo` in a command's place (after `;`, `&&`, `|`, `if`, env
 * assignments and runners with their flags: `nice -n 10`, `env -u X`, `/usr/bin/time -l`, `timeout N`), never as a word of
 * data (a grep pattern, an echo, a commit message), followed by a build subcommand; run in a folder that is not under
 * ffu-sandboxes (the shell's cwd, followed through `cd`/`pushd`/`cargo -C`/`--manifest-path`/`install --path`); and on ffu:
 * the Cargo.toml at or above that folder is ffu's workspace (a crate's own name never counts), or the folder is an ffu clone
 * made earlier in the same command. A cargo build of another Rust project passes. A slot set up in the command
 * (`eval "$(ffu-slot take ...)" && cargo ...`) moves the build into it only through `&&`: a failed take prints `false` (w7899).
 *
 * Escapes, so the fence never locks a machine or an agent out (lothsahn's lockout rule):
 * - config `ffuSlotFence` "warn" (an owner's key, set from the portal: nobody at the machine) stops the refusals; the
 *   after-the-run note stays. It reaches a worker at its next turn, as tmpWriteFence does.
 * - a machine with no `<root>/ffu-sandboxes` folder, or no `ffu-slot` command on the worker's PATH, is left alone;
 * - an agent outside the worker fences (FF_MEDIUM_AGENT_CACHES "on", whose `take` exits 5) builds in its own temp folder;
 * - a guard that throws lets the command run.
 */
import fs from 'node:fs';
import path from 'node:path';
import { expandVars, splitCommands } from './guard.ts';
import { FFU_SLOTS_DIR, heldSlots, readSlotState, slotWriteRefusal } from '../machine/ffuSlots.ts';
import { MEDIUM_AGENT_VAR } from '../machine/mediumFolders.ts';

type ShellEnv = Record<string, string | undefined>;

// review w7891: doc, rustc, fix and `install --path` compile into a target folder too
export const FFU_BUILD_SUBCOMMANDS = new Set(['build', 'test', 'check', 'clippy', 'run', 'bench', 'nextest', 'doc', 'rustc', 'rustdoc', 'fix', 'install', 'b', 't', 'c', 'r', 'd']);

/** "ffu" as a word of its own (`ffu`, `ffu-sim`, `/ffu/`), never inside another (`diffusion`, `buffer_ffu_case`; review w7886). */
const FFU_WORD = /(^|[^a-z0-9_])ffu\d*([^a-z0-9_]|$)/i; // ffu, ffu2, ffu-read

const key = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
export const inside = (p: string, dir: string) => key(p) === key(dir) || key(p).startsWith(key(dir) + '/');

/** Shell words of one simple command, quotes taken off (a rough split: enough to find the program and its first words). */
export function words(seg: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let quote = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (quote) {
      if (c === quote) quote = '';
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += c;
    has = true;
  }
  if (has) out.push(cur);
  return out;
}

/** Words that start a command without being its program: `if cargo test; then`, `! cargo build`, `{ cargo build; }`. */
const KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{', '(']);

/**
 * Programs that run the command after them, with their flags that take a value (review w7891: `nice -n 10 cargo build`,
 * `env -u RUSTFLAGS cargo build`, `/usr/bin/time -l cargo build`, `caffeinate -i cargo build`).
 */
const RUNNERS: Record<string, RegExp | undefined> = {
  time: /^-o$/,
  env: /^(-u|--unset|-C|--chdir|-S|--split-string)$/,
  nice: /^(-n|--adjustment)$/,
  timeout: /^(-s|--signal|-k|--kill-after)$/,
  caffeinate: /^(-t|-w)$/,
  sudo: /^(-u|-g|-C|-D|-h|-p|-U|-r|-t)$/,
  command: undefined,
  exec: /^-a$/,
  nohup: undefined,
};

export const baseName = (x: string) =>
  x
    .replace(/^.*[\\/]/, '')
    .toLowerCase()
    .replace(/\.exe$/, '');

/** The program's index in a command's words: past env assignments, keywords and runners with their flags, and a leading `(`. */
export function programAt(w: string[]): number {
  let i = 0;
  while (i < w.length) {
    const x = w[i].replace(/^\(+/, '');
    if (!x) {
      i++;
      continue;
    }
    if (/^[A-Za-z_]\w*=/.test(x) || /^\$env:\w+=/i.test(x) || KEYWORDS.has(x)) {
      i++;
      continue;
    }
    const b = baseName(x);
    if (b in RUNNERS) {
      const takesValue = RUNNERS[b];
      i++;
      while (w[i] !== undefined && w[i].startsWith('-') && w[i] !== '-') i += takesValue?.test(w[i]) ? 2 : 1;
      if (b === 'timeout' && /^\d/.test(w[i] ?? '')) i++; // its duration
      continue;
    }
    // `rustup run <toolchain> cargo build`
    if (b === 'rustup' && w[i + 1] === 'run') {
      i += 3;
      continue;
    }
    return i;
  }
  return -1;
}

/**
 * A heredoc's body taken out when the program it feeds only reads it as data (python writing a README, cat writing a PR
 * body: the w5920 census's false positives 1 to 5), kept when a shell runs it (`bash <<'EOF'`). Quoted or not.
 */
const HEREDOC = /(^|\n)([^\n]*?)<<-?\s*(['"]?)(\w+)\3([^\n]*)\n([\s\S]*?)\n[ \t]*\4[ \t]*(?=\n|$)/g;
const HEREDOC_RUNNERS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'pwsh', 'powershell', 'ssh', 'eval', 'source', '.', 'xargs', 'sudo']);
export function withoutDataHeredocs(cmd: string): string {
  return cmd.replace(HEREDOC, (m, lead: string, before: string, _q: string, delim: string, after: string) => {
    const seg = before.split(/&&|\|\||[;|(]/).pop()?.trim() ?? '';
    const w = words(seg);
    const at = programAt(w);
    const prog = (at >= 0 ? w[at] : '').replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');
    return HEREDOC_RUNNERS.has(prog) ? m : `${lead}${before}<<'${delim}'${after}\n${delim}`;
  });
}

/** An ffu crate or binary named in cargo's words: `-p ffu-sim`, `--package=ffu-client`, `--bin ffu`. */
const namesFfuCrate = (rest: string[]) =>
  rest.some((x, i) => /^(-p|--package|--bin|--example)$/.test(rest[i - 1] ?? '') ? /^ffu(-|$)/.test(x) : /^(-p|--package=|--bin=)ffu(-|$)/.test(x));

/**
 * The per-command opt-out a brief may order for a measured build outside a slot (an A/B's cold target): FF_FFU_SLOT_FENCE=off
 * as an assignment before a command, or exported, in a command's place (not inside an echo; review w7886). The note hook logs
 * every use (server/ffuSlotBuildHook.ts), so a use no brief ordered shows up.
 */
export function fenceOptedOut(cmd: string): boolean {
  if (!/FF_FFU_SLOT_FENCE/.test(cmd)) return false;
  for (const seg of splitCommands(withoutDataHeredocs(cmd))) {
    const w = words(seg.trim());
    const at = programAt(w);
    const lead = at < 0 ? w : w.slice(0, at);
    if (lead.some((x) => /^\(*FF_FFU_SLOT_FENCE=off$/.test(x))) return true;
    if (at >= 0 && w[at] === 'export' && w.slice(at + 1).includes('FF_FFU_SLOT_FENCE=off')) return true;
  }
  return false;
}

/**
 * A slot set up in a command's place (not a mention in an echo; review w7886): "enter" when its env lines are evaluated
 * (`eval "$(ffu-slot take ...)"`, `source`, `iex`), which cds into the slot; "plain" when ffu-slot only runs (`ffu-slot where`).
 */
export function slotSetup(w: string[], at: number): 'enter' | 'plain' | undefined {
  const prog = baseName(w[at].replace(/^\(+/, ''));
  if (/^ffu-slot(\.cmd)?$/.test(prog)) return /^(where|take)$/.test(w[at + 1] ?? '') ? 'plain' : undefined;
  if (/^(eval|source|\.|invoke-expression|iex)$/.test(prog) && /ffu-slot(\.cmd)?\s+(where|take)\b/.test(w.slice(at + 1).join(' '))) return 'enter';
  return undefined;
}

/** The folder a `git clone` or `gh repo clone` makes, and whether it is ffu by its URL or name (review w7891: a clone into `eng2`). */
const CLONE_VALUE_FLAGS = /^(-b|--branch|--depth|-o|--origin|--reference|-c|--config|-j|--jobs|--separate-git-dir|--template|-u|--upload-pack|--shallow-since|--shallow-exclude)$/;
function cloneAt(w: string[], at: number): { dest: string; ffu: boolean } | undefined {
  const prog = baseName(w[at].replace(/^\(+/, ''));
  let i: number;
  if (prog === 'git' && w[at + 1] === 'clone') i = at + 2;
  else if (prog === 'gh' && w[at + 1] === 'repo' && w[at + 2] === 'clone') i = at + 3;
  else return undefined;
  const args: string[] = [];
  for (; i < w.length && w[i] !== '--'; i++) {
    if (w[i].startsWith('-')) {
      if (CLONE_VALUE_FLAGS.test(w[i])) i++;
      continue;
    }
    args.push(w[i].replace(/\)+$/, ''));
  }
  const url = args[0];
  if (!url) return undefined;
  const dest = args[1] ?? url.replace(/[\\/]+$/, '').replace(/^.*[\\/:]/, '').replace(/\.git$/, '');
  return { dest, ffu: FFU_WORD.test(url) || FFU_WORD.test(dest) };
}

/** The index of cargo's build subcommand in a command's words, or -1. */
function cargoBuildAt(w: string[], at: number): number {
  if (!isCargo(w[at])) return -1;
  let i = at + 1;
  if (w[i]?.startsWith('+')) i++;
  // cargo's own flags before the subcommand; -Z, --config, -C and --color take a value (review w7889: `cargo -C dir build`)
  while (w[i] !== undefined && /^-/.test(w[i]) && !/^--manifest-path/.test(w[i])) i += /^(-Z|--config|-C|--color)$/.test(w[i]) ? 2 : 1;
  // a subshell's closing paren sticks to the word: `(cd ffu && cargo build)` (review w7886)
  return FFU_BUILD_SUBCOMMANDS.has((w[i] ?? '').replace(/\)+$/, '')) ? i : -1;
}

/** Whether the command runs a cargo build in a command's place (any project): ffuTargetGuard's no-slot branch (review w7886). */
export function runsCargoBuild(cmd: string): boolean {
  if (!/cargo/i.test(cmd)) return false;
  for (const seg of splitCommands(withoutDataHeredocs(cmd))) {
    const w = words(seg.trim());
    const at = programAt(w);
    if (at >= 0 && cargoBuildAt(w, at) >= 0) return true;
  }
  return false;
}

const isCargo = (w: string) => /(^|[\\/])cargo(\.exe)?$/i.test(w.replace(/^\(+/, ''));

/** The Cargo.toml folder at or above dir (at most 8 levels), and whether it is ffu's workspace (a member or dependency named `ffu-*`). */
export function cargoProjectIsFfu(dir: string, read: (p: string) => string | undefined = readText): boolean | undefined {
  let d = dir;
  let sawPackage = false;
  for (let i = 0; i < 8; i++) {
    const t = read(path.join(d, 'Cargo.toml'));
    if (t !== undefined) {
      // a comment names nothing (review w7886), and neither does a crate's own name: a lone `cargo new ffu-probe` is no ffu
      // (review w7891); ffu's crates depend on each other or sit under its workspace, which names them
      const toml = t.replace(/#[^\n]*/g, '').replace(/^\s*name\s*=[^\n]*/gm, '');
      // a workspace member named ffu or ffu-* (`members = ["crates/ffu-sim"]`) or a dependency on one (ffu's own workspace: `members = ["crates/*"]`, `ffu-sim = { path = "crates/ffu-sim" }`)
      if (/["/]ffu(-[a-z][\w-]*)?["/]/.test(toml) || /^\s*ffu(-[a-z][\w-]*)?\s*=/m.test(toml)) return true;
      if (/^\s*\[workspace\]/m.test(toml)) return false;
      // a crate that is not ffu: look up for an ffu workspace it belongs to; none above means not ffu (review w7886)
      if (/^\s*\[package\]/m.test(toml)) sawPackage = true;
    }
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  return sawPackage ? false : undefined;
}

function readText(p: string): string | undefined {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

export function resolveIn(base: string | undefined, p: string, env: ShellEnv | undefined): string | undefined {
  const e = expandVars(p, env);
  if (e === undefined) return undefined;
  const q = /^\/[a-zA-Z]\//.test(e) ? `${e[1]}:${e.slice(2)}` : e; // Git Bash /c/x -> c:/x
  if (/^[a-zA-Z]:[\\/]/.test(q) || q.startsWith('/')) return q;
  return base ? path.join(base, q) : undefined;
}

export interface FfuBuild {
  /** The cargo words as written (`cargo test --workspace`). */
  text: string;
  /** The folder it runs in, when the text says (undefined: a `cd` the guard cannot follow). */
  dir?: string;
}

/**
 * The cargo builds of ffu in `cmd` (run in cwd) that run outside `slots` (the machine's `<root>/ffu-sandboxes`). Empty when
 * there are none: no cargo build in a command's place, every one in a slot, or of another Rust project.
 */
export function ffuBuildsOutsideSlots(cmd: string, cwd: string | undefined, slots: string, env?: ShellEnv, read: (p: string) => string | undefined = readText): FfuBuild[] {
  if (!/cargo/i.test(cmd)) return [];
  if (fenceOptedOut(cmd)) return [];
  cmd = withoutDataHeredocs(cmd);
  if (!/cargo/i.test(cmd)) return [];
  const out: FfuBuild[] = [];
  // variables set earlier in the same command: `D=$TMPDIR/ffu; cd $D && cargo test` (review w7886)
  const vars: ShellEnv = { ...env };
  let dir: string | undefined = cwd;
  let known = cwd !== undefined;
  let saidFfu = false;
  // ffu clones made earlier in the same command, whose Cargo.toml the guard cannot read yet (review w7891)
  const clones: string[] = [];
  let pos = 0;
  for (const seg of splitCommands(cmd)) {
    const at0 = cmd.indexOf(seg.trim(), pos);
    if (at0 >= 0) pos = at0 + seg.trim().length;
    const w = words(seg.trim());
    const at = programAt(w);
    // `D=$TMPDIR/ffu` alone, or `export D=...`: later words of the command may use it
    const assigns = at < 0 ? w : w[at] === 'export' ? w.slice(at + 1) : [];
    for (const a of assigns) {
      const m = /^\(*([A-Za-z_]\w*)=(.*)$/.exec(a);
      if (m) vars[m[1]] = expandVars(m[2], vars);
    }
    if (at < 0) continue;
    const setup = slotSetup(w, at);
    if (setup) {
      // the slot's env lines: `cd "$FFU_DIR"` and its target lead into the slots
      const slot = path.join(slots, 'slot');
      vars.FFU_DIR = slot;
      vars.CARGO_TARGET_DIR = path.join(slot, 'target');
      // review w7891's P2: they cd into the slot only when the take worked. A failed take prints `false` (w7899), which
      // stops an `&&` chain; after `;`, `||` or a new line the next command runs where the shell was, and is judged there.
      if (setup === 'enter' && at0 >= 0 && /^[\s)]*&&/.test(cmd.slice(pos))) {
        dir = slot;
        known = true;
      }
      continue;
    }
    const clone = cloneAt(w, at);
    if (clone) {
      const d = resolveIn(dir, clone.dest, vars);
      if (clone.ffu && d) clones.push(d);
      continue;
    }
    const prog = w[at].replace(/^\(+/, '');
    if ((prog === 'cd' || prog === 'pushd' || /^(set-location|sl|push-location)$/i.test(prog)) && w[at + 1] !== undefined) {
      const arg = w.slice(at + 1).find((x) => !x.startsWith('-'))?.replace(/\)+$/, '');
      if (arg !== undefined) {
        if (FFU_WORD.test(arg)) saidFfu = true;
        const r = resolveIn(dir, arg, vars);
        dir = r;
        known = r !== undefined;
      }
      continue;
    }
    const i = cargoBuildAt(w, at);
    if (i < 0) continue;
    const rest = w.slice(i);
    let here = known ? dir : undefined;
    // `cargo -C <dir> build`, or `-C<dir>` as one word (review w7891), runs in that folder
    for (let j = at + 1; j < i; j++) {
      const c = w[j] === '-C' ? w[j + 1] : /^-C./.test(w[j]) ? w[j].slice(2) : undefined;
      if (c === undefined) continue;
      if (FFU_WORD.test(c)) saidFfu = true;
      here = here !== undefined || /^[/~$]|^[a-zA-Z]:/.test(c) ? resolveIn(here, c, vars) : undefined;
      break;
    }
    if (/^(install)$/.test(rest[0])) {
      // `cargo install <name>` builds a crate from the registry in a folder of its own; `--path <dir>` builds that folder
      const pi = rest.findIndex((x) => x === '--path' || x.startsWith('--path='));
      if (pi < 0) continue;
      const pp = rest[pi].includes('=') ? rest[pi].slice(rest[pi].indexOf('=') + 1) : rest[pi + 1];
      if (pp && FFU_WORD.test(pp)) saidFfu = true;
      here = pp ? resolveIn(here, pp, vars) : undefined;
    }
    const mi = rest.findIndex((x) => x === '--manifest-path' || x.startsWith('--manifest-path='));
    if (mi >= 0) {
      const mp = rest[mi].includes('=') ? rest[mi].slice(rest[mi].indexOf('=') + 1) : rest[mi + 1];
      const r = mp ? resolveIn(here, mp, vars) : undefined;
      here = r ? path.dirname(r) : undefined;
      if (mp && FFU_WORD.test(mp)) saidFfu = true;
    }
    const text = w.slice(at, at + 8).join(' ').replace(/\)+$/, '');
    if (here !== undefined) {
      if (inside(here, slots)) continue;
      const ffu = cargoProjectIsFfu(here, read);
      // no Cargo.toml where it runs: ffu only in an ffu clone made earlier in the same command; a folder that does not exist
      // yet otherwise (`cargo new ffu-probe && cd ffu-probe && cargo run`, review w7891) is not ffu, whatever its name
      if (ffu === false || (ffu === undefined && !clones.some((c) => inside(here!, c)))) continue;
    } else {
      // a folder the text cannot resolve (a shell variable set in an earlier command, `$B/slot$n/ffu`): refused only when
      // cargo names an ffu crate, since a folder name alone proved nothing (census case 6, a probe crate in fake slotN/ffu folders)
      if (key(seg).includes(key(slots) + '/')) continue;
      if (!namesFfuCrate(rest) && !(mi >= 0 && saidFfu)) continue;
    }
    out.push({ text, ...(here !== undefined ? { dir: here } : {}) });
  }
  return out;
}

export interface FfuSlotFenceContext {
  env?: ShellEnv;
  /** The machine's worker install folder (where ffu-sandboxes/ is). */
  root?: string;
  /** The worker's session (FF_SESSION_ID): a slot's holder. */
  session?: string;
  /** Default: whether `ffu-slot` is on env.PATH. */
  hasFfuSlot?: () => boolean;
  /** Default: read slots.json for the session's slots. */
  holds?: () => boolean;
  read?: (p: string) => string | undefined;
}

/** Whether the `ffu-slot` command is on the PATH (the shim the daemon writes beside ff-leftovers). */
export function ffuSlotOnPath(env: ShellEnv | undefined): boolean {
  const p = env?.PATH ?? env?.Path ?? '';
  for (const d of p.split(path.delimiter)) {
    if (!d) continue;
    for (const f of ['ffu-slot', 'ffu-slot.cmd']) if (fs.existsSync(path.join(d, f))) return true;
  }
  return false;
}

/** The escapes: whether this worker on this machine is fenced at all. */
export function ffuSlotFenced(ctx: FfuSlotFenceContext): boolean {
  if (!ctx.root || !ctx.session) return false;
  if (ctx.env?.[MEDIUM_AGENT_VAR] === 'on') return false;
  if (!fs.existsSync(path.join(ctx.root, FFU_SLOTS_DIR))) return false;
  if (!(ctx.hasFfuSlot ?? (() => ffuSlotOnPath(ctx.env)))()) return false;
  return true;
}

function holdsSlot(ctx: FfuSlotFenceContext): boolean {
  if (ctx.holds) return ctx.holds();
  return heldSlots(readSlotState(ctx.root!), ctx.session!).length > 0;
}

const branchHint = '<your branch>';

export function ffuSlotRefusal(build: FfuBuild): string {
  return (
    `w5920: refused: \`${build.text}\` builds ffu outside an ffu slot${build.dir ? ` (in ${build.dir.replace(/\\/g, '/')})` : ''}, and you hold none. ` +
    `ffu builds only in a slot, whose warm target is shared: take one with \`eval "$(ffu-slot take --branch ${branchHint})"\`, ` +
    `then build in its checkout, chained with \`&&\` (a failed take prints \`false\`, which stops the chain). If none is free (exit 4), wait for one: \`ffu-slot take --wait 9 --branch ${branchHint}\` ` +
    `(it looks every 30 s), or call blocked_on with ffu_slot: true, end your turn and take when resumed. Never build ffu in your temp folder or a ` +
    `clone of your own: their targets filled LothDesktop on 2026-11-25 (w5885). A light clone with no cargo build is fine. ` +
    `ff-factory docs/ffu-sandboxes.md.`
  );
}

/** Why the command is refused, or undefined (w5920). Only when the fence is on (config ffuSlotFence, server/guard.ts). */
export function checkFfuBuildOutsideSlot(cmd: string, cwd: string | undefined, ctx: FfuSlotFenceContext): string | undefined {
  if (!/cargo/i.test(cmd)) return undefined;
  try {
    if (!ctx.root) return undefined;
    // w8597 (fifth review): a holder the daemon freed while others waited is not told until its next take; a cargo it starts in
    // that checkout, now another's or released, is refused like a git write there (slotWriteRefusal)
    // sixth review: also a slot checkout the command names (`cd <slot>/ffu && cargo`, `--manifest-path <slot>/ffu/...`), in any
    // spelling (Windows, forward slashes, Git Bash): its slot id is read from the name and the checkout built from this root
    if (ffuSlotFenced(ctx) && /(^|[\s;&|(])cargo(\.exe)?(\s|$)/i.test(cmd)) {
      // seventh review: only where the command goes (cd, pushd, -C, --manifest-path), not any path it mentions; after a cd the
      // shell's folder is not judged, so `cd <own slot>/ffu && cargo` from a freed slot passes
      // eighth review: cargo's own -C only (not git's or tar's), and an absolute path only under this install's root
      const goes = [...cmd.matchAll(/(?:\b(?:cd|pushd)\s+|\bcargo(?:\.exe)?\b[^;&|]*?\s-C\s+|--manifest-path(?:=|\s+))["']?([^"'\s;&|)]+)/g)].map((m) => m[1]!);
      const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\/([a-z])\//i, '$1:/').toLowerCase();
      const ours = (g: string) => !(path.isAbsolute(g) || /^\/[a-z]\//i.test(g)) || norm(g).startsWith(norm(ctx.root!).replace(/\/*$/, '/'));
      const named = goes.filter(ours).flatMap((g) => [...g.matchAll(/ffu-sandboxes[\\/]+(slot\d+)(?![\w-])/gi)].map((m) => path.join(ctx.root!, FFU_SLOTS_DIR, m[1]!.toLowerCase(), 'ffu')));
      // eighth review: `eval "$(ffu-slot take|where ...)"` moves the shell into the session's own slot too (tempDelete's ffuSlotAsCd)
      const moved = /(^|[\s;&|(])(cd|pushd)\s/.test(cmd) || /\beval\s+"\$\(ffu-slot\s+(?:where|take)\b/.test(cmd);
      for (const dir of [...(cwd && !moved ? [cwd] : []), ...named]) {
        const other = slotWriteRefusal(dir, ctx.session, '`cargo`');
        if (other && !/\bon branch \S+ in ffu slot\b/.test(other)) return other;
      }
    }
    const builds = ffuBuildsOutsideSlots(cmd, cwd, path.join(ctx.root, FFU_SLOTS_DIR), ctx.env, ctx.read);
    if (!builds.length) return undefined;
    if (!ffuSlotFenced(ctx) || holdsSlot(ctx)) return undefined;
    return ffuSlotRefusal(builds[0]);
  } catch {
    // a bug in the fence must not lock a worker out of its shell
    return undefined;
  }
}
