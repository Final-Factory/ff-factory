// w8912: the stdio MCP server agy starts for one of the portal's in-process MCP servers (server/agyQuery.ts bridgeMcp). It
// joins agy's stdin and stdout to the session's process over a loopback socket, after a one-time key from its env.
// Usage: node agyMcpRelay.mjs <port>   (FF_MCP_RELAY_KEY in the env)
import net from 'node:net';

const port = Number(process.argv[2]);
const key = process.env.FF_MCP_RELAY_KEY ?? '';
const sock = net.connect(port, '127.0.0.1', () => {
  sock.write(key + '\n');
  process.stdin.pipe(sock);
  sock.pipe(process.stdout);
});
sock.on('error', (e) => {
  process.stderr.write(`agyMcpRelay: ${e.message}\n`);
  process.exit(1);
});
sock.on('close', () => process.exit(0));
process.stdin.on('end', () => sock.end());
