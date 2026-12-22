// w8518 (lothsahn, for w8483/w8515): the daemon runs `worker.ts prompt-rules --remove-gone` for a worker that asked
// (the worker tool firewall_remove_gone). On BEAST the agent account cannot read <root>/root.json (its ACL denies it), so
// the CLI stops before its Before list; the daemon, which reads root.json, runs it instead: the Before list, firewall.ps1
// -RemoveGone through the installer's administrator step (one UAC prompt on the PC's desktop, none when already elevated),
// the After list. Its whole output (both lists, every removed: and kept line, the OK or error line) goes back to the worker.
import { spawn } from 'node:child_process';
import path from 'node:path';

/** The answer the daemon sends back (remove_gone_result). */
export interface RemoveGoneAnswer {
  ok: boolean;
  /** stdout and stderr as they came (no order between the two pipes), capped at OUTPUT_CAP characters (the head is kept: the Before list first). */
  output: string;
  error?: string;
}

/** Characters of output kept: a 54-rule list before and after with every line is about 20 KB. */
export const OUTPUT_CAP = 200_000;
/** The run's limit: one UAC prompt a person may take minutes to answer, and two firewall reads. */
export const REMOVE_GONE_TIMEOUT_MS = 20 * 60_000;

/** The command line: node with the daemon's own TypeScript flags on worker.ts in the install's checkout (<appDir>/src). */
export function removeGoneCommand(o: { appDir: string; root: string; nodeArgs: string[] }): string[] {
  return [...o.nodeArgs, path.join(o.appDir, 'src', 'scripts', 'worker', 'worker.ts'), 'prompt-rules', '--root', o.root, '--remove-gone'];
}

export interface RemoveGoneDeps {
  node: string;
  args: string[];
  cwd: string;
  timeoutMs?: number;
  spawnImpl?: typeof spawn;
  /** Each piece of output as it comes (the daemon writes it to its log file as the run goes). */
  onOutput?: (text: string) => void;
}

/** Runs the command once and answers its output; never throws. */
export function runRemoveGone(d: RemoveGoneDeps): Promise<RemoveGoneAnswer> {
  return new Promise((resolve) => {
    let out = '';
    let cut = false;
    const add = (b: Buffer | string) => {
      const piece = b.toString();
      try {
        d.onOutput?.(piece);
      } catch {
        /* a log write that failed does not end the run */
      }
      if (out.length >= OUTPUT_CAP) return void (cut = true);
      out += piece;
      if (out.length > OUTPUT_CAP) (out = out.slice(0, OUTPUT_CAP)), (cut = true);
    };
    const text = () => (cut ? `${out}\n[output cut at ${OUTPUT_CAP} characters]` : out).trim();
    let settled = false;
    const done = (a: RemoveGoneAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(a);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = (d.spawnImpl ?? spawn)(d.node, d.args, { cwd: d.cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ ok: false, output: '', error: `could not start worker.ts: ${(e as Error).message}` });
      return;
    }
    const ms = d.timeoutMs ?? REMOVE_GONE_TIMEOUT_MS;
    const timer = setTimeout(() => {
      // w8518 review: end the unelevated tree (node and its PowerShell), not node alone. An elevated child, or a UAC prompt
      // still showing, is out of an unelevated daemon's reach: a late "Yes" may still run the removal unread (the Before list
      // of a later run shows it).
      try {
        const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
        if (process.platform === 'win32' && child.pid) spawn(taskkill, ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill());
        else child.kill();
      } catch {
        /* gone already */
      }
      done({ ok: false, output: text(), error: `prompt-rules --remove-gone did not end within ${ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`} (a UAC prompt nobody answered?); it was ended` });
    }, ms);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', add);
    child.stderr?.on('data', add);
    child.on('error', (e) => done({ ok: false, output: text(), error: `worker.ts: ${e.message}` }));
    child.on('close', (code) => done(code === 0 ? { ok: true, output: text() } : { ok: false, output: text(), error: `prompt-rules --remove-gone exited ${code}` }));
  });
}
