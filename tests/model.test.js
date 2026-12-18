import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childPath, pathKey, teamArgv } from "../desktop/mods/herdr-team/platform.js";
import { teamArgv as agentsArgv } from "../desktop/mods/herdr-team-agents/platform.js";
import { archivedTaskCards, boardColumns, completedIssueCards, completedTaskCards, consoleBinding, filterInbox, flowNodes, groupIssues, groupTasks, iterationGroups, iterationOptions, listFilters, listTasks,
  QUIET_THRESHOLD_MS, requirementsForIteration, roleRows, sameTeam, scopedTerminals, serviceSpace, sortTasks, taskAssignee, taskDeliveryNotice, taskDocument, taskFolder, taskQuietHint, taskReviewPhase, tasksForIteration, tasksWithIterations, teamSpace, waitingOn } from "../desktop/mods/herdr-team/model.js";

test("Service panels use the window's machine and only open local team and feature scopes", () => {
  const record = { root: "/project", space: "main", machine: null };
  const main = { id: "main", machine: null };
  const remote = { id: "workstation/main", machine: "workstation" };
  const view = { ...record, view_space: "feature", feature: "search@v1.0", checkout: "/worktrees/search" };
  assert.deepEqual(serviceSpace(consoleBinding(record, main), record), { root: "/project", space: "main" });
  assert.deepEqual(serviceSpace(consoleBinding(view, { id: "feature", machine: null }), view), { root: "/project", space: "feature" });
  assert.equal(serviceSpace(consoleBinding(record, remote), record), null);
  const legacy = { ...view, feature: undefined, task: "0001" };
  assert.equal(serviceSpace(consoleBinding(legacy, { id: "feature", machine: null }), legacy), null);
});

test("Windows Team bindings and file watches accept drive and UNC paths", () => {
  const space = { id: "worktree", machine: null };
  const root = "C:\\Dev Space\\项目";
  const binding = { space: "main", view_space: "worktree", task: "0001", machine: null, root, checkout: "\\\\server\\share\\worktree" };
  assert.deepEqual(consoleBinding(binding, space), { root, space: "main", machine: null });
  assert.throws(() => consoleBinding({ ...binding, checkout: "D:worktree" }, space), /Invalid project space binding/);
  assert.equal(pathKey(childPath("C:/Dev Space/项目", ".herdr/tasks")), `${pathKey(root)}/.herdr/tasks`);
  assert.equal(pathKey("\\\\?\\UNC\\server\\share\\worktree"), pathKey(binding.checkout));
});

test("Desktop Windows launchers pass arguments literally to the installed CLI", t => {
  const bin = mkdtempSync(join(tmpdir(), "Team Launcher 测试 "));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "herdr-team.cmd"), "This batch file must never run.");
  writeFileSync(join(bin, "herdr-team.mjs"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
  const args = ["task", "create", "--body", '文字 & %PATH% \"quote\"\n--status done', ""];
  const argv = teamArgv(args, "windows");
  assert.deepEqual(agentsArgv(args, "windows"), argv);
  assert.deepEqual(teamArgv(args, "macos", { on: "windows", onFolder: "C:/repo" }), argv);
  assert.equal(teamArgv(args, "windows", { on: "linux", cwd: "/repo" })[0], "/bin/sh");
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
  const result = spawnSync(process.execPath, ["--input-type=module", ...argv.slice(1)], { env: { ...env, PATH: `"${bin}"` }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});

test("Desktop Unix launchers work before PATH includes the shell or Team CLI", { skip: process.platform === "win32" }, t => {
  const home = mkdtempSync(join(tmpdir(), "Team Launcher 测试 "));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, ".local", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "herdr-team"), "#!/bin/sh\nprintf '%s\\n' \"$@\"\n", { mode: 0o755 });
  const args = ["service", "list", "--root", "/repo with space"];
  const argv = teamArgv(args, "macos");
  assert.deepEqual(agentsArgv(args, "macos"), argv);
  const result = spawnSync(argv[0], argv.slice(1), { env: { HOME: home, PATH: "" }, encoding: "utf8" });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  assert.deepEqual(result.stdout.trimEnd().split("\n"), args);
});

test("task assignee uses native agent and launch model only for the recorded live delivery", () => {
  const binding = { root: "/repo", space: "main", machine: null };
  const role = { name: "dev", kind: "codex", model: "configured-model" };
  const configured = { name: "Codex", icon: "icons/codex.svg", agent: true, tint: true };
  const programs = new Map([["codex", configured]]);
  const real = { name: "Live Codex", key: "codex", icon: "icons/codex.png", agent: true, tint: false };
  const terminal = { address: "t1", state: "live", pid: 31, program: real, argv: ["codex", "-m", "launch-model", "prompt"],
    labels: { "team.project": "/repo", "team.owner_space": "main", "herdr.space": "worktree", "team.runtime": "desktop",
      "team.role": "dev", "team.task": "0002", "team.delivery": "second" } };
  const task = { id: "0002", status: "doing", role: "dev", meta: { delivery: { id: "second", role: "dev", state: "claimed",
    runtime: "desktop", space: "main", terminal: "t1", process_id: 31 } } };
  const view = terminals => taskAssignee(task, roleRows([role], scopedTerminals(terminals, binding)), programs);
  assert.deepEqual(view([terminal]), { name: "dev", program: real, model: "launch-model", live: true, modelSource: "launch" });
  for (const wrong of [
    { ...terminal, address: "t2" },
    { ...terminal, address: "remote/t1" },
    { ...terminal, pid: 71 },
    { ...terminal, state: "finished" },
    { ...terminal, program: { name: "Shell", agent: false } },
    ...Object.entries({ "team.project": "/elsewhere", "team.owner_space": "other", "team.runtime": "tui", "team.role": "test",
      "team.task": "0001", "team.delivery": "first" }).map(([key, value]) => ({ ...terminal, labels: { ...terminal.labels, [key]: value } })),
  ]) {
    assert.deepEqual(view([wrong]), { name: "dev", program: configured, model: "configured-model", live: false, modelSource: "role" });
  }
});

test("history uses the configured agent and only displays a named model when known", () => {
  const program = { name: "Claude Code", icon: "icons/claude.svg", agent: true, tint: true };
  const catalog = new Map([["claude", program]]);
  const roles = [{ name: "review", kind: "claude", model: "default", instances: [] }];
  const task = { id: "0002", status: "done", role: "review", meta: { completed_deliveries: ["first"] } };
  assert.deepEqual(taskAssignee(task, roles, catalog), { name: "review", program, live: false, model: null, modelSource: null });
  assert.equal(taskAssignee(task, [{ ...roles[0], args: ["--model=claude-sonnet-4-6"] }], catalog).model, "claude-sonnet-4-6");
  assert.equal(taskAssignee({ ...task, status: "todo", meta: {} }, roles, catalog).program, null);
  assert.equal(taskAssignee({ ...task, meta: { ...task.meta, delivery: { id: "queued", state: "queued", role: "review" } } }, roles, catalog).program, null);
});

test("review cards distinguish code review from integration while staying in the Review column", () => {
  const tasks = [undefined, "queued", "running", "blocked"].map((state, idx) => ({
    id: String(idx), status: "review", meta: { integration: { state } },
  }));
  assert.deepEqual(tasks.map(taskReviewPhase), ["Awaiting review", "Awaiting merge", "Merging", "Merge blocked"]);
  assert.equal(taskReviewPhase({ status: "done", meta: { integration: { state: "done" } } }), null);
  assert.equal(boardColumns(tasks).find(column => column.status === "review").tasks.length, tasks.length);
});

test("the requirements filter offers only versions and keeps unscheduled cards under All", () => {
  const cards = [
    { id: "R0001", iteration: "v0.10", type: "requirement" },
    { id: "R0002", iteration: "", type: "defect" },
    { id: "R0003", iteration: "v0.2", type: "requirement" },
    { id: "R0004", iteration: "v0.2", type: "defect" },
    { id: "R0005", iteration: "requirement", type: "requirement" },
    { id: "R0006", iteration: "Backlog", type: "defect" },
  ];
  assert.deepEqual(iterationOptions(cards), ["v0.2", "v0.10"]);
  assert.deepEqual(requirementsForIteration(cards, "v0.2"), [cards[2], cards[3]]);
  assert.deepEqual(requirementsForIteration(cards, "v0.2", "defect"), [cards[3]]);
  assert.deepEqual(requirementsForIteration(cards, null, "defect"), [cards[1], cards[3], cards[5]]);
  assert.deepEqual(requirementsForIteration(cards, null), cards);
});

test("issues group by recorded workflow status after applying the type and iteration filters", () => {
  const cards = [
    { id: "R0001", iteration: "v1.2", type: "requirement", status: "in-progress" },
    { id: "R0002", iteration: "v1.2", type: "defect", status: "accepted", disposition: "archived" },
    { id: "R0003", iteration: "v1.2", type: "requirement", status: "ready", disposition: "deleted" },
    { id: "R0004", iteration: "v1.3", type: "defect", status: "accepted" },
    { id: "R0005", iteration: "v1.2", type: "defect", status: "ready" },
    { id: "R0006", iteration: "v1.2", type: "requirement", status: "planned" },
    { id: "R0007", iteration: "", type: "requirement", status: "backlog" },
  ];
  assert.deepEqual(groupIssues(cards, null).groups.map(group => group.status), ["ready", "in-progress", "planned", "backlog", "accepted"]);
  assert.deepEqual(groupIssues(cards, "v1.2", "defect"), { groups: [{ status: "ready", cards: [cards[4]] }], archived: [cards[1]] });
});

test("iteration options show active versions first and omit deleted versions", () => {
  const records = [
    { version: "v0.1.35", state: "archived" }, { version: "v0.1.7", state: "active" },
    { version: "v0.1.33", state: "deleted" }, { version: "v0.1.10", state: "active" },
  ];
  assert.deepEqual(iterationGroups(records, [{ iteration: "v0.1.33" }]), [
    { state: "active", versions: ["v0.1.10", "v0.1.7"] },
    { state: "archived", versions: ["v0.1.35"] },
  ]);
  assert.deepEqual(iterationGroups(null, [{ iteration: "v1.2" }]), [{ state: "active", versions: ["v1.2"] }]);
});

test("both task views use the shared iteration and retain task-only versions", () => {
  const issues = [{ id: "R0001", iteration: "v1.2" }];
  const tasks = tasksWithIterations([
    { id: "0001", status: "todo", meta: { requirement: "R0001" } },
    { id: "0002", status: "doing", meta: { requirement: "R0001", iteration: "v1.1" } },
    { id: "0003", status: "done", iteration: "v1.3" },
    { id: "0004", status: "todo" },
  ], issues);
  assert.deepEqual(iterationOptions([...tasks, ...issues]), ["v1.1", "v1.2", "v1.3"]);
  assert.deepEqual(tasksForIteration(tasks, null), tasks);
  assert.deepEqual(listTasks(tasksForIteration(tasks, "v1.2")).map(task => task.id), ["0001"]);
  assert.deepEqual(boardColumns(tasksForIteration(tasks, "v1.1")).flatMap(column => column.tasks).map(task => task.id), ["0002"]);
});

test("task detail separates description and recorded history and hides internal operation markers", () => {
  assert.deepEqual(taskDocument("需求说明\r\n\r\n## History\r\n- 用户记录\r\n<!-- team-operation:submit-1 -->\r\n## Delivery\r\n已提交"), {
    description: "需求说明", history: "- 用户记录\r\n## Delivery\r\n已提交",
  });
  assert.deepEqual(taskDocument("## 流转记录\n- 完成"), { description: "", history: "- 完成" });
  assert.deepEqual(taskDocument("Only the assignment."), { description: "Only the assignment.", history: "" });
});

test("space lookup never selects a project by a stale folder, cwd or display name", () => {
  const space = { id: "actual-id", name: "ccremote", folder: "/old/test", machine: null, active: true };
  const target = teamSpace([space], []);
  assert.equal(target.localId, "actual-id");
  assert.equal(consoleBinding(null, space), null);
  assert.deepEqual(consoleBinding({ root: "/real/project", space: "actual-id", machine: null }, space),
    { root: "/real/project", space: "actual-id", machine: null });
  assert.throws(() => consoleBinding({ root: "/old/test", space: "other-id", machine: null }, space));
  const renamed = { ...space, name: "other", folder: "/other/path" };
  assert.equal(teamSpace([renamed], []).key, target.key);
  const terminal = { address: "t1", state: "live", labels: { "team.owner_space": "actual-id", "team.project": "/real/project" } };
  assert.notEqual(teamSpace([space], [terminal]).key, target.key);
  assert.equal(teamSpace([space], [{ ...terminal, address: "remote/t1" }]).key, target.key);
  const remote = { ...space, id: "box/actual-id", machine: "box" };
  assert.deepEqual(consoleBinding({ root: "/remote/project", space: "actual-id", machine: null }, remote),
    { root: "/remote/project", space: "box/actual-id", machine: "box" });
});

test("tasks show newest first without rewriting the input", () => {
  const tasks = [{ id: "0039" }, { id: "0080" }, { id: "0042" }];
  assert.deepEqual(sortTasks(tasks).map(task => task.id), ["0080", "0042", "0039"]);
  assert.equal(tasks[0].id, "0039");
});

test("task spaces resolve only through explicit CLI parent mappings and retain one team scope", () => {
  const parent = consoleBinding({ root: "/repo", space: "main", machine: null }, { id: "main", machine: null });
  const child = consoleBinding({ root: "/repo", space: "main", view_space: "task-space", task: "0002", checkout: "/checkouts/0002", machine: null }, { id: "task-space", machine: null });
  assert.deepEqual(child, parent);
  assert.equal(sameTeam(parent, child), true);
  assert.equal(sameTeam(parent, { ...child, root: "/other" }), false);
  assert.equal(sameTeam(parent, { ...child, machine: "remote" }), false);
  assert.equal(sameTeam(parent, null), false);
  assert.throws(() => consoleBinding({ root: "/repo", space: "main", machine: null }, { id: "task-space", machine: null }));
  assert.throws(() => consoleBinding({ root: "/repo", space: "main", view_space: "task-space", task: "0002", machine: null }, { id: "task-space", machine: null }));
  assert.throws(() => consoleBinding({ root: "/repo", space: "main", view_space: "wrong", task: "0002", checkout: "/checkouts/0002", machine: null }, { id: "task-space", machine: null }));
  const space = { id: "task-space", active: true, machine: null };
  const terminal = { address: "t1", state: "live", labels: { "team.project": "/repo", "team.owner_space": "main", "herdr.space": "task-space" } };
  assert.notEqual(teamSpace([space], []).key, teamSpace([space], [terminal]).key);
  assert.deepEqual(scopedTerminals([terminal], child), [terminal]);
});

test("a remote Space uses its own Core binding and qualifies the owner and terminal addresses", () => {
  const record = { root: "/repo", space: "main", view_space: "task-space", task: "0002", checkout: "/checkouts/0002", machine: null };
  const space = { id: "box/task-space", machine: "box", active: true };
  const binding = consoleBinding(record, space);
  assert.deepEqual(binding, { root: "/repo", space: "box/main", machine: "box" });
  assert.equal(teamSpace([space], []).localId, "task-space");
  assert.throws(() => consoleBinding(record, { ...space, id: "other/task-space" }), /Invalid project space binding/);
  assert.throws(() => consoleBinding({ ...record, machine: "other" }, space), /Invalid project space binding/);
  const terminal = { address: "box/t1", state: "live", pid: 31, status: "working", program: { agent: true },
    labels: { "team.project": "/repo", "team.owner_space": "main", "herdr.space": "task-space", "team.role": "dev", "team.task": "0002",
      "team.runtime": "desktop", "team.delivery": "delivery" } };
  const roles = roleRows([{ name: "dev", kind: "codex" }], scopedTerminals([
    { ...terminal, address: "t1", status: "blocked" }, { ...terminal, address: "other/t1", status: "error" }, terminal,
  ], binding));
  const task = { id: "0002", status: "doing", role: "dev", meta: { delivery: { id: "delivery", role: "dev", state: "claimed",
    runtime: "desktop", space: "main", terminal: "t1", process_id: 31 } } };
  assert.equal(flowNodes(task, roles)[0].status, "working");
});

test("same root on another space or machine is not this team instance", () => {
  const terminal = { address: "t1", state: "live", labels: { "team.project": "/repo", "herdr.space": "s1", "team.role": "dev" } };
  const terminals = [terminal,
    { ...terminal, address: "t2", labels: { ...terminal.labels, "herdr.space": "s2" } },
    { ...terminal, address: "box/t1" },
    { ...terminal, address: "t3", labels: { ...terminal.labels, "team.project": "/other" } },
    { ...terminal, address: "t4", state: "finished" },
  ];
  assert.deepEqual(scopedTerminals(terminals, { root: "/repo", space: "s1" }), [terminal]);
  assert.deepEqual(scopedTerminals(terminals, { root: "/repo", space: "box/s1", machine: "box" }).map(terminal => terminal.address), ["box/t1"]);
  assert.deepEqual(scopedTerminals(terminals, { root: "/repo" }), []);
  const taskSpace = { ...terminal, address: "t5", labels: { ...terminal.labels, "herdr.space": "task-space", "team.owner_space": "s1" } };
  assert.deepEqual(scopedTerminals([taskSpace], { root: "/repo", space: "s1" }), [taskSpace]);
  assert.deepEqual(scopedTerminals([taskSpace], { root: "/repo", space: "s2" }), []);
});

test("missing program reports stay unknown, including live shell recovery", () => {
  const roles = [{ name: "dev", kind: "codex", model: "default" }];
  const terminals = [{ address: "t1", status: null, labels: { "team.role": "dev" } }];
  assert.equal(roleRows(roles, terminals)[0].status, "unknown");
  assert.equal(flowNodes({ role: "dev", status: "doing", handoff: [] }, roleRows(roles, terminals))[0].status, "assigned");
});

test("parallel instances remain distinct; an agent done report cannot complete the task", () => {
  const roles = roleRows([{ name: "dev", kind: "codex", preset: "dev" }], [
    { address: "t1", status: "done", labels: { "team.role": "dev", "team.task": "0041" } },
    { address: "t2", status: "blocked", labels: { "team.role": "dev", "team.task": "0042" } },
  ]);
  assert.equal(roles[0].instances.length, 2);
  assert.equal(roles[0].harness, "codex");
  const task = { role: "dev", status: "doing", handoff: ["test"] };
  flowNodes(task, roles);
  assert.equal(task.status, "doing");
  assert.deepEqual(task.handoff, ["test"]);
});

test("the path follows the task's assignees rather than a predefined workflow", () => {
  const flow = flowNodes({ role: "doc", status: "todo", handoff: ["owner"] }, []);
  assert.deepEqual(flow.map(node => node.name), ["doc", "owner"]);
  assert.deepEqual(flow.map(node => node.status), ["ready", "next"]);
});

test("the flow uses only the current delivery, even when an older session is blocked", () => {
  const terminal = (address, task, delivery, status) => ({ address, status, program: { agent: true },
    labels: { "team.role": "dev", "team.task": task, "team.delivery": delivery, "team.runtime": "desktop", "herdr.space": "main" } });
  const old = terminal("t1", "0042", "old", "blocked");
  const current = terminal("t2", "0042", "new", "working");
  const other = terminal("t3", "0041", "other", "error");
  const delivery = { id: "new", role: "dev", state: "claimed", runtime: "desktop", space: "main", terminal: "t2" };
  const task = { id: "0042", role: "dev", status: "doing", handoff: ["test"], meta: { delivery } };
  const flow = (task, terminals) => flowNodes(task, roleRows([{ name: "dev", kind: "codex" }], terminals)).map(node => node.status);
  assert.deepEqual(flow(task, [old, other, current]), ["working", "next"]);
  assert.deepEqual(flow(task, [{ ...current, status: "blocked" }]), ["needs input", "next"]);
  assert.equal(boardColumns([task]).find(column => column.status === "blocked").tasks.length, 0);
  assert.deepEqual(flow({ ...task, status: "blocked" }, [current]), ["blocked", "next"]);
  const merging = { ...task, status: "review", meta: { delivery, integration: { state: "blocked" } } };
  assert.equal(taskReviewPhase(merging), "Merge blocked");
  assert.deepEqual(flow(merging, [{ ...current, status: "blocked" }]), ["assigned", "next"]);
  assert.deepEqual(flow(task, [old, other, { ...current, status: "done" }]), ["awaiting handoff", "next"]);
  assert.deepEqual(flow(task, [old, other]), ["assigned", "next"]);
  assert.deepEqual(flow({ ...task, meta: { delivery: { ...delivery, state: "queued", reason: "Agent is working" } } }, [old, current]), ["queued", "next"]);
  assert.deepEqual(flow({ ...task, meta: { delivery: { ...delivery, state: "failed", reason: "Agent exited" } } }, [old, current]), ["failed", "next"]);
  assert.deepEqual(taskDeliveryNotice({ ...task, meta: { delivery: { ...delivery, state: "queued", reason: "Agent is working" } } }), {
    state: "queued", label: "Queued", reason: "Agent is working", retryable: false,
  });
  assert.deepEqual(taskDeliveryNotice({ ...task, meta: { delivery: { ...delivery, state: "failed", reason: "Agent exited" } } }), {
    state: "failed", label: "Failed", reason: "Agent exited", retryable: true,
  });
  assert.deepEqual(taskDeliveryNotice({ ...task, meta: { delivery: { ...delivery, state: "uncertain", reason: "Legacy uncertain" } } }), {
    state: "failed", label: "Failed", reason: "Legacy uncertain", retryable: true,
  });
  assert.equal(task.status, "doing");
});

test("resident lead terminal matches multiple concurrent review tasks without a single delivery label", () => {
  const leadTerminal = {
    address: "t-lead", status: "working", program: { agent: true },
    labels: { "team.role": "lead", "team.session": "resident", "team.runtime": "desktop", "herdr.space": "main" },
  };
  const roles = roleRows([{ name: "lead", kind: "claude" }], [leadTerminal]);
  const taskA = { id: "0057", role: "lead", status: "review", handoff: [], meta: { delivery: { id: "d1", role: "lead", state: "running", runtime: "desktop", space: "main", terminal: "t-lead" } } };
  const taskB = { id: "0058", role: "lead", status: "review", handoff: [], meta: { delivery: { id: "d2", role: "lead", state: "running", runtime: "desktop", space: "main", terminal: "t-lead" } } };
  assert.equal(flowNodes(taskA, roles)[0].status, "working");
  assert.equal(flowNodes(taskB, roles)[0].status, "working");
});

test("taskQuietHint reports read-only quiet duration only for long-working live terminals", () => {
  const now = Date.parse("2026-12-06T12:00:00Z");
  const makeTerminal = (status, statusMs) => ({
    address: "t-dev",
    status,
    status_ms: statusMs,
    program: { agent: true },
    labels: { "team.role": "dev", "team.session": "task", "team.task": "0042", "team.delivery": "d1", "team.runtime": "desktop", "herdr.space": "main" },
  });
  const baseTask = (sentAt, overrides = {}) => ({
    id: "0042",
    role: "dev",
    status: "doing",
    handoff: ["lead"],
    meta: { delivery: { id: "d1", role: "dev", state: "running", runtime: "desktop", space: "main", terminal: "t-dev", sent_at: sentAt } },
    ...overrides,
  });
  const rolesFor = (term) => roleRows([{ name: "dev", kind: "codex" }], [term]);

  // Below threshold (10m) -> null
  const recent = now - 10 * 60_000;
  assert.equal(taskQuietHint(baseTask(new Date(recent).toISOString()), rolesFor(makeTerminal("working", recent)), now), null);

  // At/above 15m -> Quiet 18m
  const quiet18 = now - 18 * 60_000;
  const hint18 = taskQuietHint(baseTask(new Date(quiet18 - 60_000).toISOString()), rolesFor(makeTerminal("working", quiet18)), now);
  assert.equal(hint18?.label, "Quiet 18m");
  assert.match(hint18?.detail ?? "", /18m/);

  // Uses Math.max(status_ms, sent_at) so a freshly sent delivery does not inherit an older status_ms
  assert.equal(taskQuietHint(baseTask(new Date(now - 5 * 60_000).toISOString()), rolesFor(makeTerminal("working", now - 40 * 60_000)), now), null);

  // Hours and days formatting
  const quiet2h = now - 2 * 60 * 60_000;
  assert.equal(taskQuietHint(baseTask(new Date(quiet2h).toISOString()), rolesFor(makeTerminal("working", quiet2h)), now)?.label, "Quiet 2h");
  const quiet2d = now - 48 * 60 * 60_000;
  assert.equal(taskQuietHint(baseTask(new Date(quiet2d).toISOString()), rolesFor(makeTerminal("working", quiet2d)), now)?.label, "Quiet 2d");

  // Falls back to sent_at when status_ms is missing
  assert.equal(taskQuietHint(baseTask(new Date(quiet18).toISOString()), rolesFor(makeTerminal("working", undefined)), now)?.label, "Quiet 18m");

  // Suppressed for non-working, done, blocked, queued, failed, or integration-queued tasks
  assert.equal(taskQuietHint(baseTask(new Date(quiet18).toISOString()), rolesFor(makeTerminal("blocked", quiet18)), now), null);
  assert.equal(taskQuietHint(baseTask(new Date(quiet18).toISOString()), rolesFor(makeTerminal("done", quiet18)), now), null);
  assert.equal(taskQuietHint(baseTask(new Date(quiet18).toISOString(), { status: "blocked" }), rolesFor(makeTerminal("working", quiet18)), now), null);
  assert.equal(taskQuietHint(baseTask(new Date(quiet18).toISOString(), { status: "done" }), rolesFor(makeTerminal("working", quiet18)), now), null);
  assert.equal(taskQuietHint(baseTask(new Date(quiet18).toISOString(), {
    meta: { delivery: { id: "d1", role: "dev", state: "failed", reason: "boom", runtime: "desktop", space: "main", terminal: "t-dev", sent_at: new Date(quiet18).toISOString() } },
  }), rolesFor(makeTerminal("working", quiet18)), now), null);
  assert.equal(taskQuietHint(baseTask(new Date(quiet18).toISOString(), {
    meta: { delivery: { id: "d1", role: "dev", state: "running", runtime: "desktop", space: "main", terminal: "t-dev", sent_at: new Date(quiet18).toISOString() }, integration: { state: "queued" } },
  }), rolesFor(makeTerminal("working", quiet18)), now), null);
  assert.equal(QUIET_THRESHOLD_MS, 15 * 60 * 1000);
});

test("list sections and dependencies follow task records", () => {
  const tasks = [
    { id: "3", status: "todo", role: "test", handoff: [], dependsOn: ["2", "9"] },
    { id: "2", status: "doing", role: "dev", handoff: ["test", "doc"] },
    { id: "1", status: "done", role: "doc", handoff: [] },
    { id: "4", status: "doing", role: "owner", handoff: [] },
  ];
  const groups = groupTasks(tasks);
  assert.deepEqual([groups.active, groups.todo, groups.done].map(list => list.map(task => task.id)), [["4", "2"], ["3"], ["1"]]);
  assert.deepEqual(waitingOn(tasks[0], tasks), ["2", "9"]);
});

test("board keeps fixed status columns including empty and completed columns", () => {
  assert.deepEqual(boardColumns([]).map(column => [column.status, column.tasks]), [
    ["todo", []], ["doing", []], ["review", []], ["blocked", []], ["done", []],
  ]);
});

test("board places each task once by recorded status, retaining owner and handoff", () => {
  const tasks = [
    { id: "2", status: "doing", role: "dev", handoff: ["test", "lead"] },
    { id: "10", status: "doing", role: "other", handoff: ["dev"] },
    ...["todo", "review", "blocked", "done", "future"].map((status, i) => ({ id: String(i + 11), status, role: "lead" })),
  ];
  const before = structuredClone(tasks);
  const columns = boardColumns(tasks);
  assert.deepEqual(columns.map(column => column.status), ["todo", "doing", "review", "blocked", "done", "future"]);
  assert.deepEqual(columns[1].tasks.map(task => [task.id, task.role]), [["10", "other"], ["2", "dev"]]);
  assert.equal(columns.flatMap(column => column.tasks).length, tasks.length);
  assert.equal(new Set(columns.flatMap(column => column.tasks.map(task => task.id))).size, tasks.length);
  for (const column of columns) assert.ok(column.tasks.every(task => task.status === column.status));
  assert.deepEqual(tasks, before);
});

test("sidebar prioritizes attention and hides finished tasks only in Open", () => {
  const tasks = [
    { id: "1", status: "blocked", role: "dev" },
    { id: "9", status: "blocked", role: "lead" },
    { id: "3", status: "review" },
    { id: "4", status: "doing" },
    { id: "10", status: "todo" },
    { id: "11", status: "done" },
    { id: "12", status: "cancelled" },
    { id: "13", status: "future" },
  ];
  const before = structuredClone(tasks);
  assert.deepEqual(listTasks(tasks).map(task => task.id), ["13", "11", "10", "9", "4", "3", "1"]);
  assert.deepEqual(listTasks(tasks, "open").map(task => task.id), ["9", "1", "3", "4", "10", "13"]);
  const filters = listFilters(tasks);
  assert.deepEqual(filters.map(filter => [filter.status, filter.count]), [
    ["all", 7], ["open", 6], ["blocked", 2], ["review", 1], ["doing", 1], ["todo", 1], ["future", 1], ["done", 1],
  ]);
  for (const filter of filters) assert.equal(listTasks(tasks, filter.status).length, filter.count);
  assert.deepEqual(listTasks(tasks, "done").map(task => task.id), ["11"]);
  assert.deepEqual(tasks, before);
});

test("Archive includes historical cancelled cards and Trash keeps deleted cards off the current board", () => {
  const tasks = [
    { id: "1", status: "cancelled" },
    { id: "2", status: "archived" },
    { id: "3", status: "deleted" },
    { id: "4", status: "done", meta: { disposition: "archived" } },
    { id: "5", status: "done", meta: { disposition: "deleted" } },
    { id: "6", status: "todo", dependsOn: ["1", "2", "3", "4", "5"] },
  ];
  assert.deepEqual(tasks.map(taskFolder), ["archive", "archive", "trash", "archive", "trash", "current"]);
  assert.deepEqual(boardColumns(tasks).flatMap(column => column.tasks.map(task => task.id)), ["6"]);
  assert.deepEqual(waitingOn(tasks[5], tasks), ["1", "2", "3"]);
});

test("empty sidebar filters stay available with zero counts", () => {
  assert.deepEqual(listFilters([]).map(filter => filter.status), ["all", "open", "blocked", "review", "doing", "todo", "done"]);
  assert.ok(listFilters([]).every(filter => filter.count === 0));
  assert.deepEqual(listTasks([], "review"), []);
});

test("Inbox filters use read receipts independently of provider and delivery state", () => {
  const rows = [
    { id: "current", state: "claimed", read: false },
    { id: "processed", read: true },
    { id: "new-email", source: "agentmail", state: "notified", read: false },
    { id: "read-email", source: "agentmail", state: "notified", read: true },
  ];
  assert.deepEqual(filterInbox(rows, "all"), rows);
  assert.deepEqual(filterInbox(rows, "unread").map(row => row.id), ["current", "new-email"]);
  assert.deepEqual(filterInbox(rows, "read").map(row => row.id), ["processed", "read-email"]);
});

test("completedIssueCards, completedTaskCards and archivedTaskCards align batch archive counts and recovery visibility", () => {
  const issues = [
    { id: "R0001", iteration: "v1.0", type: "requirement", status: "ready" },
    { id: "R0002", iteration: "v1.0", type: "defect", status: "accepted" },
    { id: "R0003", iteration: "v1.0", type: "requirement", status: "in-progress" },
    { id: "R0004", iteration: "v1.0", type: "requirement", status: "accepted", disposition: "archived" },
  ];
  const { groups } = groupIssues(issues, "v1.0", null);
  assert.deepEqual(completedIssueCards(groups).map(card => card.id), ["R0001", "R0002"]);

  const tasks = [
    { id: "0001", status: "done", iteration: "v1.0" },
    { id: "0002", status: "doing", iteration: "v1.0" },
    { id: "0003", status: "done", iteration: "v1.0", meta: { disposition: "archived" } },
    { id: "0004", status: "done", iteration: "v0.9", meta: { disposition: "archived" } },
    { id: "0005", status: "done", iteration: "v1.0", meta: { disposition: "deleted" } },
  ];
  assert.deepEqual(completedTaskCards(tasks).map(task => task.id), ["0001"]);
  assert.deepEqual(archivedTaskCards(tasks, null, new Set(["v0.9"])).map(task => task.id), ["0003"]);
  assert.deepEqual(archivedTaskCards(tasks, "v0.9", new Set(["v0.9"])).map(task => task.id), ["0004"]);
});
