import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emitYaml, parseYaml } from "../scripts/lib/shared/yaml.ts";
import { makeProject, taskMeta, twoRoles, writeTask } from "./helpers.ts";

test("requirements and defects share an optional iteration; old and independent tasks stay usable", () => {
  const fixture = makeProject();
  try {
    const { root } = fixture;
    twoRoles(root);
    writeTask(root, "0001-old", taskMeta({ title: "完成旧任务", status: "done" }));
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/cli.ts"), ...args, "--json"], {
      cwd: root, env: { ...process.env, HERDR_ENV: "0" },
    });
    const json = (...args: string[]) => {
      const result = run(...args);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return JSON.parse(result.stdout.toString());
    };
    expect(json("backlog", "list")).toEqual([]);
    expect(json("backlog", "add", "导出 CSV", "--acceptance", "CSV 内容与列表一致")).toMatchObject({ id: "R0001", type: "requirement" });
    expect(json("backlog", "add", "空结果时报错", "--type", "defect")).toMatchObject({ id: "R0002", type: "defect" });
    for (const invalid of ["backlog", "requirement", "defect"]) {
      expect(run("backlog", "add", "Invalid version", "--iteration", invalid).exitCode).toBe(2);
      expect(run("backlog", "edit", "R0001", "--iteration", invalid).exitCode).toBe(2);
    }
    expect(run("backlog", "edit", "R0001", "R9999", "--iteration", "v0.2").exitCode).toBe(2);
    expect(json("backlog", "list", "--iteration", "v0.2")).toEqual([]);
    json("backlog", "edit", "R0001", "R0002", "--iteration", "v0.2");
    expect(json("backlog", "list", "--iteration", "v0.2")).toHaveLength(2);
    expect(json("backlog", "list", "--type", "defect")).toMatchObject([{ id: "R0002", iteration: "v0.2" }]);
    json("backlog", "edit", "R0002", "--iteration", "");
    expect(json("backlog", "list", "--iteration", "")).toMatchObject([{ id: "R0002" }]);
    expect(json("backlog", "list")[0]).not.toHaveProperty("acceptance");

    const oldTask = json("tasks", "0001");
    const oldBody = readFileSync(join(root, ".herdr/tasks/0001-old/task.md"), "utf8");
    json("backlog", "link", "R0001", "0001");
    expect(json("tasks", "0001")).toEqual({ ...oldTask, iteration: "v0.2", meta: { ...oldTask.meta, requirement: "R0001" } });
    expect(readFileSync(join(root, ".herdr/tasks/0001-old/task.md"), "utf8")).toBe(oldBody);
    expect(json("backlog", "show", "R0001")).toMatchObject({
      status: "ready", progress: { done: 1, total: 1 }, acceptance: "CSV 内容与列表一致",
    });
    expect(run("backlog", "link", "R0002", "0001").exitCode).toBe(2);

    const standalone = json("add", "Independent task", "--role", "dev");
    expect(json("tasks", standalone.id).meta).not.toHaveProperty("requirement");
    expect(json("tasks", standalone.id)).toMatchObject({ status: "todo" });
    const linked = json("add", "Implement CSV export", "--role", "dev", "--requirement", "R0001");
    expect(json("tasks", linked.id).meta).toMatchObject({ requirement: "R0001", status: "todo" });
    expect(json("tasks", linked.id).meta).not.toHaveProperty("iteration");
    expect(json("iteration", "list")).toEqual([{ version: "v0.2", state: "active" }]);
    expect(run("iteration", "archive", "v1.0").exitCode).toBe(2);
    expect(json("iteration", "archive", "v0.2")).toEqual({ version: "v0.2", state: "archived" });
    expect(json("iteration", "list")).toEqual([]);
    expect(json("backlog", "list")).toMatchObject([{ id: "R0002" }]);
    expect(json("issue", "list", "--all", "--iteration", "v0.2")).toMatchObject([{ id: "R0001" }]);
    expect(json("task", "list", "--all", "--iteration", "v0.2").map((task: { id: string }) => task.id)).toEqual(["0001", linked.id]);
    expect(json("tasks", "--all")).toMatchObject([{ id: standalone.id }]);
    expect(json("tasks", linked.id)).toMatchObject({ id: linked.id, status: "todo" });
    expect(json("iteration", "delete", "v0.2")).toEqual({ version: "v0.2", state: "deleted" });
    expect(json("iteration", "list", "--all")).toEqual([{ version: "v0.2", state: "deleted" }]);
    expect(json("tasks", "--all")).toMatchObject([{ id: standalone.id }]);
    expect(json("issue", "list", "--all", "--iteration", "v0.2")).toEqual([]);
    expect(json("task", "list", "--all", "--iteration", "v0.2")).toEqual([]);
    expect(json("backlog", "show", "R0001")).toMatchObject({ iteration: "v0.2", progress: { done: 1, total: 2 } });
    expect(json("iteration", "restore", "v0.2")).toEqual({ version: "v0.2", state: "active" });
    expect(json("backlog", "list", "--iteration", "v0.2")).toMatchObject([{ id: "R0001", iteration: "v0.2" }]);
    expect(json("tasks", "--all")).toHaveLength(3);
    expect(run("backlog", "accept", "R0001").exitCode).toBe(2);
    json("backlog", "unlink", "R0001", linked.id);
    json("backlog", "accept", "R0001");
    expect(json("backlog", "show", "R0001")).toMatchObject({ status: "accepted", progress: { done: 1, total: 1 } });
    expect(run("add", "Cannot link new work after acceptance", "--role", "dev", "--requirement", "R0001").exitCode).toBe(2);
    expect(json("tasks", "--all")).toHaveLength(3);
    expect(run("dispatch", "--all").exitCode).toBe(2);

    const path = join(root, ".herdr/issues/R0002/.issue.yaml");
    const card = parseYaml(readFileSync(path, "utf8"))!;
    writeFileSync(path, emitYaml({ ...card, iteration: "Requirement" }));
    expect(json("iteration", "list")).toEqual([{ version: "v0.2", state: "active" }]);
    expect(json("backlog", "list", "--iteration", "")).toMatchObject([{ id: "R0002", status: "backlog", iteration: "" }]);
    json("backlog", "edit", "R0002", "--priority", "P1");
    expect(parseYaml(readFileSync(path, "utf8"))?.iteration).toBe("Requirement");
  } finally { fixture.cleanup(); }
});

test("issues can be restored from Archive and deleted permanently while linked tasks are kept", () => {
  const fixture = makeProject();
  try {
    const { root } = fixture;
    twoRoles(root);
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/cli.ts"), ...args, "--json"], {
      cwd: root, env: { ...process.env, HERDR_ENV: "0" },
    });
    const json = (...args: string[]) => {
      const result = run(...args);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return JSON.parse(result.stdout.toString());
    };
    const { id } = json("issue", "create", "Fix CSV", "--type", "defect", "--iteration", "v1.2", "--body", "## Reproduction");
    const task = json("task", "create", "Fix export", "--role", "dev", "--requirement", id);
    const original = json("issue", "show", id);
    const linked = json("task", "show", task.id);
    expect(run("issue", "accept", id).exitCode).toBe(2);

    expect(json("issue", "archive", id)).toMatchObject({ id, disposition: "archived", acceptedAt: null });
    expect(json("issue", "archive", id)).toMatchObject({ id, disposition: "archived" });
    expect(json("issue", "list")).toEqual([]);
    expect(json("issue", "list", "--status", "archived", "--type", "defect", "--iteration", "v1.2")).toMatchObject([{ id }]);
    expect(json("issue", "list", "--status", original.status, "--disposition", "archived")).toMatchObject([{ id, status: original.status }]);
    expect(json("issue", "list", "--all")).toMatchObject([{ id, disposition: "archived" }]);
    expect(json("issue", "show", id)).toEqual({ ...original, disposition: "archived" });
    expect(json("task", "show", task.id)).toEqual(linked);

    json("issue", "restore", id);
    expect(json("issue", "show", id)).toEqual(original);
    json("issue", "delete", id);
    expect(json("issue", "list", "--all")).toEqual([]);
    expect(run("issue", "show", id).exitCode).toBe(2);
    expect(run("issue", "restore", id).exitCode).toBe(2);
    expect(existsSync(join(root, ".herdr", "issues", id, "issue.md"))).toBe(false);
    expect(json("task", "show", task.id)).toEqual(linked);
    expect(json("issue", "create", "Another issue").id).not.toBe(id);
  } finally { fixture.cleanup(); }
});

test("legacy issues migrate once, keep their IDs and exact prose, and list independently of Markdown", () => {
  const { root, cleanup } = makeProject();
  try {
    twoRoles(root);
    const dir = join(root, ".herdr");
    const legacy = join(dir, "requirements.json");
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/cli.ts"), ...args, "--json"], {
      cwd: root, env: { ...process.env, HERDR_ENV: "0", HERDR_TEAM_HOME: join(root, "test-service"), HERDR_PLUGIN_STATE_DIR: join(root, "test-state") },
    });
    const json = (...args: string[]) => {
      const result = run(...args);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return JSON.parse(result.stdout.toString());
    };
    const accepted = { id: "R0004", title: "原来的需求", type: "requirement", priority: "P2", iteration: "v1.1",
      body: "\n## Acceptance\r\n保留原始换行\n\n", acceptance: "  CSV 核对\n", acceptedAt: "2025-01-02T00:00:00.000Z" };
    const open = { ...accepted, id: "R0010", title: "待处理缺陷", type: "defect", acceptedAt: null };
    const snapshot = JSON.stringify([accepted, open], null, 2);
    writeFileSync(legacy, "[invalid legacy data");
    expect(run("issue", "migrate").exitCode).toBe(2);
    expect(existsSync(join(dir, "issues"))).toBe(false);
    expect(readFileSync(legacy, "utf8")).toBe("[invalid legacy data");
    writeFileSync(legacy, snapshot);
    writeTask(root, "0001-linked", taskMeta({ status: "done", requirement: accepted.id }));
    expect(json("issue", "list")).toHaveLength(2);
    expect(existsSync(join(dir, "issues"))).toBe(false);
    expect(json("issue", "migrate")).toEqual({ migrated: 2 });
    // Simulate interruption after publishing the directory, before removing the source.
    writeFileSync(legacy, snapshot);
    expect(json("issue", "list")).toHaveLength(2);
    expect(json("issue", "migrate")).toEqual({ migrated: 0 });
    expect(existsSync(legacy)).toBe(false);
    expect(readFileSync(join(dir, "issues", ".legacy-requirements.json"), "utf8")).toBe(snapshot);
    expect(parseYaml(readFileSync(join(dir, "issues", accepted.id, ".issue.yaml"), "utf8"))).not.toHaveProperty("id");
    expect(json("issue", "show", accepted.id)).toMatchObject({ ...accepted, status: "accepted", progress: { total: 1, done: 1 } });
    expect(run("issue", "update", accepted.id, "--body", "edit accepted issue").exitCode).toBe(2);
    expect(json("issue", "create", "A new issue").id).toBe("R0011");
    const unrelated = join(dir, "issues", open.id, "issue.md");
    renameSync(unrelated, unrelated + ".saved");
    mkdirSync(unrelated);
    expect(json("issue", "list")).toHaveLength(3);
    expect(json("issue", "show", accepted.id)).toMatchObject({ body: accepted.body, acceptance: accepted.acceptance });
    expect(json("issue", "update", "R0011", "--title", "Updated title")[0].title).toBe("Updated title");
    expect(json("task", "list", "--all")).toMatchObject([{ id: "0001", iteration: "v1.1" }]);
    writeFileSync(legacy, "[]");
    const conflict = run("issue", "migrate");
    expect(conflict.exitCode).toBe(2);
    expect(conflict.stderr.toString()).toContain("Conflicting issue records");
    expect(readFileSync(legacy, "utf8")).toBe("[]");
  } finally { cleanup(); }
});

test("task iterations can override an issue and be archived independently", () => {
  const fixture = makeProject();
  try {
    twoRoles(fixture.root);
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/cli.ts"), ...args, "--json"], {
      cwd: fixture.root, env: { ...process.env, HERDR_ENV: "0" },
    });
    const json = (...args: string[]) => {
      const result = run(...args);
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return JSON.parse(result.stdout.toString());
    };
    const issue = json("backlog", "add", "Issue", "--iteration", "v1.2");
    const inherited = json("add", "Inherit iteration", "--role", "dev", "--requirement", issue.id);
    const override = json("add", "Earlier preparation", "--role", "dev", "--requirement", issue.id, "--iteration", "v1.1");
    const independent = json("add", "Independent task", "--role", "dev", "--iteration", "v1.3");
    expect(run("add", "Invalid version", "--role", "dev", "--iteration", "Backlog").exitCode).toBe(2);
    expect(json("tasks", "--iteration", "v1.1")).toMatchObject([{ id: override.id, iteration: "v1.1" }]);
    expect(json("tasks", "--iteration", "v1.2")).toMatchObject([{ id: inherited.id, iteration: "v1.2" }]);
    expect(json("iteration", "list").map((row: { version: string }) => row.version)).toEqual(["v1.1", "v1.2", "v1.3"]);

    json("iteration", "archive", "v1.2");
    expect(json("tasks", "--all")).toMatchObject([{ id: override.id }, { id: independent.id }]);
    expect(json("backlog", "list")).toEqual([]);
    json("iteration", "delete", "v1.3");
    expect(json("tasks", "--all")).toMatchObject([{ id: override.id }]);
    json("iteration", "restore", "v1.2");
    json("backlog", "edit", issue.id, "--iteration", "v1.4");
    expect(json("tasks", inherited.id).iteration).toBe("v1.4");
    expect(json("tasks", override.id).iteration).toBe("v1.1");
    json("edit", override.id, "--iteration", "");
    expect(json("tasks", override.id)).toMatchObject({ iteration: "v1.4", status: "todo" });
    expect(json("tasks", override.id).meta).not.toHaveProperty("iteration");
    json("task", "archive", independent.id);
    const terminal = json("tasks", independent.id);
    json("edit", independent.id, "--iteration", "");
    const rescheduled = json("tasks", independent.id);
    const { iteration: _previous, meta, ...record } = terminal;
    const { iteration: _override, ...unchanged } = meta;
    expect(rescheduled).toEqual({ ...record, meta: unchanged });
    expect(json("tasks", "--iteration", "", "--all")).toMatchObject([{ id: independent.id }]);
  } finally { fixture.cleanup(); }
});

test("issue archive supports batch --completed (ready and accepted), filters, multi-ID, and restore", () => {
  const fixture = makeProject();
  try {
    twoRoles(fixture.root);
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/cli.ts"), ...args], {
      cwd: fixture.root, env: { ...process.env, HERDR_ENV: "0" },
    });
    const json = (...args: string[]) => {
      const result = run(...args, "--json");
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return JSON.parse(result.stdout.toString());
    };

    const rReady = json("issue", "create", "Ready requirement", "--iteration", "v1.0");
    const rAccepted = json("issue", "create", "Accepted defect", "--type", "defect", "--iteration", "v1.0");
    const rProgress = json("issue", "create", "In-progress requirement", "--iteration", "v1.0");
    const rPlanned = json("issue", "create", "Planned requirement", "--iteration", "v1.0");
    const rOtherIter = json("issue", "create", "Other iteration ready", "--iteration", "v2.0");
    const rArchivedIter = json("issue", "create", "Hidden iteration accepted", "--iteration", "v0.9");

    writeTask(fixture.root, "0001-ready", taskMeta({ title: "Done for R1", status: "done", requirement: rReady.id }));
    writeTask(fixture.root, "0002-acc", taskMeta({ title: "Done for R2", status: "done", requirement: rAccepted.id }));
    writeTask(fixture.root, "0003-wip", taskMeta({ title: "Doing for R3", status: "doing", requirement: rProgress.id }));
    writeTask(fixture.root, "0004-v2", taskMeta({ title: "Done for R5", status: "done", requirement: rOtherIter.id }));
    writeTask(fixture.root, "0005-old", taskMeta({ title: "Done for R6", status: "done", requirement: rArchivedIter.id }));

    json("issue", "accept", rAccepted.id);
    json("issue", "accept", rArchivedIter.id);
    json("iteration", "archive", "v0.9");

    // Reject invalid flag combinations.
    expect(run("issue", "archive", "--completed", rReady.id).exitCode).toBe(2);
    expect(run("issue", "archive", rReady.id, "--iteration", "v1.0").exitCode).toBe(2);
    expect(run("issue", "archive", rReady.id, "R9999").exitCode).toBe(2);
    // Failed multi-ID leaves first card untouched.
    expect(json("issue", "show", rReady.id).disposition).toBeUndefined();

    // Filter by type + iteration only archives the matching completed issue.
    const defectsOnly = json("issue", "archive", "--completed", "--iteration", "v1.0", "--type", "defect");
    expect(defectsOnly.count).toBe(1);
    expect(defectsOnly.archived.map((c: { id: string }) => c.id)).toEqual([rAccepted.id]);

    // Default --completed archives remaining ready/accepted issues in active iterations (skips v0.9 archived iteration and unfinished issues).
    const remaining = json("issue", "archive", "--completed");
    expect(remaining.count).toBe(2);
    expect(remaining.archived.map((c: { id: string }) => c.id)).toEqual([rReady.id, rOtherIter.id]);

    // Re-running --completed is a clean no-op.
    const emptyText = run("issue", "archive", "--completed");
    expect(emptyText.exitCode).toBe(0);
    expect(emptyText.stdout.toString().trim()).toBe("No completed issues to archive.");
    expect(json("issue", "archive", "--completed")).toEqual({ archived: [], count: 0 });

    // Unfinished issues remain active; archived-iteration issue stayed unarchived.
    expect(json("issue", "list").map((c: { id: string }) => c.id).sort()).toEqual([rProgress.id, rPlanned.id].sort());
    expect(json("issue", "show", rArchivedIter.id).disposition).toBeUndefined();

    // Multi-ID archive archives explicit issues and can be restored.
    const multi = json("issue", "archive", rProgress.id, rPlanned.id);
    expect(multi.count).toBe(2);
    expect(json("issue", "list")).toEqual([]);
    expect(json("issue", "restore", rReady.id)).toMatchObject({ id: rReady.id });
    expect(json("issue", "list").map((c: { id: string }) => c.id)).toEqual([rReady.id]);
  } finally { fixture.cleanup(); }
});

test("task archive supports batch --completed, iteration/role filters, multi-ID, and restore", () => {
  const fixture = makeProject();
  try {
    twoRoles(fixture.root);
    const run = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, "../scripts/cli.ts"), ...args], {
      cwd: fixture.root, env: { ...process.env, HERDR_ENV: "0" },
    });
    const json = (...args: string[]) => {
      const result = run(...args, "--json");
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return JSON.parse(result.stdout.toString());
    };

    const issueV1 = json("issue", "create", "Feature v1", "--iteration", "v1.0");
    writeTask(fixture.root, "0001-done-inherited", taskMeta({ title: "Done via issue", status: "done", role: "dev", requirement: issueV1.id }));
    writeTask(fixture.root, "0002-done-qa", taskMeta({ title: "Done QA", status: "done", role: "qa", iteration: "v1.0" }));
    writeTask(fixture.root, "0003-done-v2", taskMeta({ title: "Done v2", status: "done", role: "dev", iteration: "v2.0" }));
    writeTask(fixture.root, "0004-doing", taskMeta({ title: "Still doing", status: "doing", role: "dev", iteration: "v1.0" }));
    writeTask(fixture.root, "0005-todo-a", taskMeta({ title: "Todo A", status: "todo", role: "dev" }));
    writeTask(fixture.root, "0006-todo-b", taskMeta({ title: "Todo B", status: "todo", role: "dev", depends_on: ["0005"] }));

    // Reject invalid flag combinations.
    expect(run("task", "archive", "--completed", "0001").exitCode).toBe(2);
    expect(run("task", "archive", "--completed", "--force").exitCode).toBe(2);
    expect(run("task", "archive", "0001", "--iteration", "v1.0").exitCode).toBe(2);

    // Filter by iteration + role (tests inherited iteration from issue too).
    const devV1 = json("task", "archive", "--completed", "--iteration", "v1.0", "--role", "dev");
    expect(devV1.count).toBe(1);
    expect(devV1.archived.map((t: { id: string }) => t.id)).toEqual(["0001"]);

    // Archive remaining done tasks across active iterations.
    const restDone = json("task", "archive", "--completed");
    expect(restDone.count).toBe(2);
    expect(restDone.archived.map((t: { id: string }) => t.id)).toEqual(["0002", "0003"]);

    // Re-running --completed is a clean no-op.
    const emptyText = run("task", "archive", "--completed");
    expect(emptyText.exitCode).toBe(0);
    expect(emptyText.stdout.toString().trim()).toBe("No completed tasks to archive.");

    // Multi-ID archive with a dependency pair succeeds together when both are included; fails atomically if one is invalid.
    expect(run("task", "archive", "0005", "9999").exitCode).toBe(2);
    expect(json("task", "show", "0005").meta.disposition).toBeUndefined();
    const chain = json("task", "archive", "0005", "0006");
    expect(chain.count).toBe(2);
    expect(json("task", "list", "--disposition", "archived").map((t: { id: string }) => t.id).sort()).toEqual(["0001", "0002", "0003", "0005", "0006"]);

    // Restore brings an archived task back.
    expect(json("task", "restore", "0001")).toMatchObject({ id: "0001", status: "done" });
    expect(json("task", "show", "0001").meta.disposition).toBeUndefined();
  } finally { fixture.cleanup(); }
});
