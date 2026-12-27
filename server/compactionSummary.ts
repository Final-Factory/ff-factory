// What a compaction left (w10887, lothsahn: "Why are you compacting so often?"): the summary Claude Code wrote, read from its own
// transcript of the conversation. The portal's transcript has the sizes only, and contextGrowth.ts counts without ever answering
// text, so nothing could say which part of a summary was large, nor check one against the chat it replaced. agent_transcript's
// `summary` serves it, under that tool's own access rule and masking.
import { CHARS_PER_TOKEN } from '../shared/spend.ts';

export interface CompactionSummary {
  at?: string;
  text: string;
}

export interface SummarySection {
  name: string;
  chars: number;
}

/** Characters of a summary in one answer. */
export const SUMMARY_PAGE_CHARS = 40_000;

const textOf = (c: unknown): string => {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b?.type === 'text' ? String(b.text ?? '') : '')).join('\n');
  return '';
};

/** Every compaction summary in a transcript's text, oldest first (a resumed conversation's file can hold a line twice: once here). */
export function compactionSummaries(jsonl: string): CompactionSummary[] {
  const out: CompactionSummary[] = [];
  const seen = new Set<string>();
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"isCompactSummary"')) continue;
    let d: Record<string, any>;
    try {
      d = JSON.parse(line);
    } catch {
      continue; // a tail's first line may be cut
    }
    if (!d?.isCompactSummary || d.isSidechain) continue;
    if (typeof d.uuid === 'string') {
      if (seen.has(d.uuid)) continue;
      seen.add(d.uuid);
    }
    const text = textOf(d.message?.content);
    if (text) out.push({ ...(typeof d.timestamp === 'string' ? { at: d.timestamp } : {}), text });
  }
  return out;
}

/** A section's heading at the start of a line: "3. Files and Code:", "## Holds" or "**Holds**". A numbered line of prose is none. */
function headingOf(line: string): string | undefined {
  const m = /^(?:#{1,3} +(.{1,90})|\d{1,2}\. +([A-Z][^.]{1,80}):|\*\*([^*]{1,80})\*\*:?) *$/.exec(line);
  return m ? (m[1] ?? m[2] ?? m[3]).replace(/[*:]+$/, '').trim() : undefined;
}

/** A summary's sections in order with their sizes, which add up to its length; what comes before the first is "(opening)". */
export function summarySections(text: string): SummarySection[] {
  const out: SummarySection[] = [{ name: '(opening)', chars: 0 }];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    const name = headingOf(line);
    if (name) out.push({ name, chars: 0 });
    out[out.length - 1].chars += line.length + (i < lines.length - 1 ? 1 : 0);
  });
  return out.filter((s) => s.chars > 0);
}

/** agent_transcript's `summary`: the `nth` newest summary (1: the latest) with its sections' sizes, and its text from `offset`. */
export function describeSummary(all: CompactionSummary[], nth: number, offset = 0): string {
  if (!all.length) return 'No compaction summary in the part of the transcript that was read.';
  const s = all[all.length - nth];
  if (!s) return `Only ${all.length} compaction summary(ies) in the part of the transcript that was read: summary is 1 (the latest) to ${all.length}.`;
  const tok = (chars: number) => Math.round(chars / CHARS_PER_TOKEN).toLocaleString('en-US');
  const end = Math.min(s.text.length, offset + SUMMARY_PAGE_CHARS);
  return [
    `Compaction summary ${nth} of ${all.length} (1 is the latest), written ${s.at ?? 'at an unknown time'}: ${s.text.length} characters, about ${tok(s.text.length)} tokens (estimated by characters).`,
    'Sections:',
    ...summarySections(s.text).map((x) => `- ${x.name}: about ${tok(x.chars)} tokens (${Math.round((100 * x.chars) / s.text.length)}%)`),
    `Text, characters ${offset} to ${end} of ${s.text.length}${end < s.text.length ? ` (the next page: offset ${end})` : ''}:`,
    s.text.slice(offset, end),
  ].join('\n');
}
