import { projectKey } from "../scripts/lib/dispatch/team-scope.ts";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject } from "../scripts/lib/team/project.ts";
import { acquireConsole, ensureConsole, stopConsole } from "../scripts/lib/runtime/console.ts";
import { runtimePath } from "../scripts/lib/runtime/state.ts";
import { createConsoleEvents, notifyConsoleHerdr } from "../scripts/lib/runtime/console-events.ts";
import { enqueueTask, needsQueuePass, nextQueueDeadline, pumpQueue } from "../scripts/lib/dispatch/queue.ts";
import { newDelivery, deliveryFor } from "../scripts/lib/dispatch/delivery.ts";
import { writeTaskMeta } from "../scripts/lib/tasks/cards.ts";
import { down, up } from "../scripts/lib/dispatch/launch.ts";
import { runPluginAction } from "../scripts/lib/runtime/plugin.ts";
import { mountConsole } from "../scripts/lib/ui/console-view.ts";
import { createTestRenderer } from "@opentui/core/testing";
import { claimCurrent, makeProject, runningWorkspace, taskMeta, twoResidentRoles, writeTask } from "./helpers.ts";

function fixture(run: (root: string, herdr: ReturnType<typeof runningWorkspace>) => void): void {
  const f = makeProject();
  try { twoResidentRoles(f.root); run(f.root, runningWorkspace()); } finally { f.cleanup(); }
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Console event did not arrive");
    await Bun.sleep(10);
  }
}

test("task file changes invalidate snapshots; Herdr notices and reports do not reread tasks", async () => {
  const f = makeProject();
  twoResidentRoles(f.root);
  const events = createConsoleEvents(loadProject(f.root));
  let notices = 0;
  const unsubscribe = events.subscribe(() => { notices++; });
  try {
    events.load();
    // Native events from fixture creation may arrive after the watcher attaches.
    await Bun.sleep(250);
    const initial = events.load();
    expect(events.load()).toBe(initial);
    const beforeHerdr = notices;
    notifyConsoleHerdr(); await until(() => notices > beforeHerdr);
    expect(events.load()).toBe(initial);
    writeTask(f.root, "0001-added", taskMeta());
    await until(() => events.load().tasks.length === 1);
    let changed = events.load();
    expect(changed).not.toBe(initial);
    const taskDir = join(f.root, ".herdr/tasks/0001-added");
    writeFileSync(join(taskDir, "replacement"), "title: Atomic edit\npriority: P1\nstatus: todo\nrole: dev\n");
    renameSync(join(taskDir, "replacement"), join(taskDir, ".task.yaml"));
    await until(() => events.load().tasks[0]?.title === "Atomic edit");
    rmSync(taskDir, { recursive: true });
    await until(() => events.load().tasks.length === 0);
    changed = events.load();
    mkdirSync(join(f.root, ".herdr/reports"), { recursive: true });
    writeFileSync(join(f.root, ".herdr/reports/report.md"), "Output only");
    await Bun.sleep(180);
    expect(events.load()).toBe(changed);
    const agreement = join(f.root, "TEAM.md");
    rmSync(agreement);
    await until(() => !events.load().hasTeamFile);
    writeFileSync(join(f.root, "team-save.tmp"), "# Updated agreement\n");
    renameSync(join(f.root, "team-save.tmp"), agreement);
    await until(() => events.load().hasTeamFile);
    changed = events.load();
    writeFileSync(join(f.root, "agents-save.tmp"), JSON.stringify({ codex: { default: { model: "default" } } }));
    renameSync(join(f.root, "agents-save.tmp"), join(f.root, "agents.json"));
    await until(() => events.load() !== changed);
    changed = events.load();
    writeFileSync(join(f.root, "unrelated.txt"), "Not team state");
    await Bun.sleep(180);
    expect(events.load()).toBe(changed);
    expect(events.load(true)).not.toBe(changed);
    const before = notices;
    stopConsole(loadProject(f.root)); // No owner: no stop notice is written.
    const lease = acquireConsole(loadProject(f.root));
    stopConsole(loadProject(f.root));
    await until(() => notices > before);
    expect(lease.stopped()).toBe(true); lease.close();
  } finally { unsubscribe(); events.close(); f.cleanup(); }
});

test("native events wake queued work when a busy receiver becomes idle without task edits", async () => {
  const f = makeProject();
  twoResidentRoles(f.root); writeTask(f.root, "0001-event", taskMeta());
  const h = runningWorkspace(); h.state.agents[0]!.agent_status = "working";
  h.state.agents[0]!.tokens = { ...h.state.agents[0]!.tokens, team_role: "dev", team_task_id: "0001" };
  enqueueTask(loadProject(f.root), "0001");
  const events = createConsoleEvents(loadProject(f.root));
  const screen = await createTestRenderer({ width: 100, height: 30 });
  const app = mountConsole(screen.renderer, { initial: events.load(), load: events.load, herdr: h,
    subscribe: events.subscribe, intervalMs: 0, showAll: false, nextDeadline: nextQueueDeadline,
    tick: () => { const p = events.load(); if (needsQueuePass(p)) { pumpQueue(p, h); events.invalidate(); } } });
  try {
    expect(deliveryFor(loadProject(f.root).tasks[0]!)?.state).toBe("queued");
    h.state.agents[0]!.agent_status = "idle";
    notifyConsoleHerdr();
    await until(() => deliveryFor(loadProject(f.root).tasks[0]!)?.state === "running");
    expect(h.calls.filter(call => call.startsWith("agent prompt"))).toHaveLength(1);
    await Bun.sleep(180);
    expect(h.calls.filter(call => call.startsWith("agent prompt"))).toHaveLength(1);
    h.state.agents = [];
    notifyConsoleHerdr();
    await until(() => deliveryFor(loadProject(f.root).tasks[0]!)?.state === "failed");
  } finally { app.dispose(); events.close(); await screen.dispose(); f.cleanup(); }
});

test("missing watched directories recover and closed readers stop receiving notices", async () => {
  const f = makeProject(); rmSync(join(f.root, ".herdr"), { recursive: true });
  const events = createConsoleEvents(loadProject(f.root));
  let notices = 0; events.subscribe(() => { notices++; });
  try {
    expect(events.load().tasks).toHaveLength(0);
    writeTask(f.root, "0001-recovered", taskMeta());
    expect(events.load().tasks).toHaveLength(1);
    events.close(); const before = notices;
    notifyConsoleHerdr(); await Bun.sleep(180);
    expect(notices).toBe(before);
    expect(() => events.load()).toThrow(/closed/);
  } finally { events.close(); f.cleanup(); }
});

test("Herdr notices are isolated by socket context", async () => {
  const f = makeProject(), previous = process.env.HERDR_SOCKET_PATH;
  process.env.HERDR_SOCKET_PATH = join(f.root, "a.sock");
  const a = createConsoleEvents(loadProject(f.root)); a.load();
  let aNotices = 0, bNotices = 0; a.subscribe(() => { aNotices++; });
  process.env.HERDR_SOCKET_PATH = join(f.root, "b.sock");
  const b = createConsoleEvents(loadProject(f.root)); b.load(); b.subscribe(() => { bNotices++; });
  try {
    await Bun.sleep(250); aNotices = 0; bNotices = 0;
    notifyConsoleHerdr(); await until(() => bNotices > 0);
    expect(aNotices).toBe(0);
  } finally {
    a.close(); b.close(); f.cleanup();
    if (previous === undefined) delete process.env.HERDR_SOCKET_PATH; else process.env.HERDR_SOCKET_PATH = previous;
  }
});

test("running deliveries do not time out into uncertain on a 60s clock, and timers stop on disposal", async () => {
  const f = makeProject(); twoResidentRoles(f.root); writeTask(f.root, "0001-timeout", taskMeta());
  const p = loadProject(f.root), d = newDelivery("dev", "dispatch", new Date(Date.now() - 120_000));
  writeTaskMeta(p, p.tasks[0]!, { delivery: { ...d, state: "running" } });
  const h = runningWorkspace(); let ticks = 0;
  const screen = await createTestRenderer({ width: 100, height: 30 });
  const app = mountConsole(screen.renderer, { initial: loadProject(f.root), load: () => loadProject(f.root), herdr: h,
    intervalMs: 0, showAll: false, nextDeadline: nextQueueDeadline, tick: () => { ticks++; pumpQueue(p, h); } });
  try {
    expect(nextQueueDeadline(loadProject(f.root))).toBeUndefined();
    await Bun.sleep(80);
    expect(deliveryFor(loadProject(f.root).tasks[0]!)?.state).toBe("running");
    app.dispose();
    const after = ticks;
    await Bun.sleep(80);
    expect(ticks).toBe(after);
    expect(h.calls.filter(call => call.startsWith("agent prompt"))).toHaveLength(0);
  } finally { app.dispose(); await screen.dispose(); f.cleanup(); }
});

test("up leaves the display alone; opening the TUI pane explicitly creates one owned tab", () => fixture((root, h) => {
  const p = loadProject(root);
  up(p, h);
  expect(h.calls.some(c => c.startsWith("plugin pane open console"))).toBe(false);
  expect(ensureConsole(p, h, "w1").action).toBe("started");
  const pane = h.state.panes.find((p) => p.tokens?.team_console_project)!;
  expect(pane.workspace_id).toBe("w1");
  expect(pane.cwd).toBe(root);
  expect(h.calls.some(c => c.startsWith("plugin pane open console") && c.endsWith("focus=false"))).toBe(true);
  // Pending native launches are reused before the child has claimed its lease.
  ensureConsole(p, h, "w1");
  expect(h.calls.filter(c => c.startsWith("plugin pane open console"))).toHaveLength(1);
  expect(h.calls.filter(c => c.startsWith("pane run"))).toHaveLength(0);
  expect(h.calls.filter((c) => c.startsWith("agent prompt"))).toHaveLength(0);
}));

test("a live Console owner is reused, without sending more terminal input", () => fixture((root, h) => {
  const p = loadProject(root);
  const created = ensureConsole(p, h, "w1");
  const oldPane = process.env.HERDR_PANE_ID;
  process.env.HERDR_PANE_ID = created.paneId;
  const lease = acquireConsole(p);
  try {
    h.calls.length = 0;
    expect(ensureConsole(p, h, "w1")).toMatchObject({ action: "reused", paneId: created.paneId });
    expect(h.calls).toEqual([]);
    expect(() => acquireConsole(p)).toThrow(/already running/);
    expect(ensureConsole(p, h, "another").action).toBe("failed");
  } finally {
    lease.close();
    if (oldPane === undefined) delete process.env.HERDR_PANE_ID; else process.env.HERDR_PANE_ID = oldPane;
  }
}));

test("Console can restart immediately after its registered owner exits", () => fixture((root, h) => {
  const p = loadProject(root);
  expect(ensureConsole(p, h, "w1").action).toBe("started");
  const lease = acquireConsole(p);
  lease.close();
  expect(ensureConsole(p, h, "w1").action).toBe("started");
  expect(h.calls.filter(call => call.startsWith("plugin pane open console"))).toHaveLength(2);
  expect(h.calls.filter(call => call.startsWith("pane run"))).toHaveLength(0);
}));

test("a stale or busy old Console pane is left untouched when opening a native pane", () => fixture((root, h) => {
  const p = loadProject(root);
  const old = ensureConsole(p, h, "w1");
  h.paneIsShell = () => { throw new Error("Native Console launch must not inspect a shell"); };
  writeFileSync(runtimePath(p, "console-launch.json"), "{}");
  h.calls.length = 0;
  const next = ensureConsole(p, h, "w1");
  expect(next.action).toBe("started");
  expect(next.paneId).not.toBe(old.paneId);
  expect(h.calls.some(call => call.startsWith("pane run") || call.startsWith("pane close"))).toBe(false);
}));

test("a stopped Console releases ownership; a fresh owner ignores the old stop request", () => fixture((root) => {
  const p = loadProject(root);
  const first = acquireConsole(p);
  expect(first.stopped()).toBe(false);
  stopConsole(p);
  expect(first.stopped()).toBe(true);
  first.close();
  const second = acquireConsole(p);
  try { expect(second.stopped()).toBe(false); } finally { second.close(); }
}));

test("dead Console owners can be recovered without signalling a process", () => fixture((root) => {
  const p = loadProject(root);
  const lease = acquireConsole(p);
  lease.close();
  writeFileSync(runtimePath(p, "console.json"), JSON.stringify({ pid: 2147483647, nonce: "old" }));
  const recovered = acquireConsole(p);
  recovered.close();
}));

test("down requests a graceful Console stop before closing agents", () => fixture((root, h) => {
  const p = loadProject(root), lease = acquireConsole(p);
  try {
    const close = h.paneClose;
    h.paneClose = (id) => { expect(lease.stopped()).toBe(true); close(id); };
    expect(down(p, h).stopped).toHaveLength(2);
  } finally { lease.close(); }
}));

test("Console drives queued delivery and restores the terminal when quitting", async () => {
  const f = makeProject();
  try {
    twoResidentRoles(f.root);
    writeTask(f.root, "0001-a", taskMeta());
    const p = loadProject(f.root), h = runningWorkspace();
    enqueueTask(p, "0001");
    const screen = await createTestRenderer({ width: 120, height: 45 });
    try {
      mountConsole(screen.renderer, { initial: p, load: () => loadProject(f.root), herdr: h,
        intervalMs: 0, showAll: false,
        tick: () => { pumpQueue(loadProject(f.root), h); } });
      await screen.renderOnce();
      expect(screen.captureCharFrame()).toContain("Team Console");
      screen.mockInput.pressKey("q");
      await screen.renderer.closed;
      expect(screen.renderer.isDestroyed).toBe(true);
    } finally { await screen.dispose(); }
    expect(h.calls.filter((c) => c.startsWith("agent prompt"))).toHaveLength(1);
  } finally { f.cleanup(); }
});


test("native launch failure is reported without injecting terminal input; the next attempt can recover", () => fixture((root, h) => {
  const open = h.pluginPaneOpen;
  h.pluginPaneOpen = () => { throw new Error("Plugin is disabled"); };
  expect(ensureConsole(loadProject(root), h, "w1")).toMatchObject({ action: "failed", failure: "Plugin is disabled" });
  expect(existsSync(runtimePath(loadProject(root), "console-launch.json"))).toBe(false);
  h.pluginPaneOpen = open;
  expect(ensureConsole(loadProject(root), h, "w1").action).toBe("started");
  expect(h.calls.some(call => call.startsWith("pane run"))).toBe(false);
}));

test("the Console action follows invocation context, fixes its tab name, and reuses the scheduler", () => fixture((root, h) => {
  h.state.focusedCwd = "/unrelated";
  const context = JSON.stringify({ workspace_id: "w1", focused_pane_id: h.state.panes[0]!.pane_id });
  expect(runPluginAction("open-console", h, context)).toMatchObject({ action: "started", root: realpathSync(root) });
  expect(runPluginAction("open-console", h, context).action).toBe("reused");
  expect(h.calls.filter(call => call.startsWith("plugin pane open console"))).toHaveLength(1);
  expect(h.calls.some(call => call.startsWith("tab focus"))).toBe(true);
  const consoleTab = h.state.tabs.find(tab => tab.label === "console")!;
  expect(consoleTab).toBeDefined();
  consoleTab.label = "Custom title";
  runPluginAction("open-console", h, context);
  expect(consoleTab.label).toBe("console");
  expect(h.calls.some(call => call.startsWith("agent prompt") || call.startsWith("pane run"))).toBe(false);
  const before = h.calls.length;
  expect(() => runPluginAction("open-console", h, undefined)).toThrow(/context/);
  expect(() => runPluginAction("open-console", h, JSON.stringify({ workspace_id: "w1", focused_pane_cwd: "" }))).toThrow(/No team project/);
  expect(() => runPluginAction("open-console", h, JSON.stringify({ workspace_id: "w1", focused_pane_id: "closed" }))).toThrow(/moved or closed/);
  h.state.workspaces[0]!.tokens = { team_project: "foreign" };
  expect(() => runPluginAction("open-console", h, context)).toThrow(/another project/);
  expect(h.calls).toHaveLength(before);
}));

test("console --sample works outside a team and Herdr without touching project or runtime files", () => {
  const root = mkdtempSync(join(tmpdir(), "herdr-console-sample-"));
  try {
    const bin = join(root, "bin"); mkdirSync(bin);
    const marker = join(root, "herdr-was-called");
    const herdr = join(bin, "herdr");
    writeFileSync(herdr, `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(marker)}, 'unexpected'); process.exit(1);\n`);
    chmodSync(herdr, 0o755);
    const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/tui-console.ts"), "--sample", ...args], {
      cwd: root, env: { ...process.env, HERDR_ENV: "0", HERDR_PLUGIN_STATE_DIR: join(root, "state"), PATH: `${bin}:${process.env.PATH}` },
      stdout: "pipe", stderr: "pipe",
    });
    const result = cli("--once");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("SAMPLE");
    expect(result.stdout.toString()).toContain("0083");
    expect(result.stdout.toString()).not.toContain("\x1b");
    expect(result.stderr.toString()).toBe("");
    expect(cli("--line").exitCode).toBe(2);
    expect(existsSync(marker)).toBe(false);
    expect(readdirSync(root)).toEqual(["bin"]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("opening Console from a task workspace never uses it as a missing main workspace", () => fixture((root, h) => {
  h.state.workspaces[0]!.tokens = { team_project: projectKey(loadProject(root)), team_root: "0" };
  expect(() => runPluginAction("open-console", h, JSON.stringify({ workspace_id: "w1", focused_pane_id: h.state.panes[0]!.pane_id }))).toThrow(/main project workspace/);
  expect(h.calls.some(call => call.startsWith("plugin pane open"))).toBe(false);
}));
