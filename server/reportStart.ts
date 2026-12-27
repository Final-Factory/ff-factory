// Imported by server/index.ts before anything that can start a Claude SDK query (w10982). On Linux the Agent SDK calls
// `process.report.getReport()` on the main thread for each query without a `pathToClaudeCodeExecutable`, only to read
// `header.glibcVersionRuntime` (is this musl?). Building the report walks the whole process: 19.5 s once with a reverse
// DNS query per socket (2026-12-24), and still 1.2 s that day with those left out. So it is built once, here, while the
// process is small, and every later call gets that one's header, which does not change while the process runs. Only the
// header: the rest would be out of date, and holds the environment. Giving the SDK the path instead is no way out: it then
// puts the settings on Claude Code's command line, where other users of the machine can read them. The daemon and its agent
// hosts pass the pinned claude's path (machine/daemon.ts agentClaude), so the SDK does not ask there.
const report = process.report as (NodeJS.ProcessReport & { excludeNetwork?: boolean }) | undefined;
if (report) {
  report.excludeNetwork = true;
  const { header } = report.getReport() as unknown as { header: object };
  report.getReport = (() => ({ header })) as unknown as typeof report.getReport;
}
