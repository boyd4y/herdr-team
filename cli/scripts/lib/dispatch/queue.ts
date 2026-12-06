import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadProject } from "../team/project.ts";
import { assignmentPrompt } from "./assignment.ts";
import { AGENT_AWAITING_INPUT, deliveryFor, deliveryReasonLabel, deliveryState, newDelivery, WorkspaceProvisionError, type Delivery } from "./delivery.ts";
import { HerdrError, type Herdr } from "../runtime/herdr.ts";
import { reviewFor, taskScoped } from "../tasks/verification.ts";
import { appendRecord, stamp, taskDescription, taskHandoffSummary } from "../tasks/records.ts";
import { withTeamLock } from "../runtime/state.ts";
import { DeliveryRejected, sameReceiver, taskRuntime, type DeliveryTarget, type TaskRuntime } from "./runtime.ts";
import { findTask, TaskError, writeTaskMeta } from "../tasks/cards.ts";
import { TASK_BODY, TASK_META, isTaskInactive, type Project, type TaskCard } from "../shared/types.ts";
import { formatProblems, validateProject } from "../team/validate.ts";
import { dispatchFeature, featureKey, scopeFor } from "../team/features.ts";

export interface QueueOutcome { id: string; state: string; reason?: string }

/** A cached preflight can skip an empty queue; every actual pass reloads under the lock. */
export function needsQueuePass(project: Project): boolean {
  return project.tasks.some(task => typeof task.meta.pending_history === "string" && task.meta.pending_history.length > 0 ||
    !isTaskInactive(task) && ["queued", "running", "invalid"].includes(deliveryState(task) ?? ""));
}

export function nextQueueDeadline(_project: Project): number | undefined {
  return undefined;
}

const INLINE_DESCRIPTION_LIMIT = 1800;

function deliveryBody(project: Project, task: TaskCard, delivery: Delivery): string | undefined {
  const file = join(project.herdrDir, task.dir, TASK_BODY);
  if (!existsSync(file)) return;
  const contents = readFileSync(file, "utf8");
  if (delivery.phase === "handoff") {
    if (delivery.summary_ref && delivery.summary_length) {
      const summary = taskHandoffSummary(contents, delivery.summary_ref, delivery.summary_length);
      if (summary) return `Handoff summary (${delivery.sender ?? "previous owner"}):\n${summary}`;
    }
    return;
  }
  const description = taskDescription(contents);
  if (!description) return;
  const chars = Array.from(description);
  const excerpt = chars.length > INLINE_DESCRIPTION_LIMIT ? `${chars.slice(0, INLINE_DESCRIPTION_LIMIT).join("").trimEnd()}…` : description;
  return `Task description:\n${excerpt}`;
}

/** The task metadata is the outbox. A pending history write can be replayed after a crash. */
export function flushTaskHistory(project: Project, task: TaskCard): void {
  const pending = task.meta["pending_history"];
  if (typeof pending !== "string" || !pending) return;
  const path = join(project.herdrDir, task.dir, TASK_BODY);
  const body = existsSync(path) ? readFileSync(path, "utf8") : "";
  const marker = /<!-- team-operation:[^>]+ -->/.exec(pending)?.[0];
  if (!marker || !body.includes(marker)) appendRecord(project, { ...task, body }, pending);
  writeTaskMeta(project, task, { pending_history: null });
}

export function commitTaskTransition(project: Project, task: TaskCard, patch: Record<string, unknown>, record: string): void {
  const file = join(project.herdrDir, task.dir, TASK_META);
  const previous = readFileSync(file);
  writeTaskMeta(project, task, { ...patch, pending_history: record });
  try { flushTaskHistory(project, findTask(loadProject(project.root), task.id)); }
  catch (error) { writeFileSync(file, previous); throw error; }
}

export function enqueueTask(project: Project, id: string, now = new Date(), scope: DeliveryTarget = {}): QueueOutcome {
  return withTeamLock(project, "queue", () => {
    const fresh = loadProject(project.root);
    const task = findTask(fresh, id);
    if (task.status !== "todo") throw new TaskError(`${id} is not todo; only todo tasks can be dispatched`);
    if (isTaskInactive(task)) throw new TaskError(`Restore task ${id} before dispatching it`);
    dispatchFeature(fresh, task, fresh.roles.find(role => role.name === task.role));
    const existing = deliveryFor(task);
    if (existing && (existing.state !== "failed" || existing.phase !== "dispatch")) {
      return { id, state: existing.state, reason: existing.reason };
    }
    const delivery = { ...newDelivery(task.role, "dispatch", now), ...scope };
    writeTaskMeta(fresh, task, { delivery });
    return { id, state: "queued" };
  });
}

function save(project: Project, task: TaskCard, delivery: Delivery, patch: Record<string, unknown> = {}): void {
  if (JSON.stringify(task.meta["delivery"]) !== JSON.stringify(delivery) || Object.keys(patch).length) writeTaskMeta(project, task, { ...patch, delivery });
}

/** Send only explicitly queued assignments. Existing todo cards are never enrolled automatically. */
export function pumpQueue(project: Project, backend: Herdr | TaskRuntime, now = new Date(), stopped = () => false): QueueOutcome[] {
  const runtime = taskRuntime(backend);
  if (!runtime.envOk()) throw new TaskError("Queue scheduling requires a verified Herdr caller");
  return withTeamLock(project, "queue", () => {
    if (stopped()) return [];
    let fresh = loadProject(project.root);
    const problems = validateProject(fresh);
    if (problems.length) throw new TaskError(formatProblems(problems));
    // Start fresh on every pass, then reread only when recovery changes records.
    if (fresh.tasks.some(task => typeof task.meta.pending_history === "string" && task.meta.pending_history.length > 0)) {
      for (const task of fresh.tasks) flushTaskHistory(fresh, task);
      fresh = loadProject(project.root);
    }
    for (const task of fresh.tasks) {
      const d = deliveryFor(task);
      if (d && !isTaskInactive(task)) runtime.assertDelivery(d);
    }
    let reconciled = false;
    for (const task of fresh.tasks) {
      const d = deliveryFor(task);
      if (!d || isTaskInactive(task) || task.status === "blocked") continue;
      if (d.state === "running" && (d.pane_id || d.terminal)) {
        if (!runtime.alive(d)) {
          save(fresh, task, { ...d, state: "failed", reason: "Assigned agent exited or changed session; inspect before retrying" });
          reconciled = true;
        }
      }
    }
    if (reconciled) fresh = loadProject(project.root);
    const pending = fresh.tasks.filter((task) => !isTaskInactive(task) && task.status !== "blocked" && deliveryFor(task)?.state === "queued")
      .sort((a, b) => a.priority.localeCompare(b.priority) || deliveryFor(a)!.queued_at.localeCompare(deliveryFor(b)!.queued_at) || a.id.localeCompare(b.id));
    const outcomes: QueueOutcome[] = [];
    for (const original of pending) {
      if (stopped()) break;
      fresh = loadProject(project.root);
      let task = findTask(fresh, original.id);
      const d = deliveryFor(task)!;
      // Migrate only unsent work. Already-issued deliveries keep their original pane.
      if (task.meta.execution !== "task") {
        writeTaskMeta(fresh, task, { execution: "task" });
        fresh = loadProject(project.root);
        task = findTask(fresh, original.id);
      }
      const hold = (reason: string) => {
        save(fresh, task, { ...d, reason });
        outcomes.push({ id: task.id, state: "queued", reason });
      };
      if (d.role !== task.role) { hold("Assignment changed; cancel or requeue this delivery"); continue; }
      const waiting = task.dependsOn.filter((dep) => !fresh.tasks.some((t) => t.id === dep && t.status === "done"));
      if (waiting.length) { hold(`Waiting for ${waiting.join(", ")}`); continue; }
      const role = fresh.roles.find((r) => r.name === task.role);
      if (!role) { hold(`Role ${task.role} is unavailable`); continue; }
      const team = readFileSync(join(fresh.root, "TEAM.md"), "utf8");
      let receiver;
      let priorWorkspace;
      try {
        const feature = dispatchFeature(fresh, task, role);
        const featureKeyForTask = feature && (task.meta.feature_dispatched !== true || task.meta.feature_workspace === true) && featureKey(feature);
        const occupied = featureKeyForTask && fresh.tasks.find(other => {
          if (other.id === task.id || isTaskInactive(other) || other.status === "blocked") return false;
          const assignment = deliveryFor(other);
          if (other.status === "todo" && (!assignment || assignment.state === "queued" || assignment.state === "failed")) return false;
          const scope = scopeFor(fresh, other);
          return scope && featureKey(scope) === featureKeyForTask;
        });
        if (occupied && d.phase === "dispatch" && task.status === "todo") {
          hold(`Feature ${featureKeyForTask} is processing #${occupied.id}`);
          continue;
        }
        if (feature && task.meta.feature_dispatched !== true) {
          priorWorkspace = { iteration: task.meta.iteration, feature_dispatched: task.meta.feature_dispatched,
            feature_workspace: task.meta.feature_workspace };
          // The first launch fixes the effective iteration, even when inherited
          // from an issue whose iteration can still change later.
          const legacy = fresh.tasks.some(other => other.id !== task.id && other.meta.feature_workspace !== true &&
            other.meta.feature === feature.feature && (other.meta.feature_dispatched === true || other.status !== "todo") &&
            scopeFor(fresh, other)?.iteration === feature.iteration);
          writeTaskMeta(fresh, task, { iteration: feature.iteration, feature_dispatched: true,
            ...(!legacy && d.phase === "dispatch" && task.status === "todo" ? { feature_workspace: true } : {}) });
          fresh = loadProject(project.root);
          task = findTask(fresh, task.id);
        }
        if (runtime.workspaceBusy?.(fresh, task)) { hold("Waiting for the previous feature session to settle"); continue; }
        receiver = runtime.receiver(fresh, role, task, d);
      }
      catch (error) {
        if (error instanceof DeliveryRejected) {
          hold(error.message);
        } else {
          const message = error instanceof Error ? error.message : String(error);
          const reason = error instanceof WorkspaceProvisionError ? `Feature workspace request failed: ${message}` : message;
          save(fresh, task, { ...d, state: "failed", reason }, error instanceof WorkspaceProvisionError ? priorWorkspace : {});
          outcomes.push({ id: task.id, state: "failed", reason });
        }
        continue;
      }
      if (receiver && taskScoped(task, role)) {
        const occupied = fresh.tasks.find((other) => other.id !== task.id && !isTaskInactive(other) && other.status !== "blocked" &&
          sameReceiver(deliveryFor(other) ?? {}, receiver!.target) && deliveryFor(other)?.state === "running");
        if (occupied) {
          hold(`Session is processing #${occupied.id}`);
          continue;
        }
      }
      if (!receiver) { hold("Waiting for agent; run herdr-team up"); continue; }
      if (!receiver.canSubmit) {
        const status = receiver.status;
        const reason = status === "blocked" ? AGENT_AWAITING_INPUT : `Agent is ${status ?? "unknown"}`;
        hold(reason);
        continue;
      }
      const sending: Delivery = { ...d, ...runtime.scope, ...receiver.target, state: "running", sent_at: now.toISOString(), reason: "" };
      const handoffCmd = `herdr-team task handoff ${task.id} --root ${teamCliPath(fresh.root)}`;
      const review = reviewFor(task);
      const inline = deliveryBody(fresh, task, d);
      const prompt = [
        assignmentPrompt(team, role.body, task, fresh.root),
        ...(inline ? ["", inline] : []),
        "",
        `Team root: ${fresh.root}`,
        `Task file: ${join(fresh.herdrDir, task.dir, TASK_BODY)}`,
        review && review.reviewer === task.role
          ? `Handoff command: ${handoffCmd} --accept --summary "..." (or --reject --summary "...")`
          : `Handoff command: ${handoffCmd} --summary "..."`,
      ].join("\n");
      try {
        Object.assign(sending, receiver.submit(prompt));
      }
      catch (error) {
        const rejected = error instanceof DeliveryRejected || error instanceof HerdrError && ["agent_blocked", "agent_not_ready", "agent_not_found", "pane_not_found", "empty_agent_prompt"].includes(error.code ?? "");
        const state = rejected ? "queued" : "failed";
        const reason = error instanceof HerdrError
          ? `Herdr submission failed (${error.code ?? "unknown"}); inspect the receiving agent before retrying`
          : error instanceof Error ? error.message : String(error);
        save(fresh, task, { ...sending, state, reason });
        outcomes.push({ id: task.id, state, reason });
        continue;
      }
      const running: Delivery = { ...sending, state: "running" };
      const status = d.phase === "dispatch" ? "doing" : task.status;
      commitTaskTransition(fresh, task, { delivery: running, status },
        `- ${stamp(now)}  sent ${d.id}  (${task.status} → ${status})\n<!-- team-operation:submit-${d.id} -->`);
      outcomes.push({ id: task.id, state: "running" });
      // Release promptly so concurrent operations can progress between launches.
      break;
    }
    runtime.refresh(fresh);
    return outcomes;
  });
}

export function shellQuote(value: string): string { return `'${value.replace(/'/g, "'\\''")}'`; }

/** Team command templates target PowerShell on Windows and the project shell on Unix. */
export function teamCliPath(value: string, platform = process.platform): string {
  return platform === "win32" ? `'${value.replaceAll("'", "''")}'` : shellQuote(value);
}

export function claimTask(project: Project, id: string, deliveryId: string, authorize?: (task: TaskCard, delivery: Delivery) => void): { id: string; delivery: string; duplicate: boolean } {
  return withTeamLock(project, "queue", () => {
    const fresh = loadProject(project.root);
    const task = findTask(fresh, id);
    const d = deliveryFor(task);
    if (!d || d.id !== deliveryId || d.role !== task.role || isTaskInactive(task)) throw new TaskError("Stale or invalid delivery ID; do not start this task");
    authorize?.(task, d);
    if (d.state !== "running") throw new TaskError(`Cannot claim a ${d.state} delivery`);
    if (d.claimed_at) return { id, delivery: d.id, duplicate: true };
    save(fresh, task, { ...d, state: "running", claimed_at: new Date().toISOString(), reason: "" }, d.phase === "dispatch" ? { status: "doing" } : {});
    return { id, delivery: d.id, duplicate: false };
  });
}

export function retryDelivery(project: Project, id: string, runtime?: TaskRuntime): QueueOutcome {
  return withTeamLock(project, "queue", () => {
    const fresh = loadProject(project.root), task = findTask(fresh, id), d = deliveryFor(task);
    if (isTaskInactive(task)) throw new TaskError("Terminal tasks cannot be retried");
    if (!d && task.status !== "blocked") throw new TaskError("No failed or blocked delivery to retry");
    if (d && d.state !== "failed") {
      throw new TaskError("Only failed deliveries can be retried; verify that any previous assignment is no longer running");
    }
    if (d) runtime?.assertDelivery(d);
    const phase = d?.phase ?? (task.status === "todo" ? "dispatch" : "handoff");
    const replacement = { ...newDelivery(task.role, phase), ...runtime?.scope,
      ...(d?.sender === undefined ? {} : { sender: d.sender }),
      ...(d?.summary_ref && d?.summary_length ? { summary_ref: d.summary_ref, summary_length: d.summary_length } : {}) };
    const statusPatch = task.status === "blocked" ? { status: phase === "handoff" ? "review" : "doing" } : {};
    writeTaskMeta(fresh, task, { ...statusPatch, delivery: replacement });
    return { id, state: "queued" };
  });
}

export function queueRows(project: Project): Array<{ id: string; role: string; state: string; delivery: string; reason: string }> {
  return project.tasks.filter((t) => !isTaskInactive(t) && deliveryFor(t)).map((t) => {
    const d = deliveryFor(t)!;
    return { id: t.id, role: t.role, state: d.state, delivery: d.id, reason: deliveryReasonLabel(d.reason ?? "") };
  });
}
