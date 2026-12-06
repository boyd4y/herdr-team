import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoDelay, demoSettings } from "../scripts/lib/demo/config.ts";
import { demoContent } from "../scripts/lib/demo/content.ts";
import { showcaseLanes } from "../scripts/lib/demo/release.ts";
import { smokeSource } from "../scripts/lib/demo/scenario.ts";
import { checkArtifact } from "../scripts/lib/demo/shared.ts";
import { createDemoFollowUp, nextDemoDelivery } from "../scripts/lib/demo/task-agent.ts";
import { windowsMockArgv, windowsMockProgram } from "../scripts/lib/demo/windows-launcher.ts";
import { loadProject } from "../scripts/lib/team/project.ts";
import { findTask, writeTaskMeta } from "../scripts/lib/tasks/cards.ts";
import { handoff } from "../scripts/lib/tasks/handoff.ts";
import { fakeHerdr } from "./helpers.ts";
import type { TaskCard } from "../scripts/lib/shared/types.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "herdr-demo-test-"));
  mkdirSync(join(root, ".herdr"));
  const save = (record: unknown) => writeFileSync(join(root, ".herdr/demo.json"), JSON.stringify(record));
  return { root, save, clean: () => rmSync(root, { recursive: true, force: true }) };
}

test("the Windows mock launcher only identifies its own bundled script and harness", () => {
  const argv = windowsMockArgv("grok");
  expect(argv[0]).toBe(process.execPath);
  expect(windowsMockProgram([...argv, "line one\nline two"])).toBe("grok");
  expect(windowsMockProgram([argv[0]!, "elsewhere.ts", "grok"])).toBeUndefined();
  expect(windowsMockProgram([argv[0]!, argv[1]!, "unknown"])).toBeUndefined();
  expect(() => windowsMockArgv("unknown")).toThrow("Unknown demo harness");
});

test("local demo controls are opt-in, validated and overridden by environment", () => {
  const f = fixture();
  try {
    expect(demoSettings(f.root, {})).toEqual({ enabled: false, speed: 1, concurrency: 3, paused: false });
    f.save({ kind: "herdr-team-demo" });
    expect(demoSettings(f.root, {}).enabled).toBe(true);
    f.save({ kind: "herdr-team-demo", enabled: false });
    expect(demoSettings(f.root, {}).enabled).toBe(false);
    f.save({ enabled: true, speed: 0.5, concurrency: 2, paused: true });
    expect(demoSettings(f.root, { HERDR_TEAM_DEMO: "0", HERDR_TEAM_DEMO_SPEED: "4" })).toEqual({ enabled: false, speed: 4, concurrency: 2, paused: true });
    for (const value of [{ speed: 0 }, { speed: "" }, { concurrency: 1.5 }, { paused: "maybe" }, null]) {
      f.save(value);
      expect(() => demoSettings(f.root, {})).toThrow();
    }
  } finally { f.clean(); }
});

test("a waiting demo responds to pause and live speed changes", async () => {
  const f = fixture();
  try {
    f.save({ paused: true });
    let finished = false;
    const wait = demoDelay(f.root, 1000).then(() => { finished = true; });
    await Bun.sleep(300);
    expect(finished).toBe(false);
    f.save({ paused: false, speed: 100 });
    await wait;
    expect(finished).toBe(true);
  } finally { f.clean(); }
});

test("all showcase cards have context and executable acceptance that catches rework", () => {
  const f = fixture();
  mkdirSync(join(f.root, "demo"));
  try {
    for (const [index, lane] of showcaseLanes.entries()) {
      const content = demoContent(lane, "v1.2.0");
      expect(content.body).toContain("## Acceptance criteria");
      expect(content.body).toContain("Demo fixture:");
      expect(content.acceptance).toContain("Examples:");
      const task = { id: String(index), ordinal: index, artifact: `demo/${lane.slug}.ts`, scenario: content.scenario };
      const run = { root: f.root, fast: true, tasks: [task] };
      writeFileSync(join(f.root, task.artifact), smokeSource(content.scenario, false));
      expect(checkArtifact(run, task, f.root)).toBe(false);
      writeFileSync(join(f.root, task.artifact), smokeSource(content.scenario, true));
      expect(checkArtifact(run, task, f.root)).toBe(true);
    }
  } finally { f.clean(); }
});

test.each(["env", "file"])("ordinary init accepts hidden %s configuration without changing presentation help", mode => {
  const f = fixture();
  try {
    const env = { ...process.env, HERDR_TEAM_DEMO: mode === "env" ? "1" : "0", HERDR_TEAM_HOME: join(f.root, "service"), HERDR_PLUGIN_STATE_DIR: join(f.root, "plugin"), HERDR_ENV: "0" };
    delete (env as NodeJS.ProcessEnv).HC_TERMINAL_ID;
    if (mode === "env") rmSync(join(f.root, ".herdr"), { recursive: true });
    if (mode === "file") { delete (env as NodeJS.ProcessEnv).HERDR_TEAM_DEMO; f.save({ enabled: true, speed: 0.5 }); }
    const cli = join(import.meta.dir, "../scripts/cli.ts");
    const call = (...args: string[]) => Bun.spawnSync([process.execPath, cli, ...args], { cwd: f.root, env });
    const init = call("team", "init", "--json");
    expect(init.stderr.toString()).toBe("");
    expect(init.exitCode).toBe(0);
    const config = JSON.parse(readFileSync(join(f.root, ".herdr/demo.json"), "utf8"));
    expect(config.kind).toBe("herdr-team-demo");
    expect(config.speed).toBe(mode === "file" ? 0.5 : 1);
    expect(call("team", "up", "--help").stdout.toString()).not.toContain("--demo");
    const up = call("team", "up", "--fast", "--json");
    expect(up.exitCode).not.toBe(0);
    expect(up.stderr.toString()).toContain("Herdr terminal");

    if (mode === "file") {
      const roles = join(f.root, ".herdr", "roles");
      expect(readdirSync(roles).sort()).toEqual(["dev", "review", "test"]);
      writeFileSync(join(roles, "dev", "prompt.md"), "Custom instructions.\n");
      for (const role of ["dev", "review", "test"]) renameSync(join(roles, role), join(roles, `demo-${role}`));
      f.save({ kind: "herdr-team-demo", speed: 0.75 });
      expect(call("team", "up", "--fast", "--json").stderr.toString()).toContain("Herdr terminal");
      expect(call("team", "init", "--json").exitCode).toBe(0);
      expect(readdirSync(roles).sort()).toEqual(["dev", "review", "test"]);
      expect(readFileSync(join(roles, "dev", "prompt.md"), "utf8")).toBe("Custom instructions.\n");
      expect(JSON.parse(readFileSync(join(f.root, ".herdr/demo.json"), "utf8"))).toMatchObject({ enabled: true, speed: 0.75 });
    }
  } finally { f.clean(); }
});

test("nextDemoDelivery detects reworked follow-up deliveries in a reused demo session", () => {
  const baseCard = (overrides: Partial<TaskCard> & { meta?: Record<string, unknown> }): TaskCard => ({
    id: "0001",
    slug: "0001-rework",
    title: "Rework test",
    status: "doing",
    role: "dev",
    handoff: ["test", "review"],
    priority: "P1",
    dependsOn: [],
    dir: ".herdr/tasks/0001-rework",
    body: "",
    meta: {},
    ...overrides,
  });

  // Ignores already-handled delivery on the same turn
  expect(nextDemoDelivery(baseCard({
    meta: { delivery: { id: "d-1", state: "running", role: "dev", phase: "dispatch", queued_at: "2026-01-01T00:00:00Z" } },
  }), "dev", "d-1")).toBeUndefined();

  // Ignores when task currently belongs to another role (e.g. human chatting in dev's terminal while test owns it)
  expect(nextDemoDelivery(baseCard({
    role: "test",
    status: "review",
    meta: { delivery: { id: "d-2", state: "running", role: "test", phase: "handoff", queued_at: "2026-01-01T00:00:00Z" } },
  }), "dev", "d-1")).toBeUndefined();

  // Picks up new delivery when test rejects and hands back to the reused dev terminal (even if still queued before pumpQueue writes running)
  expect(nextDemoDelivery(baseCard({
    meta: {
      completed_deliveries: ["d-1", "d-2"],
      delivery: { id: "d-3", state: "queued", role: "dev", phase: "handoff", queued_at: "2026-01-01T00:00:00Z" },
    },
  }), "dev", "d-1")).toBe("d-3");

  // Picks up new running delivery on rework
  expect(nextDemoDelivery(baseCard({
    meta: {
      completed_deliveries: ["d-1", "d-2"],
      delivery: { id: "d-3", state: "running", role: "dev", phase: "handoff", queued_at: "2026-01-01T00:00:00Z" },
    },
  }), "dev", "d-1")).toBe("d-3");

  // Ignores failed deliveries
  expect(nextDemoDelivery(baseCard({
    meta: {
      completed_deliveries: ["d-1", "d-2"],
      delivery: { id: "d-3", state: "failed", role: "dev", phase: "handoff", queued_at: "2026-01-01T00:00:00Z", reason: "boom" },
    },
  }), "dev", "d-1")).toBeUndefined();
});

test("reused mock demo agent executes a second turn after rejectOnce handoff", async () => {
  const f = fixture();
  try {
    const root = realpathSync(f.root);
    const git = (...args: string[]) => {
      const res = Bun.spawnSync(["git", ...args], { cwd: root });
      if (res.exitCode !== 0) throw new Error(res.stderr.toString());
    };
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    writeFileSync(join(root, ".gitignore"), "/.herdr/\n");
    writeFileSync(join(root, "TEAM.md"), "# Demo\n");
    git("add", ".gitignore", "TEAM.md");
    git("commit", "-qm", "init");

    const env: NodeJS.ProcessEnv = { ...process.env, HERDR_TEAM_HOME: join(root, "service"), HERDR_PLUGIN_STATE_DIR: join(root, "plugin"), HERDR_ENV: "0" };
    delete env.HC_TERMINAL_ID;
    delete env.HC_TERMINAL_SOCKET;
    delete env.HC_SCOPE;
    const cli = join(import.meta.dir, "../scripts/cli.ts");
    const runCli = (...args: string[]) => {
      const res = Bun.spawnSync([process.execPath, cli, ...args], { cwd: root, env });
      if (res.exitCode !== 0) throw new Error(`cli ${args.join(" ")} failed: ${res.stderr.toString()}`);
      return JSON.parse(res.stdout.toString());
    };
    runCli("role", "add", "dev", "--kind", "codex", "--lifecycle", "temporary", "--body", "dev", "--json");
    runCli("role", "add", "test", "--kind", "claude", "--lifecycle", "temporary", "--body", "test", "--json");
    const task = runCli("task", "create", "Deduplicate retries", "--role", "dev", "--handoff", "test", "--body", "Fix retries", "--json");

    const worktree = join(root, ".herdr", "wt-0001");
    git("worktree", "add", "-q", "-b", "feat/0001-deduplicate-retries", worktree, "main");
    const setDelivery = (id: string, role: string, state: string) => {
      const project = loadProject(root);
      writeTaskMeta(project, findTask(project, task.id), {
        delivery: { id, state, role, phase: "dispatch", queued_at: new Date().toISOString() },
      });
    };
    const d1 = "11111111-1111-4111-8111-111111111111";
    setDelivery(d1, "dev", "running");

    const herdr = fakeHerdr();
    herdr.live("dev");
    herdr.live("test");
    const execTeam = <T = unknown>(_r: string, ...args: string[]): T => {
      if (args[0] === "task" && args[1] === "show") {
        return findTask(loadProject(root), args[2]!) as T;
      }
      if (args[0] === "task" && args[1] === "handoff") {
        const id = args[2]!;
        const flag = (name: string) => {
          const i = args.indexOf(name);
          return i >= 0 ? args[i + 1] : undefined;
        };
        return handoff(loadProject(root), herdr, id, new Date(), {
          delivery: flag("--delivery"),
          commit: flag("--commit"),
          accept: flag("--accept"),
          reject: args.includes("--reject"),
          summary: flag("--summary") ?? "",
        }) as T;
      }
      throw new Error(`Unexpected team call: ${args.join(" ")}`);
    };

    const demoTask = { id: task.id, artifact: "demo/0001-rework.ts", ordinal: 1, rejectOnce: true };
    const run = { root, fast: true, tasks: [demoTask] };
    const noopView = { async step() {}, completed() {} };
    const session = createDemoFollowUp(run, demoTask, "dev", "codex", worktree, join(root, ".herdr/demo/run.json"), execTeam);

    // Turn 1: dev writes accepted: false and hands off to test
    await session.runTurn(noopView, d1);
    const afterTurn1 = findTask(loadProject(root), task.id);
    expect(afterTurn1.role).toBe("test");
    expect(readFileSync(join(worktree, "demo/0001-rework.ts"), "utf8")).toContain("accepted: false");

    // Human/spurious input while test owns the task does NOT trigger a dev turn
    expect(await session.runFollowUp(noopView)).toBe(false);

    // Test receives delivery and rejects back to dev
    setDelivery((afterTurn1.meta.delivery as { id: string }).id, "test", "running");
    handoff(loadProject(root), herdr, task.id, new Date(), { reject: true, summary: "Expected accepted = true" });
    const afterReject = findTask(loadProject(root), task.id);
    expect(afterReject.role).toBe("dev");
    setDelivery((afterReject.meta.delivery as { id: string }).id, "dev", "running");

    // Turn 2: reused dev session receives follow-up delivery, writes accepted: true, and hands off again
    expect(await session.runFollowUp(noopView)).toBe(true);
    const afterTurn2 = findTask(loadProject(root), task.id);
    expect(afterTurn2.role).toBe("test");
    expect(readFileSync(join(worktree, "demo/0001-rework.ts"), "utf8")).toContain("accepted: true");
  } finally { f.clean(); }
});
