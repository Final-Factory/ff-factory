/** w11793: the three ways a worker's merge asks the game review: ff-pr merge, a worker's own gh pr merge, and what each answer does (docs/game-review.md, "The merge"). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOKEN_ENV } from '../machine/daemonRpc.ts';
import { gameGate, gameReviewRefusal } from '../machine/gameReviewGate.ts';
import { prMain, type PrDeps } from '../machine/prFlow.ts';
import { makeGhEvidence } from './guard.ts';

const GAME = 'Final-Factory/FinalFactory';
const FFU = 'Final-Factory/ffu';
const HEAD = '1'.repeat(40);
const ENV = { [TOKEN_ENV]: 't' };
const HOLD = { hold: true, wait: true, why: 'Ship.cs changes the game' };

/** ff-pr merge of a green pull request, with git, GitHub and the portal faked. */
function ffPr(repo: string, portal: (b: Record<string, unknown>) => unknown, env: NodeJS.ProcessEnv = ENV) {
  let said = '';
  let merged = 0;
  const asked: unknown[] = [];
  const d: PrDeps = {
    run: (cmd, args) => {
      const line = args.join(' ');
      const ok = (v: unknown) => ({ code: 0, out: typeof v === 'string' ? v : JSON.stringify(v), err: '' });
      if (cmd === 'py') return ok('evidence-gate: PASS');
      if (cmd !== 'gh') return ok(/rev-parse --abbrev-ref|branch --show-current|symbolic-ref/.test(line) ? 'pr' : /rev-parse/.test(line) ? HEAD : '');
      if (line.startsWith('pr view')) return ok({ number: 7, url: `https://github.com/${repo}/pull/7`, headRefOid: HEAD, headRefName: 'pr', mergeable: 'MERGEABLE', state: 'OPEN', baseRefName: 'master' });
      if (line.startsWith('run list')) return ok([{ databaseId: 1, workflowName: 'ci', status: 'completed', conclusion: 'success', createdAt: '2026-12-27T10:04:15Z' }]);
      if (line.startsWith('pr merge')) merged++;
      return ok('');
    },
    write: (s) => void (said += s),
    sleep: () => {},
    evidenceScript: () => 'pr_evidence.py',
    python: 'py',
    env,
    clashPortal: (b) => {
      if (b.op !== 'game-review') return { on: false };
      asked.push(b);
      return portal(b) as object;
    },
  };
  const code = prMain(['merge'], d);
  return { code, said, merged, asked };
}

test('w11793: ff-pr merge asks for a game pull request and merges only what the review lets through', () => {
  const held = ffPr(GAME, () => HOLD);
  assert.deepEqual([held.code, held.merged, held.asked], [1, 0, [{ op: 'game-review', repo: GAME, pr: 7 }]], held.said);
  assert.match(held.said, /held by the game review \(w11793\): Ship\.cs changes the game.*end your turn/);
  const pass = ffPr(GAME, () => ({ hold: false, why: 'tests only' }));
  assert.deepEqual([pass.code, pass.merged], [0, 1], pass.said);
  const down = ffPr(GAME, () => { throw new Error('connect ECONNREFUSED'); });
  assert.deepEqual([down.code, down.merged], [1, 0]);
  assert.match(down.said, /Try again in a minute/);
});

test("w11793: ff-pr merge asks nothing for another repository, nor in a person's own shell", () => {
  for (const r of [ffPr(FFU, () => HOLD), ffPr(GAME, () => HOLD, {})]) assert.deepEqual([r.merged, r.asked], [1, []], r.said);
});

test("w11793: a worker's own gh pr merge is refused the same way, after its evidence check", async () => {
  let asked = 0;
  const make = (evidence: string, repo = GAME) =>
    makeGhEvidence({
      prUrl: () => `https://github.com/${repo}/pull/7`, appDir: '/d', log: () => undefined, refresh: () => undefined, exists: () => true,
      run: () => ({ status: evidence === 'PASS' ? 0 : 1, stdout: `evidence-gate: ${evidence}\n- no line`, stderr: '' }),
      gameReview: async (r: string, n: number) => (asked++, `held ${r}#${n}`),
    } as never)('7', undefined, '/w', { FF_WORKER_ROOT: '/w', PATH: process.env.PATH ?? '' });
  assert.equal(await make('PASS'), `held ${GAME}#7`);
  assert.doesNotMatch((await make('FAIL')) ?? '', /^held/);
  assert.equal(asked, 1);
});

test('w11793: what each answer of the portal does', async () => {
  assert.deepEqual(gameGate('r#1', { hold: false }), {});
  assert.ok(gameGate('r#1', new Error('timeout')).refusal);
  assert.ok(gameGate('r#1', new Error('pr_clash is not available')).note, 'a portal from before the check');
  const call = (async () => HOLD) as never;
  assert.match((await gameReviewRefusal(GAME, 7, ENV, call))!, /held by the game review/);
  assert.equal(await gameReviewRefusal(FFU, 7, ENV, call), undefined);
  assert.equal(await gameReviewRefusal(GAME, 7, {}, call), undefined);
});
