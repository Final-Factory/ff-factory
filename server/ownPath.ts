/**
 * w8916: a redirect target built from a request's own path stays on this origin. A browser reads a `Location` that begins
 * with two slashes, or a slash and a backslash, as another host, so the leading run of slashes and backslashes becomes one
 * slash. `rest` is the part of the path after `/p/<project>`; `search` is the query with its `?`, or ''.
 */
export function ownPath(rest: string | undefined, search = ''): string {
  return `/${(rest ?? '').replace(/^[/\\]+/, '')}${search}`;
}
