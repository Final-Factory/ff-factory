/**
 * The game ports' firewall on Linux and macOS (w8274, following w8248's Windows rules; docs/worker-install.md "The game
 * ports on Linux and macOS (w8274)"). lothsahn: "we should still lock down external access of the worker stuff like ssh and
 * game port... make sure that any changes that we fix apply to all daemons across all operating systems as agreed."
 *
 * Inbound UDP 7777-9999 (UnityTransport: the Unity editor's play mode and the player slots, audit w8243) is dropped unless it
 * comes from the tailnet or loopback, on every network: Linux and macOS have no network profile to tell home from public.
 * macOS: the pf anchor com.apple/ffw.gameports, loaded at boot and hourly by the LaunchDaemon com.finalfactory.gameports.
 * Linux: the nftables table inet ffw_gameports, loaded by ffw-gameports.service at boot and ffw-gameports.timer hourly.
 * Made by root (gamePortsStep.sh, through sudo, the script on its command line as baselineStep.sh is) and read back here
 * unelevated from the loader's world-readable `status`.
 *
 * Rollout (lothsahn's lockout rule): an install or update puts it in only when asked (`--game-ports`, or the `game-ports`
 * command); once a machine has it, every install or update with a terminal or as root keeps it current. Every machine gets
 * it only after lothsahn's go, in a PR of its own.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gamePortsDir, gamePortsState as stateWithSha, readGamePorts as readWithSha } from '../../machine/gamePorts.ts';

// The read side lives in machine/ (the daemon reads it); the installer has the step script, so it says stale too.
export * from '../../machine/gamePorts.ts';

export const GAME_PORTS_STEP_SRC = path.join(import.meta.dirname, 'gamePortsStep.sh');

/** The step's text and its SHA-256 (the version the step records in its folder). */
export function gamePortsStep(src = GAME_PORTS_STEP_SRC): { script: string; sha: string } {
  const script = fs.readFileSync(src, 'utf8');
  return { script, sha: crypto.createHash('sha256').update(script).digest('hex') };
}

/** sudo's arguments: the step's text on its command line, read here from this install's own code; /bin/sh by its full path. */
export function gamePortsStepArgs(action: 'add' | 'remove', step = gamePortsStep()): string[] {
  return ['--', '/bin/sh', '-c', step.script, 'ffw-game-ports', action, ...(action === 'add' ? [step.sha] : [])];
}

/** Runs the root step through sudo (its password from the terminal, or none as root). Resolves to its exit code. */
export function runGamePortsStep(action: 'add' | 'remove', o: { sudoFlags?: string[] } = {}): Promise<number> {
  const args = gamePortsStepArgs(action);
  return new Promise((resolve) => {
    const child = spawn('/usr/bin/sudo', [...(o.sudoFlags ?? []), '-p', 'The game ports, tailnet only (w8274): password for %u: ', ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('error', () => resolve(127));
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

/** machine/gamePorts.ts gamePortsState, against this install's own step (stale when another version is in place). */
export function gamePortsState(platform: NodeJS.Platform = process.platform, sha = gamePortsStep().sha, read?: (p: string) => string | undefined, exists?: (p: string) => boolean): 'current' | 'stale' | 'missing' {
  return stateWithSha(platform, sha, read, exists);
}

/** machine/gamePorts.ts readGamePorts, against this install's own step. */
export function readGamePorts(platform: NodeJS.Platform = process.platform, read?: (p: string) => string | undefined, exists?: (p: string) => boolean, now = Date.now(), sha?: string): string | undefined {
  if (!gamePortsDir(platform)) return undefined;
  let s: string;
  try {
    s = sha ?? gamePortsStep().sha;
  } catch {
    return 'unread (no step script)';
  }
  return readWithSha(platform, read, exists, now, s);
}
