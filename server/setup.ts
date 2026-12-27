// One-time host setup: the sandbox root and the base clone every worktree hangs off.
// Safe to re-run; each step is skipped when already done.
import fs from 'node:fs';
import path from 'node:path';
import { configPath, loadConfig } from './config.ts';
import { githubStep, readToken } from './githubStep.ts';
import { copyTree, run } from './proc.ts';

const cfg = loadConfig();
const base = cfg.repo.basePath;
fs.mkdirSync(cfg.sandboxRoot, { recursive: true });
fs.mkdirSync(cfg.dataDir, { recursive: true });

// w11642: with this portal's vault token first, then, logged, with the login this computer has. On a new portal the vault is
// empty until its people add their tokens: a private repository then needs that login, or this again once they have.
const github = (step: string, args: string[], timeoutMs?: number) =>
  githubStep({ step: `setup: ${step}`, log: (l) => console.log(l), token: () => readToken(configPath()) }, (env) => run('git', args, { env, timeoutMs }), (r) => r.code === 0);
/** The same, for a step the set-up cannot go on without. */
async function mustGithub(step: string, args: string[], timeoutMs: number) {
  const r = await github(step, args, timeoutMs);
  if (r.code !== 0) throw new Error(`git ${args[0] === '-C' ? args[2] : args[0]} failed (${r.code}): ${(r.stderr || r.stdout).trim().split('\n').slice(-6).join('\n')}`);
}

if (!fs.existsSync(path.join(base, '.git'))) {
  const args = ['clone', '--progress', '--no-checkout'];
  // Copy objects from an existing local clone instead of downloading them. --dissociate makes the
  // base independent afterwards, so a gc in the (protected) reference repo can never corrupt it.
  if (cfg.repo.referenceRepo && fs.existsSync(path.join(cfg.repo.referenceRepo, '.git'))) {
    args.push('--reference', cfg.repo.referenceRepo, '--dissociate');
  }
  args.push(cfg.repo.url, base);
  console.log(`git ${args.join(' ')}`);
  await mustGithub('clone the base', args, 4 * 60 * 60_000);
  // --reference does not cover LFS; copy the reference's LFS store so checkout does not re-download it.
  const refLfs = cfg.repo.referenceRepo && path.join(cfg.repo.referenceRepo, '.git', 'lfs', 'objects');
  if (refLfs && fs.existsSync(refLfs)) {
    console.log(`copying LFS objects from ${refLfs}`);
    fs.mkdirSync(path.join(base, '.git', 'lfs'), { recursive: true });
    await copyTree(refLfs, path.join(base, '.git', 'lfs', 'objects'));
  }
} else {
  console.log(`base clone exists: ${base}`);
}

await run('git', ['-C', base, 'lfs', 'install', '--local']);
await mustGithub('fetch the base', ['-C', base, 'fetch', '--prune', 'origin'], 60 * 60_000);
const branch = cfg.defaultBase.replace(/^origin\//, '');
// The checkout downloads the LFS files, so it can ask for a login too.
await github('check out the base', ['-C', base, 'checkout', '--detach', `origin/${branch}`]);
console.log(`base clone at origin/${branch}`);

console.log('setup done.');
