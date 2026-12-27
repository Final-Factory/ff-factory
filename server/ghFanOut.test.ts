// w9813: commands that fan GitHub calls out in parallel are refused before they run; ff-runs reads history in one call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fanOutRefusal, resolveScript, scriptsOf } from './ghFanOut.ts';
import { parseRunsArgs, runsMain } from '../machine/ghRuns.ts';

// The script w9805's worker ran on 2026-12-18 at 14:38 UTC, in its shape (eight threads of urllib on api.github.com).
const PRJOBS = `import json, os, urllib.request
from concurrent.futures import ThreadPoolExecutor
TOKEN = os.environ['GH_TOKEN']
def jobs(run_id):
    req = urllib.request.Request(f'https://api.github.com/repos/Final-Factory/FinalFactory/actions/runs/{run_id}/jobs', headers={'Authorization': 'Bearer ' + TOKEN})
    return json.load(urllib.request.urlopen(req))
with ThreadPoolExecutor(8) as ex:
    out = list(ex.map(jobs, ids))
`;

test('the 2026-12-18 script is refused, by its file and inline', () => {
  const files: Record<string, string> = { '/tmp/ffa-1/prjobs.py': PRJOBS };
  const read = (f: string) => files[f.replace(/\\/g, '/')];
  const why = fanOutRefusal('python "$TMPDIR/prjobs.py" pr.tsv', { TMPDIR: '/tmp/ffa-1' }, '/work', read);
  assert.match(why ?? '', /prjobs\.py calls GitHub in parallel \((ThreadPoolExecutor|concurrent\.futures)\).*ff-runs/);
  assert.match(fanOutRefusal(`python - <<'EOF'\n${PRJOBS}EOF`) ?? '', /this command calls GitHub in parallel/);
});

test('other parallel shapes are refused: xargs -P, GNU parallel, gh in the background in a loop, subprocess gh in a pool', () => {
  assert.ok(fanOutRefusal('cut -f1 runs.tsv | xargs -P 8 -I{} gh api repos/o/r/actions/runs/{}/jobs'));
  assert.ok(fanOutRefusal('parallel -j8 gh run view {} --log ::: $(cat ids)'));
  assert.ok(fanOutRefusal('for id in $(cat ids); do gh api repos/o/r/actions/runs/$id/jobs > $id.json & done; wait'));
  assert.ok(fanOutRefusal('python3 -c "from multiprocessing import Pool; import subprocess; Pool(8).map(lambda i: subprocess.run([\'gh\',\'api\',i]), ids)"'));
});

test('sequential and non-GitHub work is left alone', () => {
  assert.equal(fanOutRefusal('for id in $(cat ids); do gh api repos/o/r/actions/runs/$id/jobs > $id.json; done'), undefined);
  assert.equal(fanOutRefusal('gh run list -L 400 --json databaseId'), undefined);
  assert.equal(fanOutRefusal('python -c "from concurrent.futures import ThreadPoolExecutor; ThreadPoolExecutor(8).map(print, range(9))"'), undefined);
  assert.equal(fanOutRefusal('ff-runs -R Final-Factory/FinalFactory -L 400 --jobs'), undefined);
  assert.equal(fanOutRefusal('npm test & gh pr view 3'), undefined);
  // 2026-12-18 17:58 UTC, live: a grep in FF Factory's own repo was refused, the file it searched read as a script it runs.
  const daemon = (f: string) => (f.endsWith('daemon.ts') ? 'await Promise.all(xs.map((x) => run(["gh", "api", x])))' : undefined);
  assert.equal(fanOutRefusal('grep -n "installRunsShim" -A25 machine/daemon.ts | head -20', {}, '/w', daemon), undefined);
  assert.equal(fanOutRefusal('cat machine/daemon.ts; sed -n 1,9p machine/daemon.ts', {}, '/w', daemon), undefined);
  assert.equal(fanOutRefusal('grep -n "Promise.all" server/x.ts; gh pr view 1'), undefined, 'code words in a plain command are its arguments');
  assert.ok(fanOutRefusal('node machine/daemon.ts', {}, '/w', daemon), 'running it is still read');
  assert.equal(fanOutRefusal('node --test server/ghFanOut.test.ts', {}, '/w', () => PRJOBS), undefined, 'a test file holds fan-outs as data');
});

test('scriptsOf and resolveScript: the files a command runs, as the shell would find them', () => {
  assert.deepEqual(scriptsOf('python "$TMPDIR/a.py" x && node ./b.mjs; bash c.sh'), ['$TMPDIR/a.py', './b.mjs', 'c.sh']);
  assert.deepEqual(scriptsOf('uv run -q --no-project --with pillow --with imageio-ffmpeg python3 "$TMPDIR/s.py" a.ts'), ['$TMPDIR/s.py', 'a.ts']);
  assert.deepEqual(scriptsOf('timeout 60 node --import ./scripts/testEnv.ts --test x.test.ts'), ['./scripts/testEnv.ts', 'x.test.ts']);
  assert.deepEqual(scriptsOf('FOO=1 ./run.sh && /usr/bin/python3 -u t.py'), ['./run.sh', 't.py']);
  assert.deepEqual(scriptsOf('grep -rn gh a.py b.ts | wc -l; cat c.sh; git diff -- d.py; code e.js'), []);
  assert.equal(resolveScript('/v/ffw/tmp/a.py', {}, undefined, 'win32'), 'v:/ffw/tmp/a.py');
  assert.equal(resolveScript('$TMPDIR/a.py', { TMPDIR: '/tmp/ffa-1' }, '/w', 'linux'), '/tmp/ffa-1/a.py');
  assert.equal(resolveScript('b.py', {}, '/w', 'linux'), '/w/b.py');
  assert.equal(resolveScript('$NOPE/a.py', {}, '/w'), undefined);
});

test('ff-runs: its arguments, one portal call for runs and jobs, and the page-by-page fallback', async () => {
  assert.deepEqual(parseRunsArgs(['-R', 'Final-Factory/ffu', '-L', '5000', '--jobs']), { repo: 'Final-Factory/ffu', limit: 1000, jobs: true, fresh: false, tsv: false });
  assert.ok('error' in parseRunsArgs(['-L', '5']));
  const ops: string[] = [];
  let printed = '';
  const code = await runsMain(['-R', 'Final-Factory/ffu', '-L', '3', '--jobs'], {
    rpc: async (op, body) => {
      ops.push(`${op} ${JSON.stringify(body)}`);
      return op === 'gh/runs' ? { runs: [{ id: 1 }, { id: 2 }, { id: 3 }] } : { jobs: { 1: [], 2: [], 3: [] } };
    },
    gh: () => assert.fail('no gh when the portal answers'),
    write: (s) => (printed += s),
    warn: () => {},
  });
  assert.equal(code, 0);
  assert.deepEqual(ops, ['gh/runs {"repo":"Final-Factory/ffu","limit":3}', 'gh/jobs {"repo":"Final-Factory/ffu","runs":[1,2,3]}']);
  assert.equal(JSON.parse(printed).runs.length, 3);
  const calls: string[] = [];
  let tsv = '';
  await runsMain(['-R', 'Final-Factory/ffu', '-L', '150', '--tsv'], {
    gh: (args) => {
      calls.push(args[1]);
      const page = Number(/[?&]page=(\d+)/.exec(args[1])![1]);
      return { code: 0, out: JSON.stringify({ workflow_runs: Array.from({ length: page === 1 ? 100 : 80 }, (_, i) => ({ id: page * 1000 + i })) }), err: '' };
    },
    write: (s) => (tsv += s),
    warn: () => {},
  });
  assert.equal(calls.length, 2, 'one page after another');
  assert.equal(tsv.trim().split('\n').length, 150);
});
