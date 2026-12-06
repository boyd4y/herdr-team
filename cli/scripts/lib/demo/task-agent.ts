import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { completedDeliveries, deliveryFor } from "../dispatch/delivery.ts";
import { isMockHarness, mockConsole, report } from "../mock-console.ts";
import type { TaskCard } from "../shared/types.ts";
import { runMockSession } from "../ui/mock-session.ts";
import { demoDelay } from "./config.ts";
import { smokeChecks, smokeFixtures, smokeSource } from "./scenario.ts";
import { checkArtifact, command, handoffGate, team, type MockRun } from "./shared.ts";

const harness = process.env.HERDR_SMOKE_HARNESS;

export function nextDemoDelivery(card: TaskCard, step: string, lastDelivery: string): string | undefined {
  const next = deliveryFor(card);
  if (card.role !== step || !next || next.role !== step ||
      (next.state !== "queued" && next.state !== "running") ||
      next.id === lastDelivery || completedDeliveries(card).includes(next.id)) {
    return undefined;
  }
  return next.id;
}

type TeamRunner = <T = unknown>(root: string, ...args: string[]) => T;

export function createDemoFollowUp(
  run: MockRun,
  task: MockRun["tasks"][number],
  step: "dev" | "test" | "review",
  harness: Parameters<typeof report>[1],
  cwd: string,
  manifest: string,
  execTeam: TeamRunner = team,
) {
  let lastDelivery = "";
  const gateFor = (delivery: string) => run.scenario?.hold && step === "review" ? {
    state: run.scenario.hold, path: handoffGate(dirname(manifest), delivery),
  } : undefined;
  const runTurn = async (
    view: Pick<ReturnType<typeof mockConsole>, "step" | "completed">,
    delivery: string,
    signal?: AbortSignal,
  ) => {
    lastDelivery = delivery;
    await doAssignment(view, harness, step, task, run, cwd, delivery, gateFor(delivery), signal, execTeam);
  };
  const runFollowUp = async (
    view: Pick<ReturnType<typeof mockConsole>, "step" | "completed">,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const current = execTeam<TaskCard>(run.root, "task", "show", task.id);
    const nextId = nextDemoDelivery(current, step, lastDelivery);
    if (!nextId) return false;
    await runTurn(view, nextId, signal);
    return true;
  };
  return { runTurn, runFollowUp };
}

async function main(): Promise<void> {
  const manifest = process.env.HERDR_SMOKE_MANIFEST;
  const taskId = process.env.HERDR_TEAM_TASK_ID;
  const step = process.env.HERDR_SMOKE_STEP;
  const prompt = process.argv.at(-1) ?? "";
  if (!manifest || !taskId || !isMockHarness(harness) ||
      (step !== "dev" && step !== "test" && step !== "review")) {
    throw new Error("A configured Herdr Team demo assignment is required");
  }
  const run = JSON.parse(readFileSync(manifest, "utf8")) as MockRun;
  const task = run.tasks.find(item => item.id === taskId);
  if (!task || !prompt.includes(`Team root: ${run.root}\n`)) throw new Error("The assignment is outside this demo");
  const cwd = realpathSync(process.cwd());
  if (cwd === realpathSync(run.root) || !/^demo\/[a-z0-9-]+\.ts$/.test(task.artifact)) {
    throw new Error("Expected the dedicated task worktree and a demo artifact");
  }
  const initialCard = team<TaskCard>(run.root, "task", "show", taskId);
  const initialDelivery = deliveryFor(initialCard)?.id;
  if (!initialDelivery) throw new Error("Expected an active demo delivery");

  const { runTurn, runFollowUp } = createDemoFollowUp(run, task, step, harness, cwd, manifest);
  const session = `${step === "dev" ? "Development" : step === "test" ? "Verification" : "Review"}  ·  #${taskId}`;
  if (process.stdin.isTTY && process.stdout.isTTY) {
    return runMockSession(
      harness,
      session,
      (view, signal) => runTurn(view, initialDelivery, signal),
      run.fast,
      (view, signal) => runFollowUp(view, signal),
    );
  }
  const view = mockConsole(harness, run.fast);
  view.heading(session);
  await runTurn(view, initialDelivery);
  for await (const _chunk of Bun.stdin.stream()) {
    await runFollowUp(view);
  }
}

async function doAssignment(
  display: Pick<ReturnType<typeof mockConsole>, "step" | "completed">, harness: Parameters<typeof report>[1],
  step: "dev" | "test" | "review", task: MockRun["tasks"][number], run: MockRun, cwd: string, delivery: string,
  gate?: { state: "done" | "blocked"; path: string },
  signal?: AbortSignal,
  execTeam: TeamRunner = team,
) {
  const taskId = task.id;
  const options = ["--delivery", delivery];
  const scenario = task.scenario ?? run.scenario;
  const fixture = scenario ? smokeFixtures[scenario.fixture] : undefined;
  const view: typeof display = { ...display, async step(index, detail, notes, delay) {
    await display.step(index, detail, notes, run.fast ? delay : 30, signal);
    await demoDelay(run.root, (delay ?? 500) * 12, run.fast, signal);
  } };
  signal?.throwIfAborted();
  report("working", harness);
  const card = execTeam<TaskCard>(run.root, "task", "show", taskId);
  const branch = command(["git", "branch", "--show-current"], cwd).stdout;
  const base = command(["git", "rev-parse", "--short", "HEAD"], cwd).stdout;
  await view.step(0, card.title, [`Checkout ${basename(cwd)}`, `Branch ${branch} @ ${base}`], 540);

  let handoff: string[];
  if (step === "dev") {
    const accepted = !task.rejectOnce || completedDeliveries(card).length > 0;
    await view.step(1, "Prepare the implementation", [
      `Open ${task.artifact}`,
      task.scope ?? "Write the fixture contract and keep the change isolated.",
      "Stage the single generated file for review.",
    ], 590);
    const artifactPath = join(cwd, task.artifact);
    mkdirSync(dirname(artifactPath), { recursive: true });
    const source = scenario
      ? smokeSource(scenario, accepted)
      : `// ${task.artifact}\nexport const result = { lane: ${task.ordinal}, accepted: ${accepted} } as const;\n`;
    writeFileSync(artifactPath, source);
    command(["git", "add", "--", task.artifact], cwd);
    command(["git", "diff", "--cached", "--check"], cwd);
    await view.step(2, "Validate the staged patch", [
      command(["git", "diff", "--cached", "--stat"], cwd).stdout.replace(/\s*\n\s*/g, " · "),
      "git diff --cached --check passed.",
    ], 640);
    command(["git", "commit", "-qm", `Complete demo lane ${task.ordinal}`], cwd);
    const sha = command(["git", "rev-parse", "HEAD"], cwd).stdout;
    handoff = ["--commit", sha, "--summary", `Implemented ${card.title}. ${fixture?.expectation ?? "Submitted the fixture."}`];
  } else {
    const review = card.meta.review as { commit?: string } | undefined;
    const sha = review?.commit;
    if (!sha || command(["git", "rev-parse", "HEAD"], cwd).stdout !== sha) throw new Error("The assigned commit changed");
    const changed = command(["git", "show", "--format=", "--name-only", sha], cwd).stdout;
    const example = scenario ? smokeChecks(scenario)[0] : undefined;
    await view.step(1, step === "test" ? "Run the fixture checks" : "Inspect the pinned change", [
      `Confirm ${sha.slice(0, 7)} matches the assigned commit.`,
      `Read ${changed}`,
      fixture?.expectation ?? "Compare the fixture with the expected contract.",
      ...(example ? [`Example: ${JSON.stringify(example.args)} → ${JSON.stringify(example.expected)}`] : []),
    ], 550);
    const passed = checkArtifact(run, task, cwd);
    if (!passed && step === "test") {
      if (!fixture) report("blocked", harness);
      const failure = fixture?.failure ?? "Expected accepted = true";
      await view.step(2, "The fixture failed its contract", [failure, "Return the finding to development."], 610);
      if (!fixture) report("working", harness);
      const summary = fixture ? `${failure} Correct the contract and resubmit.`
        : "The fixture returned the wrong contract result. Correct it and resubmit.";
      handoff = ["--reject", "--summary", summary];
    } else {
      if (!passed) throw new Error("The demo artifact failed validation");
      command(["git", "show", "--check", sha], cwd);
      await view.step(2, step === "test" ? "Checks passed" : "Review complete", [
        fixture?.expectation ?? "The fixture matches its contract.", "No whitespace errors in the pinned patch.",
      ], 620);
      const evidence = fixture ? `Validated the pinned commit. ${fixture.expectation}` : "Validated the pinned commit and its contract.";
      handoff = ["--accept", sha, "--summary", evidence];
    }
  }

  if (gate) {
    report(gate.state, harness);
    const until = Date.now() + 20_000;
    while (!existsSync(gate.path)) {
      if (Date.now() >= until) throw new Error("The smoke runner did not acknowledge the pending handoff");
      await pause(50, undefined, { signal });
    }
    report("working", harness);
  }
  signal?.throwIfAborted();
  execTeam(run.root, "task", "handoff", taskId, ...options, ...handoff);
  view.completed("Saved the result for the next step.");
  report("done", harness);
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    if (isMockHarness(harness)) report("error", harness);
    console.error(String(error));
    process.exitCode = 1;
  }
}
