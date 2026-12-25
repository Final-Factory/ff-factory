import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { closeScript, listScript, parseList, RunnerLaunches, terminalLook, TerminalWindowsPass, type TerminalState, type TermWindow } from '../machine/terminalWindows.ts';

const START = '2026-12-25T10:00:00.0000000Z';
const win = (n: number, title = 'x.exe'): TermWindow => ({ hwnd: String(n), pid: 50, start: START, title });
const wins = (from: number, n: number) => Array.from({ length: n }, (_, i) => win(from + i));
const tmp = (t: { after(f: () => void): void }) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'w11484-tw-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return d;
};
/** Looks a minute apart; answers the last one. */
function looks(steps: { windows: TermWindow[]; launches?: number; attached?: boolean; gapMin?: number }[]) {
  let state: TerminalState | undefined;
  let now = 1_800_000_000_000;
  let last: ReturnType<typeof terminalLook> | undefined;
  for (const s of steps) {
    now += (s.gapMin ?? 1) * 60_000;
    last = terminalLook(state, { now, windows: s.windows, launches: s.launches ?? 0, attached: s.attached ?? false });
    state = last.state;
  }
  return last!;
}

test('w11484: as many new windows as programs the runner started, over two looks: ours, and closed once nothing is attached', () => {
  const steps = [{ windows: [] }, { windows: wins(1, 4), launches: 5, attached: true }, { windows: wins(1, 11), launches: 6, attached: true }];
  assert.equal(looks(steps).close.length, 0, 'still growing');
  const still = looks([...steps, { windows: wins(1, 11), attached: true }]);
  assert.deepEqual([still.ours, still.close.length], [11, 0], 'a program is attached');
  const once = looks([...steps, { windows: wins(1, 11) }]);
  assert.equal(once.close.length, 0, 'empty for the first time only');
  assert.equal(looks([...steps, { windows: wins(1, 11) }, { windows: wins(1, 11) }]).close.length, 11);
});

test('w11484: a window of the owner is never closed', () => {
  const quiet = (w: TermWindow[]) => [{ windows: w }, { windows: w }, { windows: w }];
  const none = (steps: Parameters<typeof looks>[0], why: string) => assert.equal(looks(steps).close.length, 0, why);
  none(quiet(wins(1, 3)), 'open before the daemon looked');
  none([{ windows: [] }, { windows: wins(1, 1) }, ...quiet(wins(1, 1))], 'no program was started');
  none([{ windows: [] }, { windows: wins(1, 12), launches: 11 }, ...quiet(wins(1, 12))], 'one window more than programs: which is theirs is unknown');
  none([{ windows: [] }, { windows: wins(1, 1), launches: 11 }, ...quiet(wins(1, 1))], 'the runner fix works: programs without windows');
  none([{ windows: [] }, { windows: wins(1, 1), launches: 1 }, ...quiet(wins(1, 1))], 'one and one proves nothing');
  none([{ windows: [] }, { windows: wins(1, 11), launches: 11, gapMin: 10 }, ...quiet(wins(1, 11))], 'the daemon was off meanwhile');
  const mixed = looks([{ windows: wins(90, 2) }, { windows: [...wins(90, 2), ...wins(1, 11)], launches: 11 }, ...quiet([...wins(90, 2), ...wins(1, 11)])]);
  assert.deepEqual([mixed.close.length, mixed.unproven], [11, 2]);
  assert.ok(mixed.close.every((w) => Number(w.hwnd) < 90));
  const used = [win(1, 'PowerShell'), ...wins(2, 10)];
  assert.equal(looks([{ windows: [] }, { windows: wins(1, 11), launches: 11 }, { windows: wins(1, 11) }, { windows: used }, { windows: used }]).close.length, 10, 'used since');
  const other = wins(1, 11).map((w) => ({ ...w, start: '2026-12-25T12:00:00.0000000Z' }));
  assert.equal(looks([{ windows: [] }, { windows: wins(1, 11), launches: 11 }, { windows: wins(1, 11) }, { windows: other }, { windows: other }]).close.length, 0, 'the same handles in a new Terminal process');
});

test('w11484: only programs started after a cancel count, once each, and none from before the first look', async (t) => {
  const root = tmp(t);
  const diag = path.join(root, 'ffu-runners', 'ffu-x-1', '_diag');
  fs.mkdirSync(diag, { recursive: true });
  const a = path.join(diag, 'Worker_20261225-084000-utc.log');
  const start = '[2026-12-25 08:42:51Z INFO ProcessInvokerWrapper] Process started with process id 618960, waiting for process exit.\r\n';
  const cancel = '[2026-12-25 08:42:50Z INFO ProcessInvokerWrapper] Successfully send CTRL_C to process 5.\r\n';
  fs.writeFileSync(a, start + cancel + start);
  const l = new RunnerLaunches(root);
  assert.equal(await l.read(Date.now()), 0, 'before the first look');
  fs.appendFileSync(a, start + start.slice(0, 60));
  assert.equal(await l.read(Date.now()), 1, 'half a line is not counted yet');
  fs.appendFileSync(a, start.slice(60));
  assert.equal(await l.read(Date.now()), 1);
  assert.equal(await l.read(Date.now()), 0);
  fs.writeFileSync(path.join(diag, 'Worker_20261225-084500-utc.log'), start + start);
  assert.equal(await l.read(Date.now()), 0, 'a job nobody cancelled');
  fs.appendFileSync(path.join(diag, 'Worker_20261225-084500-utc.log'), cancel + start + start);
  assert.equal(await l.read(Date.now()), 2);
});

test('w11484: log mode says what it would close and closes nothing; end mode closes; no Terminal, no PowerShell', async (t) => {
  for (const mode of ['log', 'end'] as const) {
    const root = tmp(t);
    const diag = path.join(root, 'ffu-runners', 'ffu-x-1', '_diag');
    fs.mkdirSync(diag, { recursive: true });
    const log: string[] = [];
    const scripts: string[] = [];
    let now = Date.now();
    let open: TermWindow[] = [];
    const pass = new TerminalWindowsPass({
      root,
      tempDir: path.join(root, 'temp'),
      mode: () => mode,
      log: (l) => log.push(l),
      now: () => (now += 60_000),
      run: async (s) => {
        scripts.push(s);
        if (!s.includes("'end'")) return 'asked 3\r\n';
        return [...open.map((w) => `${w.hwnd}|${w.pid}|${Buffer.from(w.title).toString('base64')}|${w.start}`), 'end'].join('\r\n');
      },
    });
    await pass.look(['node.exe']);
    assert.equal(scripts.length, 0);
    fs.writeFileSync(path.join(diag, 'Worker_1.log'), `Successfully send CTRL_C\n${'Process started with process id 1\n'.repeat(3)}`);
    open = wins(7001, 3);
    for (let i = 0; i < 4; i++) await pass.look(['WindowsTerminal.exe']);
    const closing = scripts.filter((s) => s.includes('7001'));
    assert.equal(closing.length > 0, mode === 'end', log.join('\n'));
    assert.match(log.join('\n'), mode === 'end' ? /closing 3: 7001 7002 7003\n.*asked 3 of 3 to close/ : /would close 3: 7001 7002 7003$/);
  }
});

test('w11484: a list that did not finish is no list; a window whose process cannot be read is never ours', () => {
  assert.equal(parseList(`5|50|eA==|${START}`), undefined);
  const hidden = wins(1, 11).map((w) => ({ ...w, start: '' }));
  assert.deepEqual(parseList('1|50|eC5leGU=|\nend'), hidden.slice(0, 1));
  const r = looks([{ windows: [] }, { windows: hidden, launches: 11 }, { windows: hidden }, { windows: hidden }, { windows: hidden }]);
  assert.deepEqual([r.close.length, r.unproven], [0, 11]);
  assert.deepEqual(parseList(`5|50|eA==|${START}\r\nend\r\n`), [win(5, 'x')]);
});

test('w11484: real windows: listed, closed by handle, a renamed one left, its process alive', { skip: process.platform !== 'win32' && 'Windows only' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w11484-tw-'));
  // Add-Type compiles in TEMP and, in a process that is ended, leaves its folder there: it goes with the test's own.
  const env = { ...process.env, TEMP: dir, TMP: dir };
  const run = async (script: string) =>
    (await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, timeout: 60_000, env })).stdout;
  // Three windows of Terminal's class, off the screen, in one process that says when WM_CLOSE took one.
  const host = path.join(dir, 'host.ps1');
  fs.writeFileSync(
    host,
    `Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Windows.Forms;
public class W : NativeWindow {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct WC { public uint style; public IntPtr proc; public int a, b; public IntPtr inst, icon, cur, br; public string menu, name; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern ushort RegisterClass(ref WC c);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowEx(uint ex, string c, string t, uint s, int x, int y, int w, int h, IntPtr p, IntPtr m, IntPtr i, IntPtr l);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr DefWindowProc(IntPtr h, uint m, IntPtr w, IntPtr l);
  delegate IntPtr P(IntPtr h, uint m, IntPtr w, IntPtr l); static P keep = (h, m, w, l) => DefWindowProc(h, m, w, l);
  public static void Go() {
    var c = new WC { proc = Marshal.GetFunctionPointerForDelegate(keep), inst = GetModuleHandle(null), name = "CASCADIA_HOSTING_WINDOW_CLASS" }; RegisterClass(ref c);
    for (int i = 0; i < 3; i++) CreateWindowEx(0x08000080, c.name, "w11484 test " + i, 0x90000000, -9000, -9000, 50, 50, IntPtr.Zero, IntPtr.Zero, c.inst, IntPtr.Zero);
    Console.WriteLine("ready"); Application.Run();
  }
}
'@
[W]::Go()`,
  );
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', host], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'], env });
  const ended = new Promise((r) => child.once('close', r));
  t.after(async () => {
    child.kill();
    await ended;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  await new Promise<void>((ok, no) => {
    child.stdout.on('data', (d) => String(d).includes('ready') && ok());
    child.on('exit', () => no(new Error('the test windows did not open')));
  });
  const mine = async () => parseList(await run(listScript()))?.filter((w) => w.pid === child.pid);
  const seen = await mine();
  assert.deepEqual(seen?.map((w) => w.title).sort(), ['w11484 test 0', 'w11484 test 1', 'w11484 test 2']);
  assert.match(await run(closeScript(seen!, 'powershell')), /attached\s+asked 0/, 'nothing is closed while a program is attached');
  const asked = seen!.map((w) => (w.title.endsWith('1') ? { ...w, title: 'was something else' } : w));
  assert.match(await run(closeScript(asked, 'no-such-program')), /asked 2/);
  assert.deepEqual((await mine())?.map((w) => w.title), ['w11484 test 1']);
  assert.equal(child.exitCode, null, 'the process goes on');
});
