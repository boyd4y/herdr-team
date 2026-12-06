import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadProject } from "../scripts/lib/team/project.ts";
import { deliveryFor, newDelivery } from "../scripts/lib/dispatch/delivery.ts";
import { inboxDeliveries, readInboxDelivery } from "../scripts/lib/dispatch/inbox.ts";
import { handoff } from "../scripts/lib/tasks/handoff.ts";
import { dispatch } from "../scripts/lib/dispatch/launch.ts";
import { claimTask, enqueueTask, flushTaskHistory, pumpQueue, queueRows, retryDelivery } from "../scripts/lib/dispatch/queue.ts";
import { editTask, setTaskDisposition, writeTaskMeta } from "../scripts/lib/tasks/cards.ts";
import { claimCurrent, makeProject, runningWorkspace, taskMeta, twoResidentRoles, writeRole, writeTask } from "./helpers.ts";

function fixture(run: (f: ReturnType<typeof setup>) => void): void {
  const f = setup();
  try { run(f); } finally { f.cleanup(); }
}
function setup() {
  const p = makeProject();
  twoResidentRoles(p.root);
  writeTask(p.root, "0001-a", taskMeta({ handoff: ["docs", "dev"] }));
  writeTask(p.root, "0002-b", taskMeta());
  const herdr = runningWorkspace();
  // Existing task sessions, distinct from any resident conversation tabs.
  herdr.state.agents[0]!.tokens = { ...herdr.state.agents[0]!.tokens, team_role: "dev", team_task_id: "0001" };
  herdr.state.agents[1]!.tokens = { ...herdr.state.agents[1]!.tokens, team_role: "docs", team_task_id: "0001" };
  const load = () => loadProject(p.root);
  const task = (id = "0001") => load().tasks.find((t) => t.id === id)!;
  const prompts = () => herdr.calls.filter((c) => c.startsWith("agent prompt"));
  return { ...p, herdr, load, task, prompts };
}

test("only explicitly enqueued cards are scheduled", () => fixture((f) => {
  expect(pumpQueue(f.load(), f.herdr)).toEqual([]);
  expect(f.prompts()).toEqual([]);
  enqueueTask(f.load(), "0002");
  expect(pumpQueue(f.load(), f.herdr)).toMatchObject([{ id: "0002", state: "running" }]);
  expect(f.task().meta.delivery).toBeUndefined();
}));

test("handoff summary is recorded on the task and inlined directly into the next assignment prompt", () => fixture(f => {
  const prompts: string[] = [];
  f.herdr.agentPrompt = (_pane, text) => { prompts.push(text); };
  dispatch(f.load(), f.herdr, "0001");
  expect(prompts[0]).toContain("Task description:\n任务描述");
  const first = deliveryFor(f.task())!.id;
  expect(readInboxDelivery(f.load(), first)).toMatchObject({ sender: "Project dispatch", recipient: "dev", read: false });
  handoff(f.load(), f.herdr, "0001", new Date(), { summary: "Ready for docs\n\n- Review the example" });
  expect(prompts[1]).toContain("Handoff summary (dev):\nReady for docs\n\n- Review the example");
  const second = deliveryFor(f.task())!.id;
  const message = { sender: "dev", recipient: "docs", read: false, body: "Ready for docs\n\n- Review the example" };
  expect(readInboxDelivery(f.load(), second)).toMatchObject(message);
  const cli = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/cli.ts"), "inbox", "read", second, "--json"], { cwd: f.root });
  expect(cli.exitCode).toBe(0);
  expect(JSON.parse(cli.stdout.toString())).toMatchObject(message);
  handoff(f.load(), f.herdr, "0001", new Date(), { summary: "Docs complete" });
  expect(prompts[2]).toContain("Handoff summary (docs):\nDocs complete");
}));

test("readInboxDelivery falls back gracefully when a handoff summary is omitted or missing", () => fixture(f => {
  dispatch(f.load(), f.herdr, "0001");
  const first = deliveryFor(f.task())!.id;
  expect(readInboxDelivery(f.load(), first)?.body).toBe("任务描述");
  handoff(f.load(), f.herdr, "0001", new Date());
  const second = deliveryFor(f.task())!.id;
  const noSummary = "No handoff summary was provided. Open task #0001 for details.";
  expect(readInboxDelivery(f.load(), second)?.body).toBe(noSummary);
  const cli = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/cli.ts"), "inbox", "read", second, "--json"], { cwd: f.root });
  expect(cli.exitCode).toBe(0);
  expect(JSON.parse(cli.stdout.toString())).toMatchObject({ body: noSummary, id: "0001", read: false });
  handoff(f.load(), f.herdr, "0001", new Date(), { summary: "Docs complete" });
  const third = deliveryFor(f.task())!;
  writeTaskMeta(f.load(), f.task(), { delivery: { ...third, summary_ref: "missing-history-marker" } });
  expect(readInboxDelivery(f.load(), third.id)?.body).toBe("Handoff summary unavailable. Open task #0001 for details.");
}));

test("the full chain for a re-review preserves the claimed delivery and later validators", () => fixture(f => {
  writeRole(f.root, "test", { kind: "codex" });
  writeRole(f.root, "lead", { kind: "codex" });
  writeTaskMeta(f.load(), f.task(), { handoff: ["docs", "dev", "test", "lead"] });
  dispatch(f.load(), f.herdr, "0001");
  handoff(f.load(), f.herdr, "0001", new Date(), { delivery: claimCurrent(f.root), summary: "Ready for review" });
  handoff(f.load(), f.herdr, "0001", new Date(), { delivery: claimCurrent(f.root), summary: "Rework requested" });
  const current = claimCurrent(f.root);
  const before = deliveryFor(f.task());
  expect(f.task().handoff).toEqual(["test", "lead"]);
  const cli = Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/cli.ts"),
    "task", "update", "0001", "--handoff", "docs,dev,test,lead", "--force", "--root", f.root], { cwd: f.root });
  expect(cli.stderr.toString()).toBe("");
  expect(cli.exitCode).toBe(0);
  expect(f.task().role).toBe("dev");
  expect(deliveryFor(f.task())).toEqual(before);
  handoff(f.load(), f.herdr, "0001", new Date(), { delivery: current, summary: "Ready for re-review" });
  expect(f.task().role).toBe("docs");
  expect(f.task().handoff).toEqual(["dev", "test", "lead"]);
}));

test("delivery references the current root agreement and reads only the current Inbox message", () => fixture((f) => {
  const agreement = join(f.root, "TEAM.md");
  writeFileSync(agreement, "# Team\nProject: public widget.\nWorkflow: dev to docs.\n");
  // These retained files must not compete with the shared agreement.
  writeFileSync(join(f.root, ".herdr/identity.md"), "Obsolete project context");
  writeFileSync(join(f.root, ".herdr/workflow.md"), "Obsolete workflow");
  const prompts: string[] = [];
  f.herdr.agentPrompt = (_pane, text) => { prompts.push(text); };
  dispatch(f.load(), f.herdr, "0001");
  expect(prompts).toHaveLength(1);
  const revision = (prompt: string) => prompt.split("\n").find(line => line.startsWith(`Team agreement: ${agreement} (revision `));
  expect(revision(prompts[0]!)).toBeDefined();
  expect(prompts[0]).not.toContain("Project: public widget.");
  expect(prompts[0]).not.toContain("Obsolete");
  const delivery = claimCurrent(f.root);
  writeFileSync(agreement, "# Team\nUpdated shared context; future tasks use dev only.\n");
  handoff(f.load(), f.herdr, "0001", new Date(), { delivery, summary: "Ready for docs" });
  expect(prompts).toHaveLength(2);
  expect(revision(prompts[1]!)).toBeDefined();
  expect(revision(prompts[1]!)).not.toBe(revision(prompts[0]!));
  expect(prompts[1]).not.toContain("Updated shared context");
  const docs = deliveryFor(f.task())!.id;
  expect(prompts[1]).toContain("Ready for docs");
  expect(prompts[1]).not.toContain("herdr-team inbox read");
  expect(readInboxDelivery(f.load(), docs)?.body).toBe("Ready for docs");
  expect(f.task().role).toBe("docs");
  expect(f.task().handoff).toEqual(["dev"]);
  handoff(f.load(), f.herdr, "0001", new Date(), { summary: "Docs complete" });
  expect(prompts).toHaveLength(3);
  expect(revision(prompts[2]!)).toBe(revision(prompts[1]!));
}));

test.each(["working", "blocked", "unknown"])("busy receiver %s waits on disk, then drains when idle", (status) => fixture((f) => {
  f.herdr.state.agents[0]!.agent_status = status;
  expect(dispatch(f.load(), f.herdr, "0001")[0]!.action).toBe("queued");
  if (status === "blocked") {
    expect(f.task().status).toBe("todo");
    expect(deliveryFor(f.task())?.reason).toBe("Agent is waiting for input");
  }
  const id = deliveryFor(f.task())!.id;
  enqueueTask(f.load(), "0001");
  expect(deliveryFor(f.task())!.id).toBe(id);
  expect(f.prompts()).toHaveLength(0);
  f.herdr.state.agents[0]!.agent_status = "idle";
  expect(pumpQueue(loadProject(f.root), f.herdr)).toMatchObject([{ state: "running" }]);
  expect(deliveryFor(f.task())!.id).toBe(id);
}));

test("a running task session does not hold the role for other tasks", () => fixture((f) => {
  dispatch(f.load(), f.herdr, "0001");
  enqueueTask(f.load(), "0002");
  const first = deliveryFor(f.task())!.id;
  pumpQueue(f.load(), f.herdr);
  expect(deliveryFor(f.task("0002"))!.state).toBe("running");
  expect(f.prompts()).toHaveLength(2);
  const result = handoff(f.load(), f.herdr, "0001", new Date(), { delivery: first, summary: "Implementation complete" });
  expect(result.to).toBe("docs");
  pumpQueue(f.load(), f.herdr);
  expect(deliveryFor(f.task("0002"))!.state).toBe("running");
  expect(deliveryFor(f.task())!.state).toBe("running");
  const before = readFileSync(join(f.root, ".herdr/tasks/0001-a/.task.yaml"), "utf8");
  expect(handoff(f.load(), f.herdr, "0001", new Date(), { delivery: first }).duplicate).toBe(true);
  expect(readFileSync(join(f.root, ".herdr/tasks/0001-a/.task.yaml"), "utf8")).toBe(before);
}));

test("handoff rejects stale delivery IDs and queued deliveries cannot finish early", () => fixture((f) => {
  dispatch(f.load(), f.herdr, "0001");
  const d = deliveryFor(f.task())!;
  expect(() => handoff(f.load(), f.herdr, "0001", new Date(), { delivery: "stale" })).toThrow(/Stale/);
  expect(() => claimTask(f.load(), "0001", "stale")).toThrow(/Stale/);
  f.herdr.state.agents[1]!.agent_status = "working";
  handoff(f.load(), f.herdr, "0001", new Date(), { delivery: d.id });
  const next = deliveryFor(f.task())!;
  expect(next.state).toBe("queued");
  expect(() => handoff(f.load(), f.herdr, "0001", new Date())).toThrow(/queued/);
  expect(() => claimTask(f.load(), "0001", next.id)).toThrow(/queued/);
  expect(f.task().handoff).toEqual(["dev"]);
}));

test("legacy sending/uncertain deliveries normalize to failed and legacy submitted/claimed normalize to running", () => fixture((f) => {
  const now = new Date("2026-10-17T00:00:00Z");
  writeTaskMeta(f.load(), f.task(), { delivery: { ...newDelivery("dev", "dispatch", now), state: "sending", sent_at: now.toISOString() } });
  expect(deliveryFor(f.task())!.state).toBe("failed");
  writeTaskMeta(f.load(), f.task(), { delivery: { ...newDelivery("dev", "dispatch", now), state: "uncertain", sent_at: now.toISOString() } });
  expect(deliveryFor(f.task())!.state).toBe("failed");
  writeTaskMeta(f.load(), f.task(), { delivery: { ...newDelivery("dev", "dispatch", now), state: "submitted", sent_at: now.toISOString() } });
  expect(deliveryFor(f.task())!.state).toBe("running");
  // No 60s timeout flips running to uncertain.
  pumpQueue(f.load(), f.herdr, new Date(now.getTime() + 61_000));
  expect(deliveryFor(f.task())!.state).toBe("running");
  expect(f.prompts()).toHaveLength(0);
}));

test("a running agent that disappears becomes failed; retry uses a new token", () => fixture((f) => {
  dispatch(f.load(), f.herdr, "0001");
  const old = deliveryFor(f.task())!.id;
  f.herdr.state.agents = [];
  pumpQueue(f.load(), f.herdr);
  expect(deliveryFor(f.task())!.state).toBe("failed");
  retryDelivery(f.load(), "0001");
  expect(deliveryFor(f.task())!.id).not.toBe(old);
  expect(() => claimTask(f.load(), "0001", old)).toThrow(/Stale/);
  expect(() => retryDelivery(f.load(), "0001")).toThrow(/Only failed/);
}));

test("running deliveries reconcile against one agent snapshot per queue pass", () => fixture((f) => {
  f.herdr.state.agents = [];
  for (const id of ["0001", "0002"]) {
    f.herdr.live(`dev-${id}`);
    const pane = f.herdr.state.agents.at(-1)!.pane_id!;
    const project = f.load(), task = project.tasks.find(task => task.id === id)!;
    writeTaskMeta(project, task, { status: "doing", execution: "task",
      delivery: { ...newDelivery("dev", "dispatch", new Date()), state: "running", pane_id: pane } });
  }
  let reads = 0;
  const agentList = f.herdr.agentList;
  f.herdr.agentList = () => { reads++; return agentList(); };
  expect(pumpQueue(f.load(), f.herdr)).toEqual([]);
  expect(reads).toBe(2); // One reconciliation snapshot, one fresh sidebar snapshot.
  expect(f.load().tasks.every(task => deliveryFor(task)?.state === "running")).toBe(true);
}));

test.each(["archive", "reassign"])("%s invalidates an unsent assignment", (action) => fixture((f) => {
  enqueueTask(f.load(), "0001");
  const old = deliveryFor(f.task())!.id;
  if (action === "reassign") editTask(f.load(), "0001", { role: "docs" });
  else {
    expect(setTaskDisposition(f.load(), "0001", "archived")).toMatchObject({ status: "todo", meta: { disposition: "archived" } });
    expect(() => enqueueTask(f.load(), "0001")).toThrow(/Restore task/);
  }
  pumpQueue(f.load(), f.herdr);
  expect(deliveryFor(f.task())).toBeUndefined();
  expect(f.prompts()).toHaveLength(0);
  expect(() => claimTask(f.load(), "0001", old)).toThrow(/Stale/);
}));

test("dependencies delay delivery, priority chooses the next eligible card", () => fixture((f) => {
  writeTask(f.root, "0001-a", taskMeta({ depends_on: ["0002"], priority: "P0" }));
  enqueueTask(f.load(), "0001");
  enqueueTask(f.load(), "0002");
  expect(pumpQueue(f.load(), f.herdr)).toMatchObject([{ id: "0001", state: "queued" }, { id: "0002", state: "running" }]);
  handoff(f.load(), f.herdr, "0002", new Date());
  expect(deliveryFor(f.task())!.state).toBe("running");
}));

test("pending history survives a restart and replays exactly once", () => fixture((f) => {
  const pending = "- resumed history\n<!-- team-operation:recovery-test -->";
  writeTaskMeta(f.load(), f.task(), { pending_history: pending });
  pumpQueue(f.load(), f.herdr);
  writeTaskMeta(f.load(), f.task(), { pending_history: pending });
  flushTaskHistory(f.load(), f.task());
  expect(f.task().body.match(/resumed history/g)).toHaveLength(1);
  expect(f.task().meta.pending_history).toBeNull();
}));

test("malformed delivery records stop the scheduler before sending", () => fixture((f) => {
  writeTaskMeta(f.load(), f.task(), { delivery: { id: "bad" } });
  expect(() => pumpQueue(f.load(), f.herdr)).toThrow(/delivery/);
  expect(f.prompts()).toHaveLength(0);
}));

test("stop request is rechecked inside the queue lock", () => fixture((f) => {
  enqueueTask(f.load(), "0001");
  enqueueTask(f.load(), "0002");
  expect(pumpQueue(f.load(), f.herdr, new Date(), () => true)).toEqual([]);
  expect(queueRows(f.load()).every((r) => r.state === "queued")).toBe(true);
  expect(f.prompts()).toHaveLength(0);
}));

test("concurrent claim processes commit a single acknowledgement", async () => {
  const f = setup();
  try {
    dispatch(f.load(), f.herdr, "0001");
    const id = deliveryFor(f.task())!.id;
    const script = join(f.root, "claim-worker.ts");
    writeFileSync(script, `import { loadProject } from ${JSON.stringify(join(import.meta.dir, "../scripts/lib/team/project.ts"))};\nimport { claimTask } from ${JSON.stringify(join(import.meta.dir, "../scripts/lib/dispatch/queue.ts"))};\nconsole.log(JSON.stringify(claimTask(loadProject(process.argv[2]), "0001", process.argv[3])));`);
    const results = await Promise.all([1, 2].map(async () => {
      const p = Bun.spawn([process.execPath, script, f.root, id], { stdout: "pipe", stderr: "pipe" });
      const output = await new Response(p.stdout).text();
      expect(await p.exited).toBe(0);
      return JSON.parse(output).duplicate;
    }));
    expect(results.sort()).toEqual([false, true]);
    expect(deliveryFor(f.task())!.state).toBe("running");
  } finally { f.cleanup(); }
});

test("pumpQueue releases queue.lock during runtime submission so concurrent task operations do not block", () => fixture((f) => {
  enqueueTask(f.load(), "0001");
  let concurrentRan = false;
  const originalPrompt = f.herdr.agentPrompt;
  f.herdr.agentPrompt = (pane, prompt) => {
    // Runs synchronously inside submit(); would deadlock for 45s if queue.lock were held across RPC.
    enqueueTask(f.load(), "0002");
    concurrentRan = true;
    originalPrompt(pane, prompt);
  };
  expect(pumpQueue(f.load(), f.herdr)).toMatchObject([{ id: "0001", state: "running" }]);
  expect(concurrentRan).toBe(true);
  expect(deliveryFor(f.task("0001"))?.state).toBe("running");
  expect(deliveryFor(f.task("0002"))?.state).toBe("queued");
}));

test("failed submission does not clobber a concurrent blocked transition made while queue.lock was released", () => fixture((f) => {
  enqueueTask(f.load(), "0001");
  f.herdr.agentPrompt = () => {
    editTask(f.load(), "0001", { status: "blocked" }, true);
    throw new Error("transport timeout");
  };
  expect(pumpQueue(f.load(), f.herdr)).toMatchObject([{ id: "0001", state: "failed" }]);
  expect(f.task("0001").status).toBe("blocked");
  expect(deliveryFor(f.task("0001"))).toBeUndefined();
}));
