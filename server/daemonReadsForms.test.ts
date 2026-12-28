import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sandboxGuard } from './guard.ts';

/**
 * w11785 (from w11666's 24-hour count of guard refusals): the six harmless forms of a daemon-folder read that were refused pass, on
 * each OS's layout, and every write, run and closed file stays refused in those forms too. docs/portal-logs.md lists both.
 */

const reason = async (g: ReturnType<typeof sandboxGuard>, tool_name: string, tool_input: unknown): Promise<string | undefined> => {
  const input = { hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 'x', session_id: 's', transcript_path: '', cwd: '' };
  const r = (await g(input as never, 'x', { signal: new AbortController().signal })) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } };
  return r.hookSpecificOutput?.permissionDecision === 'deny' ? (r.hookSpecificOutput.permissionDecisionReason ?? 'no reason') : undefined;
};
const passes = async (g: ReturnType<typeof sandboxGuard>, tool: string, command: string) => assert.equal(await reason(g, tool, { command }), undefined, command);
const refused = async (g: ReturnType<typeof sandboxGuard>, tool: string, command: string) => assert.ok(await reason(g, tool, { command }), `passes: ${command}`);

const guardOf = (o: { platform: NodeJS.Platform; home: string; root: string; daemon: string; temp: string }) => () =>
  sandboxGuard({
    sandboxId: 'slot1',
    sandboxPath: `${o.root}/sandboxes/slot1`,
    protectedPaths: [o.daemon],
    workerRoot: o.root,
    daemonReads: { dir: o.daemon, root: o.root },
    platform: o.platform,
    home: o.home,
    env: { TMPDIR: o.temp },
    prBase: () => undefined,
    evidence: () => undefined,
  });
const win = guardOf({ platform: 'win32', home: 'C:/Users/loth', root: 'V:/ffw', daemon: 'D:\\work\\ffw\\daemon', temp: 'V:/ffw/tmp/ffa-1' });
const mac = guardOf({ platform: 'darwin', home: '/Users/m5', root: '/Users/m5/ffw', daemon: '/Users/m5/.ff-factory', temp: '/Users/m5/ffw/tmp/ffa-1' });
const linux = guardOf({ platform: 'linux', home: '/home/w', root: '/home/w/ffw', daemon: '/home/w/ffw/daemon', temp: '/home/w/ffw/tmp/ffa-1' });

/** Each OS's guard, its daemon folder as a worker writes it (and in full), a folder of the worker's own, and the secrets. */
const EACH_OS = [
  { os: 'Windows', make: win, d: 'D:/work/ffw/daemon', full: 'D:/work/ffw/daemon', mine: 'V:/ffw/sandboxes/slot1', secrets: 'D:/work/ffw/secrets' },
  { os: 'Windows, Git Bash path', make: win, d: '/d/work/ffw/daemon', full: 'D:/work/ffw/daemon', mine: '/v/ffw/sandboxes/slot1', secrets: 'V:/ffw/secrets' },
  { os: 'macOS', make: mac, d: '~/.ff-factory', full: '/Users/m5/.ff-factory', mine: '/Users/m5/ffw/sandboxes/slot1', secrets: '/Users/m5/ffw/secrets' },
  { os: 'macOS, $HOME', make: mac, d: '$HOME/.ff-factory', full: '/Users/m5/.ff-factory', mine: '/Users/m5/ffw/sandboxes/slot1', secrets: '~/ffw/secrets' },
  { os: 'Linux', make: linux, d: '/home/w/ffw/daemon', full: '/home/w/ffw/daemon', mine: '/home/w/ffw/sandboxes/slot1', secrets: '/home/w/ffw/secrets' },
];

for (const { os, make, d, full, mine, secrets } of EACH_OS) {
  const log = `${d}/logs/daemon.log`;

  test(`w11785 ${os}: the six forms w11666 found refused pass`, async () => {
    const g = make();
    for (const command of [
      // 1. A git read of the worker's own clone beside one of the daemon's code, in either order.
      `git -C ${d}/src log -1 --oneline; git -C ${mine} log -1 --oneline`,
      `git log -3 --oneline && git -C ${d}/src log -1`,
      // 2. awk that prints columns.
      `tail -n 50 ${log} | awk '{print $1}'`,
      `tail -n 50 ${log} | awk -F: '{ print $1, $NF }' | sort | uniq -c`,
      `tail -n 50 ${log} | awk '{print $2}' > "$TMPDIR/col.txt" 2>&1`,
      // 3. sed that prints lines (a sed that changes text is refused below).
      `tail -n 50 ${log} | sed -n '1,5p'`,
      `tail -n 50 ${log} | sed -n '3,$p' | head -2`,
      `tail -n 5 ${log}; sed -n 1,40p ${mine}/README.md`,
      // 4. The path in a variable.
      `L=${log}; grep x $L`,
      `L="${log}"; grep x "$L" | tail -3; wc -l \${L}`,
      `D=${d}\ntail -n 5 "$D/logs/daemon.log"\nls $D/logs`,
      `D=${d} && zcat $D/logs/daemon.log.1.gz | head`,
      // 5. A second listing.
      `ls ${d}/logs; ls ${mine}`,
      `ls ${mine}; ls ${d}/logs`,
      `find ${mine} -name "*.log"; tail ${log}; ps; ff-leftovers list`,
      // 6. A copy into the worker's own temp folder.
      `cp ${log} $TMPDIR/`,
      `cp -p ${log} ${d}/logs/supervisor.log "$TMPDIR/logs/"`,
      `cp ${log} "\${TMPDIR}/daemon.log"; grep -c x "$TMPDIR/daemon.log"`,
      // Passed before, and still does.
      `tail -n 5 ${log}; date; echo done`,
      `sed -n '1,5p' ${log}`,
      `find ${d}/logs \\( -name "*.gz" -o -name "*.log" \\)`,
      `ls ${d} | grep json`,
    ]) {
      await passes(g, 'Bash', command);
    }
  });

  test(`w11785 ${os}: closed files, writes and runs stay refused in every new form`, async () => {
    const g = make();
    for (const command of [
      // Closed files.
      ...['daemon.json', 'gh-app/tokens.json', 'hosts/abc/in.jsonl'].flatMap((f) => [
        `cat ${d}/${f}`,
        `F=${d}/${f}; cat $F`,
        `D=${d}; cat "$D/${f}"`,
        `L=${d}/logs; cat $L/../${f}`,
        `cp ${d}/${f} $TMPDIR/`,
        `ls ${mine}; cat ${d}/${f}`,
        `sed -n '1,5p' ${d}/${f}`,
      ]),
      `cat ${secrets}/machine-token`,
      `S=${secrets}; cat $S/machine-token`,
      `cp ${secrets}/machine-token $TMPDIR/`,
      `cp ${d}/*.json $TMPDIR/`,
      `find ${d} -name daemon.json -print0 | sort --files0-from=-`,
      `ls ${d} | xargs cat`,
      // Writes.
      `echo x > ${log}`,
      `tail ${d}/logs/a.log>${log}`,
      `L=${log}; echo x > $L`,
      `L=${log}; rm $L`,
      `L=${log}; cp ${mine}/x $L`,
      `cp ${mine}/x ${log}`,
      `cp ${log} ${d}/logs/copy.log`,
      `cp ${log} ${mine}/x`,
      `cp ${log} $TMPDIR/../x`,
      `cp -t ${d}/logs ${log} $TMPDIR/`,
      `mv ${log} $TMPDIR/`,
      `ln -s ${log} $TMPDIR/x`,
      `sort -ro ${log} ${mine}/x`,
      `uniq ${mine}/x ${log}`,
      `less -o${log} ${log}`,
      `git -C ${d}/src log --outpu=${log}`,
      `sed -i s/a/b/ ${log}`,
      `sed -n -e'w x' ${log}`,
      `ls ${d}/logs | xargs rm`,
      `find ${d}/logs -delete`,
      `ls ${d}/logs; find ${mine} -delete`,
      // awk and sed that can write or run.
      `tail ${log} | awk '{print $1 > "x"}'`,
      `tail ${log} | awk '{print $1 | "sh"}'`,
      `tail ${log} | awk '{system($1)}'`,
      `tail ${log} | awk "{print $1}"`,
      `tail ${log} | awk -f x.awk`,
      `tail ${log} | sed 's/a/b/'`,
      `tail ${log} | sed 's/.*/rm x/e'`,
      `tail ${log} | sed -n '1,5w x'`,
      `tail ${log} | sed -n '1,5p' -i x`,
      // Runs.
      `python3 ${d}/trusted/bench/bench_queue.py status`,
      `D=${d}; python3 $D/trusted/bench/bench_queue.py status`,
      `D=${d}; $D/src/x.sh`,
      `PATH=${d}/src; ls`,
      `rg --pre rm x ${log}`,
      `git -C ${d}/src grep -Ovim x`,
      `tail ${log}; git grep -Ovim x`,
      `tail ${log}; git -c core.pager=x log`,
      `tail ${log}; git checkout main`,
      `tail ${log}; python3 x.py`,
      `tail ${log}; ff-leftovers end 5`,
      // A variable the check cannot follow.
      `L=${log}; cat \${L%/logs*}/daemon.json`,
      `L=${log}; cat $L:h`,
      `L=${log}; bash -c 'rm $L'`,
      `L=${log}; L=${d}/daemon.json; cat $L`,
    ]) {
      await refused(g, 'Bash', command);
    }
    for (const f of ['logs/daemon.log', 'pause.json', 'daemon.json', 'gh-app/tokens.json', 'hosts/a/in.jsonl']) {
      assert.ok(await reason(g, 'Write', { file_path: `${full}/${f}`, content: 'x' }), f);
      assert.ok(await reason(g, 'Edit', { file_path: `${full}/${f}`, old_string: 'a', new_string: 'b' }), f);
    }
  });

  test(`w11785 ${os}: a refusal starts with what to run instead, and that passes`, async () => {
    const g = make();
    for (const [command, start] of [
      [`tail ${log} | awk '{system($1)}'`, /^Instead, copy the log first \(`(tail -n 2000 [^`]+)`/],
      [`tail ${log} | sed 's/a/b/'`, /^Instead, copy the log first \(`(tail -n 2000 [^`]+)`/],
      [`awk 1 ${log}`, /^Instead, copy the log first \(`(tail -n 2000 [^`]+)`/],
      [`cp ${log} ${mine}/x`, /^Instead, run `(cp [^`]+)`/],
      [`tail ${log}; mkdir x`, /^Instead, run the daemon read as a command of its own \(`(tail -n 200 [^`]+)`\) and the rest in the next one/],
      [`cat ${d}/daemon.json`, /^Instead, run `(tail -n 200 [^`]+)`/],
      [`git -C ${d}/src checkout main`, /^Instead, run `(git -C [^`]+)`/],
      [`L=${log}; cat \${L%x}`, /^Instead, write the file's full path out/],
      [`python3 ${d}/trusted/bench/bench_queue.py status`, /^Instead, run the copy of that script in your own clone \(for the bench queue, `(python scripts\/bench\/bench_queue\.py status)`/],
    ] as const) {
      const why = (await reason(g, 'Bash', { command })) ?? '';
      const m = start.exec(why);
      assert.ok(m, `${command}: ${why}`);
      if (m[1]) await passes(g, 'Bash', m[1]);
    }
  });
}

test('w11785 PowerShell: a variable, a second listing and a copy pass; piped files, script blocks and brackets do not', async () => {
  const g = win();
  const d = 'D:\\work\\ffw\\daemon';
  for (const command of [
    `$L = '${d}\\logs\\daemon.log'; Get-Content $L -Tail 5`,
    `Get-ChildItem ${d}\\logs; Get-ChildItem V:\\ffw\\sandboxes\\slot1`,
    `Copy-Item ${d}\\logs\\daemon.log "$env:TEMP\\daemon.log"`,
    `Get-ChildItem ${d}\\logs | Where-Object { $_.Length -gt 5MB -and $_.Name -like '*.gz' } | Select-Object -First 3`,
  ]) {
    await passes(g, 'PowerShell', command);
  }
  for (const command of [
    `$L = '${d}\\daemon.json'; Get-Content $L`,
    `$L = '${d}\\logs\\daemon.log'; Remove-Item $L`,
    `Get-ChildItem ${d} | Select-String token`,
    `Get-ChildItem ${d} | Get-Content`,
    `Get-ChildItem ${d}\\logs | Where-Object { Remove-Item $_.FullName }`,
    `Get-ChildItem ${d}\\logs | Where-Object { $_.Delete() }`,
    `Get-Content (Remove-Item ${d}\\logs\\daemon.log)`,
    `Copy-Item V:\\x ${d}\\logs\\daemon.log`,
  ]) {
    await refused(g, 'PowerShell', command);
  }
});
