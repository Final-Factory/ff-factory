#!/bin/bash
# w8274's Linux drop check, as root on a throwaway CI runner only (scripts/worker/gamePorts.test.ts runs it with sudo when
# FF_GAMEPORTS_ROOT_TEST=1): a network namespace on a veth pair stands in for a LAN peer (10.209.0.2) and a tailnet peer
# (100.100.209.2). Prints one line per probe the host received: "udp lan7776", "udp tail7777", "tcp lan7777", ... and
# "udp lan7777" only if the table failed to drop it.
set -euo pipefail
NS=ffwgp
cleanup() {
  ip netns del $NS 2>/dev/null || true
  ip link del ffwgp0 2>/dev/null || true
}
trap cleanup EXIT
cleanup
ip netns add $NS
ip link add ffwgp0 type veth peer name ffwgp1
ip link set ffwgp1 netns $NS
ip addr add 10.209.0.1/24 dev ffwgp0
ip addr add 100.100.209.1/24 dev ffwgp0
ip link set ffwgp0 up
ip netns exec $NS ip addr add 10.209.0.2/24 dev ffwgp1
ip netns exec $NS ip addr add 100.100.209.2/24 dev ffwgp1
ip netns exec $NS ip link set ffwgp1 up
ip netns exec $NS ip link set lo up
sleep 1

python3 - <<'EOF' &
import socket, select, time
socks = []
for port in (7776, 7777, 9999):
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.bind(('0.0.0.0', port)); socks.append(('udp', u))
t = socket.socket(); t.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); t.bind(('0.0.0.0', 7777)); t.listen(4); socks.append(('tcp', t))
end = time.time() + 6
seen = []
while time.time() < end:
    r, _, _ = select.select([s for _, s in socks], [], [], 0.2)
    for kind, s in socks:
        if s in r:
            if kind == 'udp':
                data, _ = s.recvfrom(64); seen.append('udp ' + data.decode())
            else:
                c, _ = s.accept(); seen.append('tcp ' + c.recv(64).decode()); c.close()
open('/tmp/ffwgp-seen', 'w').write('\n'.join(sorted(seen)) + '\n')
EOF
listener=$!
sleep 1
ip netns exec $NS python3 - <<'EOF'
import socket, time
def udp(src, dst, port, msg):
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind((src, 0)); s.sendto(msg.encode(), (dst, port)); s.close()
for _ in range(3):
    udp('10.209.0.2', '10.209.0.1', 7777, 'lan7777')
    udp('10.209.0.2', '10.209.0.1', 9999, 'lan9999')
    udp('10.209.0.2', '10.209.0.1', 7776, 'lan7776')
    udp('100.100.209.2', '100.100.209.1', 7777, 'tail7777')
    time.sleep(0.2)
t = socket.socket(); t.settimeout(3); t.bind(('10.209.0.2', 0)); t.connect(('10.209.0.1', 7777)); t.send(b'lan7777'); t.close()
EOF
wait $listener
sort -u /tmp/ffwgp-seen
rm -f /tmp/ffwgp-seen
