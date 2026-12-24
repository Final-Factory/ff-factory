// The harness's own messages to an agent ([worker update], [heartbeat], [unity blocked], …) as the page
// shows them: what kind, a one-line summary, whether it needs the user, and the ids to turn into names
// and links. The formats are the server's (agents.ts, standing.ts, wake.ts, restart.ts). It imports only
// import-free shared files, so the browser bundle and `node --test` can both load it.

import { splitAnswered, type Answered } from './replies.ts';

export type NoticeKind =
  | 'worker-done'
  | 'worker-permission'
  | 'heartbeat'
  | 'unity-blocked'
  | 'delegation-request'
  | 'auto-started'
  | 'auto-finished'
  | 'auto-expired'
  | 'reminder'
  | 'run'
  | 'restarted'
  | 'restart-pending'
  | 'restart-cancelled'
  | 'resumed'
  | 'dispatch'
  | 'work-request'
  | 'work-update'
  | 'ledger'
  | 'person-message'
  | 'needs-you'
  | 'other';

export interface Notice {
  kind: NoticeKind;
  /** One line, plain text. Names appear as the harness wrote them; the page may swap in current labels. */
  summary: string;
  /** Something the user has to act on (a permission, a stuck editor, a delegation request). */
  attention: boolean;
  /** The part worth reading when opened: a worker's final message, the busy list, the dialog. */
  body?: string;
  /** Who: the agent (session) and where it runs. */
  agentTitle?: string;
  sessionId?: string;
  sandboxId?: string;
  machineId?: string;
  /** A standing agent's name, and its delegation request. */
  standingName?: string;
  requestId?: string;
  /** The tool a worker waits to use, and what it wants to do with it. */
  tool?: string;
  detail?: string;
  /** A work request in the ledger ("w13"), docs/orchestrators.md. */
  workId?: string;
  /** The person another person's message is from (message_person), by user id and name. */
  fromUserId?: string;
  fromName?: string;
  /** That message's id (message_person's reply_to, w2758), and the recipient's own messages it answers. */
  messageId?: string;
  answers?: Answered[];
  /** Who that message is to, by name. */
  toName?: string;
}

/** A harness message starts with its tag: [worker update], [heartbeat], [run r-12], … */
export const NOTICE_TAG = /^\[([a-z_][a-z0-9_ -]*)\]\s*/i;

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();

/** `agent "T" (session S) (requested by P) in sandbox X` / `on machine M`: the worker a [worker update] is about. */
const WORKER = /^agent "(.+?)" \(session ([\w-]+)\)(?: \(requested by .*?\))? (?:in sandbox ([\w.-]+(?:\/[\w.-]+)?|\?)|on machine ([\w.-]+))/;

/** What a tool call wants, in a few words: the command, the file, or the first string it was given. */
function describeInput(tool: string, json: string): string | undefined {
  try {
    const o = JSON.parse(json) as Record<string, unknown>;
    const s = (v: unknown) => (typeof v === 'string' ? v : undefined);
    const hit = tool === 'Bash' ? s(o.command) : (s(o.file_path) ?? s(o.command) ?? Object.values(o).map(s).find(Boolean));
    return hit ? clip(oneLine(hit), 140) : undefined;
  } catch {
    return undefined;
  }
}

export function parseNotice(text: string): Notice {
  const m = NOTICE_TAG.exec(text);
  const tag = m?.[1].toLowerCase();
  const rest = m ? text.slice(m[0].length) : text;

  if (tag === 'worker update') {
    const w = WORKER.exec(rest);
    const who = w ? { agentTitle: w[1], sessionId: w[2], sandboxId: w[3] && w[3] !== '?' ? w[3] : undefined, machineId: w[4] } : {};
    const done = /finished a turn\. Its final message:\s*([\s\S]*?)\s*(?:\n\nTell the user what matters[\s\S]*)?$/.exec(rest);
    if (done) return { kind: 'worker-done', summary: `${w?.[1] ?? 'A worker'} finished a turn`, attention: false, body: done[1].trim() || undefined, ...who };
    const perm = /is waiting for permission to use (\S+) with ([\s\S]*?)\. You cannot approve it/.exec(rest);
    if (perm) {
      return { kind: 'worker-permission', summary: `${w?.[1] ?? 'A worker'} is waiting for your permission to use ${perm[1]}`, attention: true, tool: perm[1], detail: describeInput(perm[1], perm[2]), ...who };
    }
    return { kind: 'other', summary: clip(oneLine(rest), 160), attention: false, body: rest, ...who };
  }

  if (tag === 'heartbeat') {
    const n = /^(\d+) worker\(s\) busy:/.exec(rest);
    const lines = rest.split('\n').filter((l) => l.startsWith('- '));
    return { kind: 'heartbeat', summary: n ? `Heartbeat: ${n[1]} ${n[1] === '1' ? 'worker' : 'workers'} busy` : 'Heartbeat', attention: false, body: lines.length ? lines.join('\n') : undefined };
  }

  if (tag === 'unity blocked') {
    const u = /^The Unity editor of sandbox ([\w.-]+) is stuck on (?:a "(.+?)" dialog|(.+?) \()/.exec(rest);
    const title = u?.[2] ?? u?.[3];
    return {
      kind: 'unity-blocked',
      summary: title ? `Unity is stuck on “${title}”` : 'Unity is stuck',
      attention: true,
      sandboxId: u?.[1],
      body: rest.replace(/\s*Its workers see "blocked"[\s\S]*$/, '').trim(),
    };
  }

  if (tag === 'standing agent') {
    // "asks for work" since w527 (server/standing.ts); "asks for a sandbox worker" in the transcripts from before it.
    const d = /^"(.+?)" asks for (?:work|a sandbox worker) \(delegation request ([\w-]+)\): "(.+?)"\./.exec(rest);
    if (d) return { kind: 'delegation-request', summary: `${d[1]} asks for a worker: ${d[3]}`, attention: true, standingName: d[1], requestId: d[2] };
    return { kind: 'other', summary: clip(oneLine(rest), 160), attention: false, body: rest };
  }

  if (tag === 'auto-delegation') {
    const started = /^Started worker ([\w-]+) in (?:sandbox ([\w.-]+)|machine ([\w.-]+)) for "(.+?)": "(.+?)"/.exec(rest);
    if (started) {
      return { kind: 'auto-started', summary: `${started[4]} started a worker on its own: ${started[5]}`, attention: false, sessionId: started[1], sandboxId: started[2], machineId: started[3], standingName: started[4] };
    }
    const finished = /^Worker ([\w-]+) \((?:sandbox ([\w.-]+)|machine ([\w.-]+))\) for "(.+?)" finished: ([\s\S]*?)\. One line for the user/.exec(rest);
    if (finished) {
      return { kind: 'auto-finished', summary: `${finished[4]}'s worker finished`, attention: false, sessionId: finished[1], sandboxId: finished[2], machineId: finished[3], standingName: finished[4], body: finished[5] };
    }
    const expired = /^Request ([\w-]+) from "(.+?)" \("(.+?)"\) expired/.exec(rest);
    if (expired) return { kind: 'auto-expired', summary: `${expired[2]}'s request expired: ${expired[3]}`, attention: false, requestId: expired[1], standingName: expired[2] };
    return { kind: 'other', summary: clip(oneLine(rest), 160), attention: false, body: rest };
  }

  if (tag === 'wake_me') {
    const note = /Your note:\s*([\s\S]*)$/.exec(rest)?.[1].trim();
    return { kind: 'reminder', summary: note && note !== '(none)' ? `Reminder: ${clip(oneLine(note), 140)}` : 'Reminder', attention: false };
  }

  if (tag?.startsWith('run ')) {
    const why = /—\s*(.+?)\.(?:\n|$)/.exec(rest)?.[1];
    const says = /\n[^\n]* says:\n([\s\S]*)$/.exec(rest)?.[1].trim();
    return { kind: 'run', summary: `Run started${why ? `: ${why}` : ''}`, attention: false, body: says };
  }

  // The work ledger (docs/orchestrators.md): the dispatcher's decisions in a person's chat, and requests in its own.
  if (tag === 'dispatch') {
    const [head, ...note] = rest.split('\n');
    const d = /^(w\d+) "(.+?)": ([\s\S]*)\.$/.exec(head.trim());
    if (!d) return { kind: 'dispatch', summary: clip(oneLine(rest), 160), attention: false, body: rest };
    const [, workId, title, what] = d;
    const question = what.startsWith('a question');
    const said = note.join('\n').trim();
    // The decision first, so it survives a narrow screen: "Merged into w15: “Belts drop items…”".
    const verdict =
      /^merged into (w\d+)/.exec(what)?.[0].replace(/^m/, 'M') ??
      (/^started /.test(what) ? 'Started' : /^sent to /.test(what) ? 'Given to its worker' : /^linked to /.test(what) ? 'Linked to a running worker' : /^approved /.test(what) ? 'Approved' : what.charAt(0).toUpperCase() + what.slice(1));
    const body = question ? said || undefined : [`${workId}: ${what}.`, said].filter(Boolean).join('\n');
    return { kind: 'dispatch', summary: question ? `The dispatcher asks about “${clip(title, 70)}”` : `${verdict}: “${clip(title, 90)}”`, attention: question, body, workId };
  }
  // A question for the person, from the dispatcher or a worker that waits on them (w1378, server/needsYou.ts): amber, open.
  if (tag === 'needs you') {
    const head = rest.split('\n')[0].trim();
    const d = /^(w\d+) "(.+?)"$/.exec(head);
    if (d) return { kind: 'needs-you', summary: `Needs you: ${d[1]} “${clip(d[2], 90)}”`, attention: true, body: rest.slice(rest.indexOf('\n') + 1).trim(), workId: d[1] };
    const n = /^digest: (\d+)/.exec(head);
    return { kind: 'needs-you', summary: n ? `Needs you: ${n[1]} ${n[1] === '1' ? 'question' : 'questions'} waiting` : clip(oneLine(rest), 160), attention: true, body: rest.trim() };
  }
  if (tag === 'work request') {
    const r = /^(w\d+) from (.+?)(?: \((?:low|high|urgent)\))?: "(.+?)"/.exec(rest);
    const more = (text.match(/^\[work (?:request|update)\]/gm)?.length ?? 1) - 1;
    const summary = r ? `${r[2]} asks: “${clip(r[3], 90)}”${more ? ` (and ${more} more)` : ''}` : 'A work request';
    return { kind: 'work-request', summary, attention: false, body: rest.trim(), workId: r?.[1] };
  }
  if (tag === 'work update') {
    const u = /^(w\d+) "(.+?)" \(\w+\) from (.+?): /.exec(rest);
    return { kind: 'work-update', summary: u ? `${u[3]} updated “${clip(u[2], 90)}”` : 'A request was updated', attention: false, body: rest.trim(), workId: u?.[1] };
  }
  if (tag === 'ledger') {
    const waiting = /Requests waiting for you: ([\s\S]*?)\. list_work shows/.exec(rest)?.[1];
    if (waiting) return { kind: 'ledger', summary: `${waiting.split('; ').length} request(s) still waiting`, attention: false, body: rest.trim() };
    // "Queued for capacity, by priority, then oldest:" since w1099 ("Queued for capacity:" before, "Queued:" earlier still).
    // w1944 added "and fitting it"; w2049 "then started work that runs only on the computers it names".
    const queued = /Queued(?: for capacity)?(?: and fitting it)?(?:, by priority(?:, then started work that runs only on the computers it names)?, then oldest)?: ([\s\S]*?)\. (?:Queued with no room|Start what fits)/.exec(rest)?.[1];
    // One per request id: an item's own parentheses hold "; needs m5" too (w2049).
    // Past the first 20 the ping lists ids only, with their count (w10887).
    const more = Number(/; and (\d+) more that fit, in the same order/.exec(queued ?? '')?.[1] ?? 0);
    const n = queued ? (queued.match(/(?:^|; )w\d+ "/g)?.length ?? queued.split('; ').length) + more : 0;
    return { kind: 'ledger', summary: `Capacity may have freed${n ? `; ${n} queued` : ''}`, attention: false, body: rest.trim() };
  }

  // Another person's message, written by their orchestrator (server/orchestrators.ts personMessage).
  if (tag === 'person message') {
    // Since w2758 the header names the message's id, and the words may quote the recipient's messages they answer.
    const p = /^From (.+?)'s orchestrator \(user id ([^)]+)\), written for \1(?: \(message ([\w-]+)\))?:\n\n([\s\S]*)\n\nThis is \1's message to (.+?), relayed /.exec(rest);
    if (p) {
      const { words, answers } = splitAnswered(p[4]);
      return {
        kind: 'person-message',
        summary: `${p[1]}: ${clip(oneLine(words), 150)}`,
        attention: true,
        body: words,
        fromName: p[1],
        fromUserId: p[2],
        toName: p[5],
        ...(p[3] ? { messageId: p[3] } : {}),
        ...(answers.length ? { answers } : {}),
      };
    }
    return { kind: 'person-message', summary: clip(oneLine(rest), 160), attention: true, body: rest.trim() };
  }
  if (tag === 'app restarted') return { kind: 'restarted', summary: 'FF Factory restarted', attention: false, body: rest.trim() };
  if (tag === 'app restart pending') return { kind: 'restart-pending', summary: 'FF Factory is about to restart', attention: false, body: rest.trim() };
  if (tag === 'app restart cancelled') return { kind: 'restart-cancelled', summary: 'The restart was called off', attention: false, body: rest.trim() };
  if (/^The app restarted \(/.test(text)) return { kind: 'resumed', summary: 'The app restarted; this session was resumed', attention: false, body: text.trim() };

  return { kind: 'other', summary: clip(oneLine(rest), 160) || 'Note from the harness', attention: false, body: rest.length > 160 || rest.includes('\n') ? rest : undefined };
}

/**
 * The parts of a `[needs you]` message that speak to its orchestrator, not to the person (server/needsYou.ts, block()):
 * each starts a paragraph and runs until the next part.
 */
const NEEDS_YOU_FOR_THE_AGENT: readonly RegExp[] = [
  /^POSSIBLY DECIDED \(w\d+\): /,
  /^[^\n]{1,200}'s earlier notes on w\d+ and its related requests \(\d+\), oldest first/,
  /^No plain line on what w\d+ is came with this question/,
  /^The same question, from the same worker, waits on /,
  /^(?:Its card asks it|It asks these \d+, one card each) on the Waiting tab/,
  /^(?:More of the|The) review stills and clips of w\d+, newest first: /,
];
/** The parts that are the person's: what the request is, what follows the answer, the files, the pull requests, the report. */
const NEEDS_YOU_FOR_THE_PERSON: readonly RegExp[] = [/^What it is: /, /^After the answer: /, /^Look at:(?:\n|$)/, /^Pull requests: /, /^The end of its last report:(?:\n|$)/];
/** The question's own heading ("Question (its worker 14fac04c stopped and waits on Ben):"): the row over it says it already. */
const NEEDS_YOU_QUESTION = /^Question \([^\n]*\):(?:\n|$)/;

/** One question's block of a `[needs you]` message, without what was written for the orchestrator. */
function needsYouBlock(block: string): string | undefined {
  const out: string[] = [];
  let keep = false;
  let asked = false;
  for (const para of block.split(/\n{2,}/)) {
    if (NEEDS_YOU_QUESTION.test(para)) {
      keep = asked = true;
      const rest = para.replace(NEEDS_YOU_QUESTION, '').trim();
      if (rest) out.push(rest);
    } else if (NEEDS_YOU_FOR_THE_AGENT.some((re) => re.test(para))) keep = false;
    else if (NEEDS_YOU_FOR_THE_PERSON.some((re) => re.test(para))) {
      keep = true;
      out.push(para);
    } else if (keep) out.push(para);
  }
  // "Look at:" lists every still the wait names, for the orchestrator's relay to inline. One the question shows already
  // is not listed again for the person, who would see each picture twice.
  const look = out.findIndex((p) => /^Look at:$/.test(p));
  if (look >= 0 && out[look + 1]?.startsWith('- ')) {
    const shown = out.slice(0, look).join('\n\n');
    const left = out[look + 1].split('\n').filter((line) => {
      const m = /^- !\[[^\]\n]*\]\(<([^>\n]+)>\)$/.exec(line);
      return !(m && shown.includes(`(<${m[1]}>)`));
    });
    if (left.length) out[look + 1] = left.join('\n');
    else out.splice(look, 2);
  }
  return asked && out.length ? out.join('\n\n') : undefined;
}

/**
 * What a person reads of a `[needs you]` notice's body (w8938), as Markdown. The message is written for their
 * orchestrator: around the question it says how to ask it, what to show and what never to do. A page that shows it to
 * the person keeps what is theirs: what the request is, the question, what follows the answer, the files to look at,
 * the pull requests and the end of the worker's report. A text with no question in that shape comes back whole.
 */
export function needsYouForPerson(body: string): string {
  const text = body.trim();
  // The digest (needsYouDigestText): a paragraph for the orchestrator, then one block per request between rules, each
  // under its id and title, and last how to answer them all (which has no such heading, so it falls out).
  if (/^digest: \d+/.test(text)) {
    const out: string[] = [];
    for (const item of text.replace(/^[^\n]*\n\n/, '').split(/\n\n---\n\n/)) {
      const head = /^(w\d+) "(.+)"\n/.exec(item);
      const block = head && needsYouBlock(item.slice(head[0].length).replace(/\n\(worker \S+ resumes with the answer\)\s*$/, ''));
      if (head && block) out.push(`**${head[1]} “${head[2]}”**\n\n${block}`);
    }
    return out.length ? out.join('\n\n---\n\n') : text;
  }
  // How to answer it is the message's last paragraph, and only there: a question may itself say "To answer: …".
  return needsYouBlock(text.replace(/\n\nTo answer: [^\n]*$/, '')) ?? text;
}

/** The person's parts of a question that open with a label (NEEDS_YOU_FOR_THE_PERSON). */
const PERSON_LABEL = /^(What it is|After the answer|Pull requests|Look at|The end of its last report):(?: |\n|$)/;

/**
 * w8979: needsYouForPerson's Markdown with each part's label ("What it is", "After the answer", "Pull requests", …) on a
 * line of its own, as a small heading (`######`) the page styles as a label: run into their text, they read as part of it.
 */
export function labelParts(md: string): string {
  return md
    .split(/\n{2,}/)
    .map((para) => {
      const m = PERSON_LABEL.exec(para);
      if (!m) return para;
      const rest = para.slice(m[0].length).trim();
      return `###### ${m[1]}${rest ? `\n\n${rest}` : ''}`;
    })
    .join('\n\n');
}
