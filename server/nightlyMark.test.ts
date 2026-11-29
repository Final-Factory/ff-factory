import { test } from "node:test";
import assert from "node:assert/strict";
import type { ToDaemon } from "./machineProtocol.ts";
import type { BenchPriority } from "../shared/types.ts";
import {
  agentsRoom,
  putRequests,
  setupOnMachine,
} from "./orchestratorsTestKit.ts";

type Sent = { id: string; sessions: Record<string, BenchPriority> };

/** Record every bench_priorities message the portal sends, with the real priorities (index.ts wires them the same way). */
function recordMarks(env: Awaited<ReturnType<typeof setupOnMachine>>): Sent[] {
  const { machines, agents } = env;
  machines.benchPrioritiesFor = (id) => agents.benchPriorities(id);
  const sent: Sent[] = [];
  const m = machines as unknown as {
    post: (id: string, msg: ToDaemon, must?: boolean) => void;
  };
  const post0 = m.post.bind(machines);
  m.post = (id, msg, must) => {
    if (msg.type === "bench_priorities")
      sent.push({ id, sessions: msg.sessions });
    post0(id, msg, must);
  };
  return sent;
}

test('w6966: a worker started on a nightly-run request has its exempt "nightly" mark sent to its daemon as it is linked, not at the next minute', async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, dispatcher, call } = env;
  agentsRoom(agents, ["pc"]);
  // w1 stands for w6961 (Nightly e2e run 2026-11-29 on LothDesktop), worker 40b1fdd0: its runs/start came 16 s after its start.
  putRequests(store, [
    {
      id: "w1",
      title: "Nightly e2e run 2026-11-29 on pc",
      status: "queued",
      humanAsked: false,
      source: {
        kind: "nightly-run",
        untrusted: false,
        channel: "nightly e2e",
        nightlyRun: { date: "2026-11-29", machine: "pc" },
      },
    },
  ]);
  const sent = recordMarks(env);
  const started = await call(dispatcher().info, "start_agent", {
    sandbox: "pc/alpha",
    prompt: "Run the nightly lab",
    title: "w1: nightly",
    work_id: "w1",
  });
  assert.equal(started.isError, false, started.text);
  const id = /Started agent (\w+)/.exec(started.text)![1];
  const marked = sent.find(
    (s) => s.id === "pc" && s.sessions[id]?.exempt === "nightly",
  );
  assert.ok(
    marked,
    `no bench_priorities with ${id} marked nightly was sent at the start: ${JSON.stringify(sent)}`,
  );
  assert.deepEqual(marked.sessions[id].requests, ["w1"]);
});

test("w6966: a worker started on any other request sends no extra marks (the minute's push carries them, as before)", async (t) => {
  const env = await setupOnMachine(t);
  const { store, agents, dispatcher, call } = env;
  agentsRoom(agents, ["pc"]);
  putRequests(store, [
    { id: "w1", title: "A people request", status: "queued" },
  ]);
  const sent = recordMarks(env);
  const started = await call(dispatcher().info, "start_agent", {
    sandbox: "pc/alpha",
    prompt: "Do it",
    title: "w1: do it",
    work_id: "w1",
  });
  assert.equal(started.isError, false, started.text);
  assert.deepEqual(sent, []);
});

test("w6966: pushBenchPrioritiesTo sends nothing to a machine that is not connected", async (t) => {
  const env = await setupOnMachine(t);
  const sent = recordMarks(env);
  env.machines.pushBenchPrioritiesTo("nowhere");
  assert.equal(sent.length, 0);
  env.machines.pushBenchPrioritiesTo("pc");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, "pc");
});
