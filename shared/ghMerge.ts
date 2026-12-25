// w10758: whether a gh command merges a pull request, and which one, from its arguments alone. The gh shim
// (machine/ghMergeCheck.ts) asks the portal about such a command before it runs.

export interface GhMerge {
  /** The pull request's number, when the command names it. */
  pr?: number;
  /** The branch or other selector `gh pr merge` was given instead (absent with no `pr`: the checkout's branch). */
  selector?: string;
  /** The head commit the command insists on (`--match-head-commit`, the API's `sha`). */
  head?: string;
  /** A GraphQL merge names its pull request by node id only, so its number is not known. */
  graphql?: boolean;
}

/** `gh pr merge` flags that take a value, so the word after them is not the pull request. */
const VALUE_FLAGS = new Set(['-R', '--repo', '-b', '--body', '-F', '--body-file', '-t', '--subject', '-A', '--author-email', '--match-head-commit']);
const NOT_A_MERGE = new Set(['--help', '-h', '--disable-auto']);
const GRAPHQL_MERGE = /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest)\b/;

function prMerge(words: readonly string[]): GhMerge {
  const m: GhMerge = {};
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith('--match-head-commit=')) m.head = w.slice('--match-head-commit='.length);
    else if (w === '--match-head-commit') m.head = words[++i];
    else if (VALUE_FLAGS.has(w)) i++;
    else if (!w.startsWith('-') && m.pr === undefined && m.selector === undefined) {
      const n = /^#?(\d+)$/.exec(w)?.[1] ?? /\/pull\/(\d+)(?:[/?#]|$)/.exec(w)?.[1];
      if (n) m.pr = Number(n);
      else m.selector = w;
    }
  }
  return m;
}

/** The merge a gh command makes, or undefined for any other command. */
export function ghMergeOf(args: readonly string[]): GhMerge | undefined {
  if (args.some((a) => NOT_A_MERGE.has(a))) return undefined;
  const pr = args.indexOf('pr');
  if (pr >= 0 && args.slice(0, pr).every((a, i) => a.startsWith('-') || VALUE_FLAGS.has(args[i - 1]))) {
    // `gh pr -R owner/repo merge 12` is a merge too: the verb is the first word that is no flag and no flag's value.
    const at = args.findIndex((a, i) => i > pr && !a.startsWith('-') && !VALUE_FLAGS.has(args[i - 1]));
    return args[at] === 'merge' ? prMerge(args.slice(at + 1)) : undefined;
  }
  if (args[0] !== 'api') return undefined;
  if (args.includes('graphql')) return args.some((a) => GRAPHQL_MERGE.test(a)) ? { graphql: true } : undefined;
  const n = args.map((a) => /(?:^|\/)repos\/[^/\s]+\/[^/\s]+\/pulls\/(\d+)\/merge\/?$/.exec(a)?.[1]).find(Boolean);
  if (!n) return undefined;
  const method = args.map((a, i) => (['-X', '--method'].includes(args[i - 1]) ? a : /^(?:-X|--method=)(.+)$/.exec(a)?.[1])).find(Boolean);
  // A GET of the same path asks whether the pull request is merged; only PUT merges.
  if (method?.toUpperCase() !== 'PUT') return undefined;
  const sha = args.map((a) => /^sha=([0-9a-f]{7,40})$/i.exec(a)?.[1]).find(Boolean);
  return { pr: Number(n), ...(sha ? { head: sha } : {}) };
}
