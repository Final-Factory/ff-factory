import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run } from './proc.ts';
import { isSlotRepo, isWorktree } from '../machine/slotRepo.ts';
import { until, repos, SETTINGS, pool, ready } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests: a slot repo conversion at a placement that hangs or throws never stops the placement (w5614).
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 * Split out of machineSandboxesSlotRepos.test.ts (w7770), to keep each file well under the Windows shard's 180 s cap.
 */

for (const how of ['hangs', 'throws'] as const) {
  test(`w5614: a conversion at a placement that ${how} never stops the placement: the switch goes on with a whole worktree`, async (t) => {
    const r = repos();
    t.after(r.cleanup);
    const { p, events } = pool(r, { liveAgents: () => 1 });
    await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
    await ready(p, 'sb1');
    const dir = path.join(r.sbRoot, 'sb1');
    // create's provision ends ready before its busy mark is cleared: a switch in that gap rightly skips the conversion.
    await until('sb1 not busy', () => !(p as unknown as { busy: Set<string> }).busy.has('sb1'));
    p.configure(SETTINGS(r.sbRoot, { slotRepos: 'all' }));
    const inner = p as unknown as { convertAtPlacementMs: number; d: { git: (a: string[], o?: { signal?: AbortSignal; timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }> } };
    // A throw needs no timeout; a hang needs one long enough to reach the planted fetch (Windows CI's git took over 300 ms
    // before it, run 45833036898: "timed out after 0 s" with the step never reached).
    inner.convertAtPlacementMs = how === 'hangs' ? 15_000 : 3 * 60_000;
    const real = inner.d.git;
    let reached = false;
    // The refs fetch into .git.new, after .git.new is written and before the swap: the worst place to be cut.
    inner.d.git = async (a, o) => {
      if (!a.includes('fetch') || !a.some((x) => x.endsWith('.git.new'))) return real(a, o);
      reached = true;
      if (how === 'throws') throw new Error('planted failure');
      // A hang: it ends only when the pool aborts it, as a killed git process would.
      return new Promise((res) => o?.signal?.addEventListener('abort', () => res({ code: 1, stdout: '', stderr: 'killed' })));
    };
    await p.tick();
    const before = { worktree: isWorktree(dir), blocker: (p as unknown as { convertBlocker: (r: unknown) => string | undefined; recs: Map<string, unknown> }).convertBlocker((p as unknown as { recs: Map<string, unknown> }).recs.get('sb1')) };
    const res = await p.switch('sb1', 'sandbox/placed', 'origin/master');
    assert.ok(reached, `the planted step ran: ${JSON.stringify({ before, now: { worktree: isWorktree(dir), slot: isSlotRepo(dir) }, events })}`);
    assert.equal(res.to, 'sandbox/placed', 'the placement went on');
    assert.ok(isWorktree(dir), 'still a whole worktree');
    assert.equal(fs.existsSync(path.join(dir, '.git.new')), false, 'no half-made git folder left');
    assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/placed');
    assert.equal(p.list()[0].status, 'ready');
    assert.ok(events.some((e) => /sb1: could not become a slot repo/.test(e.text)), JSON.stringify(events));
    assert.ok(events.some((e) => /placements skip the conversion for 6 h/.test(e.text)), JSON.stringify(events));
    // w6086 finding 1: the next placement does not try again (it would hold that worker up too) ...
    inner.d.git = real;
    await p.switch('sb1', 'sandbox/placed2', 'origin/master');
    assert.ok(isWorktree(dir), 'backed off: the next placement leaves it');
    assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/placed2');
    // ... and once the back-off is past, a placement converts it.
    (p as unknown as { convertFailedAt: Map<string, number> }).convertFailedAt.clear();
    await p.switch('sb1', 'sandbox/placed3', 'origin/master');
    assert.ok(isSlotRepo(dir), 'converted at a placement after the back-off');
    assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/placed3');
  });
}
