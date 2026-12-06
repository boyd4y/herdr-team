import { acceptanceFor, reviewFor, commitId, git, integrationFor, taskRepo, verifyCheckout } from "./verification.ts";
import { clipSummary, stamp } from "./records.ts";
import { join } from "node:path";
import type { CleanupResult } from "../dispatch/cleanup.ts";
import { taskRuntime, type TaskRuntime } from "../dispatch/runtime.ts";
import type { Herdr } from "../runtime/herdr.ts";
import { randomUUID } from "node:crypto";
import { loadProject } from "../team/project.ts";
import { completedDeliveries, deliveryFor, newDelivery } from "../dispatch/delivery.ts";
import { commitTaskTransition, flushTaskHistory, pumpQueue } from "../dispatch/queue.ts";
import { withTeamLock } from "../runtime/state.ts";
import { findTask, TaskError } from "./cards.ts";
import { TASK_BODY, featureWorkspace, isTaskInactive, worktreeBranch, type Project } from "../shared/types.ts";
import { assertPullRequest, attachTestedPullRequest, prDecisionFor, pullRequestFor, realGitHub, testResultFor, usesPullRequest, type GitHub } from "../integration/pull-request.ts";

export interface HandoffOptions {
  summary?: string;
  delivery?: string;
  commit?: string | boolean;
  accept?: string | boolean;
  reject?: boolean;
  pr?: string;
  github?: GitHub;
  deferDelivery?: boolean;
}

export interface HandoffResult {
  id: string;
  from: string;
  /** 交给谁；null 表示这是终态，没有下一步。 */
  to: string | null;
  status: string;
  previousStatus: string;
  /** 下游有没有真的收到 prompt。 */
  prompted: boolean;
  delivery?: string;
  queueState?: string;
  duplicate?: boolean;
  /** Whether this handoff saved a delivery summary in taskPath. */
  summarySaved: boolean;
  taskPath: string;
  /** 走到终态时才有的 worktree 回收结果。 */
  cleanup?: CleanupResult;
  /** 给人看的一句话说明。 */
  note: string;
}

/**
 * 推进一个任务。
 *
 * `handoff` 是"还要交给谁"，不是"还剩几步"。队列空只说明**当前这个负责人是最后一个** ——
 * 所以队列空时不是拒绝，而是"它干完了，收尾"。
 */
export function handoff(
  project: Project, backend: Herdr | TaskRuntime, id: string, now: Date = new Date(),
  options: HandoffOptions = {},
): HandoffResult {
  const herdr = taskRuntime(backend);
  if (!herdr.envOk()) throw new TaskError("Run handoff inside a verified Herdr terminal.");
  // Remote PR operations serialize this task, without holding every other task's queue lock.
  const result = withTeamLock(project, `handoff-${id}`, () => handoffLocked(loadProject(project.root), herdr, id, now, options));
  if (!result.duplicate && !options.deferDelivery) pumpQueue(project, herdr, now);
  if (result.delivery && !result.duplicate) {
    const current = findTask(loadProject(project.root), id), d = deliveryFor(current);
    if (d?.id === result.delivery) {
      result.queueState = d.state;
      result.prompted = d.state === "running";
      result.note += ` Delivery ${d.state}${d.reason ? `: ${d.reason}` : "."}`;
    }
  }
  return result;
}

function handoffLocked(
  project: Project, herdr: TaskRuntime, id: string, now: Date,
  options: HandoffOptions,
): HandoffResult {
  project = withTeamLock(project, "queue", () => {
    const fresh = loadProject(project.root);
    flushTaskHistory(fresh, findTask(fresh, id));
    return loadProject(project.root);
  });
  const card = findTask(project, id);
  const originalMeta = JSON.stringify(card.meta);

  const currentDelivery = deliveryFor(card);
  const receipts = completedDeliveries(card);
  const taskPath = join(project.herdrDir, card.dir, TASK_BODY);
  if (options.delivery && receipts.includes(options.delivery)) {
    return { id, from: card.role, to: isTaskInactive(card) ? null : card.role, status: card.status,
      previousStatus: card.status, prompted: false, summarySaved: false, taskPath, duplicate: true,
      note: `Delivery ${options.delivery} was already handed off; no changes made.` };
  }
  if (currentDelivery) herdr.assertDelivery(currentDelivery);
  herdr.authorize?.(card, currentDelivery);
  if (integrationFor(card)) throw new TaskError("This task already awaits integration; use merge or explicitly reassign it for new review");
  if (currentDelivery) {
    if (options.delivery !== undefined && options.delivery !== currentDelivery.id) {
      throw new TaskError("Stale delivery ID; no changes made");
    }
    if (currentDelivery.state !== "running") {
      throw new TaskError(`Cannot hand off a ${currentDelivery.state} delivery`);
    }
  } else if (options.delivery) {
    throw new TaskError("Stale delivery ID; no changes made");
  }
  if (isTaskInactive(card)) {
    throw new TaskError(`${id} is already terminal (${card.status}); cannot hand off`);
  }

  if (!herdr.envOk()) throw new TaskError("Run handoff inside a Herdr pane (HERDR_ENV=1).");

  if (card.meta.workflow != null) throw new TaskError("Workflow snapshots are no longer supported; ask lead to cancel this assignment and create an explicit task chain");

  const rawSummary = options.summary?.trim();
  if (rawSummary !== undefined && !rawSummary) throw new TaskError("Delivery summary cannot be empty; omit --summary to hand off without one");
  const summary = rawSummary === undefined ? undefined : clipSummary(rawSummary);
  const summaryReceipt = { summarySaved: summary !== undefined, taskPath: join(project.herdrDir, card.dir, TASK_BODY) };
  const deliveryNote = summary === undefined ? " No delivery summary supplied." : " Delivery summary appended to task.md.";
  const operation = currentDelivery?.id ?? randomUUID();
  const completed = currentDelivery ? [...receipts, currentDelivery.id] : receipts;
  const nextDelivery = (role: string) => ({ ...newDelivery(role, "handoff", now), ...herdr.scope,
    sender: card.role, ...(summary === undefined ? {} : { summary_ref: operation, summary_length: summary.length }) });
  const persist = (patch: Record<string, unknown>, line: string, to: string) => {
    const text = summary === undefined ? line : `${line}\n\n### Delivery ${stamp(now)} · ${card.role} → ${to}\n\n${summary}\n`;
    withTeamLock(project, "queue", () => {
      const fresh = loadProject(project.root), current = findTask(fresh, id);
      if (JSON.stringify(current.meta) !== originalMeta) throw new TaskError("Task changed during handoff; inspect its delivery and PR before retrying");
      commitTaskTransition(fresh, current, { ...patch, completed_deliveries: completed },
        `${text}\n<!-- team-operation:handoff-${operation} -->`);
    });
  };

  const from = card.role;
  const previousStatus = card.status;
  const hasCommit = options.commit !== undefined && options.commit !== false;
  const hasAccept = options.accept !== undefined && options.accept !== false;
  if ([hasCommit, hasAccept, options.reject === true].filter(Boolean).length > 1) {
    throw new TaskError("Use only one of --commit, --accept, or --reject");
  }
  const review = reviewFor(card);
  const shared = featureWorkspace(card);
  const prFlow = usesPullRequest(card), testing = testResultFor(card);
  const reviewingPR = prFlow && testing !== undefined && testing.role !== card.role;
  if (options.pr !== undefined && !hasAccept) throw new TaskError("--pr requires --accept");
  if (shared && options.pr !== undefined) throw new TaskError("Publish or merge the feature branch after feature validation");
  if (review && review.reviewer !== card.role) {
    throw new TaskError(`Task review assignment is inconsistent: owner ${card.role}, assigned reviewer ${review.reviewer}; ask lead to reconcile it`);
  }
  const github = options.github ?? realGitHub();
  const verifyPR = () => {
    const pr = pullRequestFor(card), tested = testResultFor(card);
    if (!pr || !tested || !review || tested.commit !== review.commit || pr.commit !== review.commit) throw new TaskError("PR review requires a matching tested commit and pull request");
    if (git(taskRepo(project, card), "rev-parse", `refs/heads/${worktreeBranch(card)}`) !== pr.commit) throw new TaskError("Branch advanced after testing; retest and review its current commit");
    assertPullRequest(pr, github.get(pr), true);
    return pr;
  };
  let accepted = acceptanceFor(card);
  // A preceding test approval is not the current reviewer's approval.
  if (review?.reviewer === card.role && (accepted?.role !== card.role || accepted?.commit !== review.commit)) accepted = undefined;
  if (options.reject) {
    if (!review || card.role !== review.reviewer || !summary) throw new TaskError("Only the assigned reviewer can reject; include a defect summary");
    const queued = nextDelivery(review.developer);
    const decision = reviewingPR ? { commit: review.commit, role: card.role, state: "changes_requested",
      mode: github.decide(verifyPR(), "changes_requested", summary, operation) } : null;
    const repeat = review.reviewers ?? [review.reviewer];
    persist({ role: review.developer, handoff: [...repeat, ...card.handoff], status: "doing",
      delivery: queued, review: null, acceptance: null, integration: null, test_result: null, pr_decision: decision },
      `- Rejected ${review.commit}; returned to ${review.developer}`, review.developer);
    return { id, from, to: review.developer, status: "doing", previousStatus, prompted: false,
      ...summaryReceipt, delivery: queued.id, queueState: "queued", note: `${id} returned to ${review.developer} for fixes.${deliveryNote}` };
  }
  if (hasAccept) {
    if (!review || card.role !== review.reviewer) throw new TaskError("Only the assigned reviewer can accept this commit");
    const acceptRef = options.accept === true || options.accept === "" || options.accept === "HEAD" ? review.commit : options.accept as string;
    const commit = commitId(project, card, acceptRef);
    if (commit !== review.commit) throw new TaskError("Acceptance must name the exact commit assigned for review");
    if (!summary) throw new TaskError("Acceptance requires a validation summary");
    {
      const trees = herdr.worktreeList(taskRepo(project, card)).filter((t) => t.branch === worktreeBranch(card));
      if (trees.length !== 1) throw new TaskError("Cannot identify the task review checkout");
      verifyCheckout(trees[0]!.path, commit);
    }
    if (options.pr !== undefined) {
      const next = card.handoff[0];
      if (!next || next === card.role) throw new TaskError("Attaching a tested PR requires a different next owner");
      const pr = attachTestedPullRequest(project, card, commit, options.pr, github);
      const queued = nextDelivery(next);
      persist({ role: next, handoff: card.handoff.slice(1), status: "review", delivery: queued,
        test_result: { commit, role: card.role, summary }, pull_request: pr, acceptance: null, pr_decision: null, integration: null,
        review: { ...review, reviewer: next, reviewers: [...(review.reviewers ?? [card.role]), next] } },
        `- Validated ${commit}; attached PR: ${pr.url}`, next);
      return { id, from, to: next, status: "review", previousStatus, prompted: false, ...summaryReceipt,
        delivery: queued.id, queueState: "queued", note: `${id} recorded PR ${pr.url} for ${next}.${deliveryNote}` };
    }
    if (prFlow && !reviewingPR) throw new TaskError("Attach the newly validated PR with --pr before advancing this task");
    if (reviewingPR) {
      const pr = verifyPR();
      const mode = github.decide(pr, "approved", summary, operation);
      accepted = { commit, role: card.role };
      // Keep the remote decision with the local merge gate; test success alone cannot enter it.
      card.meta.pr_decision = { commit, role: card.role, state: "approved", mode };
    } else accepted = { commit, role: card.role };
  } else if (review && card.role === review.reviewer && !accepted) {
    throw new TaskError("Review the assigned commit, then hand off with --accept [SHA] or --reject");
  }
  let reviewPatch: Record<string, unknown> = hasAccept ? { review, acceptance: accepted,
    ...(card.handoff.length > 0 && !reviewingPR ? { test_result: { commit: accepted!.commit, role: card.role, summary } } : {}),
    ...(reviewingPR ? { pr_decision: prDecisionFor(card) } : {}) } : {};
  if (hasCommit) {
    const next = card.handoff[0];
    if (!next) throw new TaskError("A commit handoff requires a different next reviewer. This role is last in the task chain. Use --summary for ordinary delivery, or ask lead to assign a reviewer if commit review is required.");
    if (next === card.role) throw new TaskError("A commit handoff requires a different next reviewer");
    const repo = taskRepo(project, card);
    const branchTip = git(repo, "rev-parse", `refs/heads/${worktreeBranch(card)}`);
    const commitRef = options.commit === true || options.commit === "" || options.commit === "HEAD" ? branchTip : options.commit as string;
    const commit = commitId(project, card, commitRef);
    if (branchTip !== commit) throw new TaskError("Submit the current task branch tip for review");
    reviewPatch = { execution: "task", review: { commit, developer: card.role, reviewer: next, reviewers: [next] }, acceptance: null, integration: null, test_result: null, pr_decision: null };
  }

  if (card.handoff.length === 0 && accepted && !shared) {
    if (prFlow && !reviewingPR) throw new TaskError("PR review approval is required before merging");
    persist({ ...reviewPatch, status: "review", delivery: null, acceptance: accepted,
      integration: { state: "queued", commit: accepted.commit, queued_at: now.toISOString() } },
      `- Accepted ${accepted.commit}; queued for serial integration`, "merge queue");
    return { id, from, to: null, status: "review", previousStatus, prompted: false,
      ...summaryReceipt, queueState: "merge-queued", note: `${id} queued for merge at ${accepted.commit}.${deliveryNote}` };
  }

  if (card.handoff.length === 0) {
    if (prFlow) throw new TaskError("Complete testing and PR review before finishing this workflow");
    if (shared && !accepted) {
      const trees = herdr.worktreeList(taskRepo(project, card)).filter(tree => tree.branch === worktreeBranch(card));
      if (trees.length !== 1 || git(trees[0]!.path, "status", "--porcelain")) {
        throw new TaskError("Commit feature work before completing this task");
      }
    }
    // 最后一个负责人干完了 —— 没有下一步，整个任务收尾。
    const status = "done";
    const completion = shared && accepted ? `Verified ${accepted.commit} in ${worktreeBranch(card)}.` : "";
    persist({ ...reviewPatch, status, delivery: null }, `- ${stamp(now)}  done  (${previousStatus} → ${status})${completion ? ` · ${completion}` : ""}`, "done");
    herdr.refresh(project);

    if (shared) return { id, from, to: null, status, previousStatus, prompted: false, ...summaryReceipt,
      note: `${id} completed in ${worktreeBranch(card)}. The feature workspace is ready for the next assignment.${deliveryNote}` };

    if (options.deferDelivery) return { id, from, to: null, status, previousStatus, prompted: false, ...summaryReceipt,
      note: `${id} completed (${from} was the final owner).${deliveryNote}` };

    // 收尾就该把 worktree 收掉，否则每做一个任务就多留一个 checkout。
    const cleanup = herdr.cleanup(project, { ...card, status });
    const tail =
      cleanup.action === "removed"
        ? ` ${cleanup.note}`
        : cleanup.action === "absent"
          ? ""
          : ` ⚠ ${cleanup.note}`;

    return {
      id,
      from,
      to: null,
      status,
      previousStatus,
      prompted: false,
      cleanup,
      ...summaryReceipt,
      note: `${id} completed (${from} was the final owner).${tail}${deliveryNote}`,
    };
  }

  const next = card.handoff[0] as string;
  const rest = card.handoff.slice(1);
  const status = "review";
  const queued = nextDelivery(next);
  if (review && accepted) {
    reviewPatch = { ...reviewPatch, review: { ...review, reviewer: next, reviewers: [...(review.reviewers ?? [card.role]), next] }, acceptance: null, ...(prFlow ? { pr_decision: null } : {}) };
  }
  persist({ ...reviewPatch, role: next, handoff: rest, status, delivery: queued },
    `- ${stamp(now)}  → ${next}  (${previousStatus} → ${status})`, next);
  herdr.refresh(project);
  return { id, from, to: next, status, previousStatus, prompted: false,
    ...summaryReceipt, delivery: queued.id, queueState: "queued",
    note: `${id} handed off to ${next}.${deliveryNote}` };
}
