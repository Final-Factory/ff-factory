// Imported by server/index.ts before anything that can start a Claude SDK query (w10982). On Linux the Agent SDK calls
// `process.report.getReport()` on the main thread for each query without a `pathToClaudeCodeExecutable`, only to read
// `header.glibcVersionRuntime` (is this musl?). The report looks up the host name of both ends of every open socket, one
// blocking reverse DNS query after another: 19.5 s once with the portal's sockets (2026-12-24). `excludeNetwork` leaves
// that part out and keeps the header. The daemon and its agent hosts pass the pinned claude's path (machine/daemon.ts
// agentClaude), so the SDK does not ask there.
const report = process.report as (NodeJS.ProcessReport & { excludeNetwork?: boolean }) | undefined;
if (report) report.excludeNetwork = true;
