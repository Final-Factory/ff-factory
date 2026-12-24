// w10067: check npm for a newer @anthropic-ai/claude-agent-sdk, update package.json + package-lock.json, and keep
// shared/machineBaseline.ts's PINNED_TOOLS.*.claude equal to the SDK's claudeCodeVersion. Run daily by
// .github/workflows/claude-sdk-update.yml so new Claude Code releases (and updated opus/sonnet aliases) arrive
// automatically through a normal CI-gated PR and auto-deploy.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SDK_PKG = '@anthropic-ai/claude-agent-sdk';
const PIN_RE = /(const UNIX_PINS\s*=\s*\{[^}]*\bclaude:\s*')([^']+)(')/;

/** Compare two dotted numeric semver strings (major.minor.patch): true when `latest` is strictly newer than `current`. */
export function isNewerSemver(latest: string, current: string): boolean {
  const parse = (v: string) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim())?.slice(1, 4).map(Number);
  const a = parse(latest);
  const b = parse(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

/** Update `UNIX_PINS.claude` in shared/machineBaseline.ts to `claudeCodeVersion`. */
export function syncClaudePin(baselineSource: string, claudeCodeVersion: string): { updated: string; changed: boolean; from: string } {
  const m = PIN_RE.exec(baselineSource);
  if (!m) throw new Error('shared/machineBaseline.ts: could not find UNIX_PINS.claude pin');
  const from = m[2]!;
  if (from === claudeCodeVersion) return { updated: baselineSource, changed: false, from };
  const updated = baselineSource.replace(PIN_RE, `$1${claudeCodeVersion}$3`);
  return { updated, changed: true, from };
}

export function lockedSdkVersion(root: string): string {
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, { version?: string }>;
  };
  const v = lock.packages?.[`node_modules/${SDK_PKG}`]?.version;
  if (!v) throw new Error(`package-lock.json: missing packages["node_modules/${SDK_PKG}"].version`);
  return v;
}

function main(argv: string[]) {
  const root = path.resolve(import.meta.dirname, '..');
  const checkOnly = argv.includes('--check');
  const verIdx = argv.indexOf('--version');
  const requested = verIdx >= 0 ? argv[verIdx + 1] : undefined;

  const current = lockedSdkVersion(root);
  const latest = (requested ?? execFileSync('npm', ['view', SDK_PKG, 'version'], { cwd: root, encoding: 'utf8' })).trim();

  if (!isNewerSemver(latest, current)) {
    console.log(JSON.stringify({ changed: false, current, latest }));
    return;
  }
  if (checkOnly) {
    console.log(JSON.stringify({ changed: false, updateAvailable: true, current, latest }));
    return;
  }

  execFileSync('npm', ['install', '--no-audit', '--no-fund', `${SDK_PKG}@^${latest}`], { cwd: root, stdio: 'inherit' });
  const sdkPkgPath = path.join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'package.json');
  const sdkPkg = JSON.parse(fs.readFileSync(sdkPkgPath, 'utf8')) as { version: string; claudeCodeVersion?: string };
  if (!sdkPkg.claudeCodeVersion) throw new Error(`${sdkPkgPath}: missing claudeCodeVersion`);

  const baselinePath = path.join(root, 'shared', 'machineBaseline.ts');
  const before = fs.readFileSync(baselinePath, 'utf8');
  const pin = syncClaudePin(before, sdkPkg.claudeCodeVersion);
  if (pin.changed) fs.writeFileSync(baselinePath, pin.updated, 'utf8');

  console.log(JSON.stringify({ changed: true, from: current, to: sdkPkg.version, claudeFrom: pin.from, claudeTo: sdkPkg.claudeCodeVersion }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2));
}
