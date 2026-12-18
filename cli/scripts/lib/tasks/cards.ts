import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { replaceFile } from "../shared/atomic-file.ts";
import {
  ID_RE,
  PRIORITIES,
  SLUG_MAX,
  SLUG_RE,
  TASK_BODY,
  TASK_META,
  isTaskInactive,
  isTerminal,
  taskDisposition,
  type Project,
  type TaskCard,
  type CardDisposition,
} from "../shared/types.ts";
import { emitYaml } from "../shared/yaml.ts";
import { formatProblems, validateTaskDependencies } from "../team/validate.ts";
import { integrationFor } from "./verification.ts";
import { loadProject } from "../team/project.ts";
import { withTeamLock } from "../runtime/state.ts";
import { listIssueMetadata, requireIssueMetadata, RequirementError } from "../team/issue-store.ts";
import { iterationVersion, matchesIteration, readHiddenIterations, taskIteration, validateIteration } from "../team/requirements.ts";
import { validateFeature } from "../team/features.ts";
import { deliveryFor } from "../dispatch/delivery.ts";

/** 元数据里键的顺序，写出去时保持稳定，diff 才好看。 */
export const TASK_FIELD_ORDER = ["title", "priority", "status", "role", "handoff", "depends_on", "requirement", "feature", "iteration", "disposition"];

const ID_CEILING = 9999;

export class TaskError extends Error {}

/**
 * 下一个可用 id：现存任务和 .retired-ids **都要看**。
 * 只看现存的话，删掉当前最大的 id 之后下一个又会算出同一个号。
 */
export function nextId(project: Project): string {
  const used = [...project.tasks.map((t) => t.id), ...project.retiredIds]
    .map((s) => Number.parseInt(s, 10))
    .filter((n) => Number.isFinite(n));
  const max = used.length > 0 ? Math.max(...used) : 0;
  if (max >= ID_CEILING) {
    throw new TaskError(`Task IDs exhausted (${max} >= ${ID_CEILING}); manual intervention required`);
  }
  return String(max + 1).padStart(4, "0");
}

/** 把英文标题折成 kebab-case slug。含非 ASCII 时返回 null —— 那需要人来译。 */
export function deriveSlug(title: string): string | null {
  if (!/^[\x20-\x7E]+$/.test(title)) return null;
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === "") return null;
  if (slug.length <= SLUG_MAX) return slug;
  // 超长就断在词边界上，不要切出半个词
  const cut = slug.slice(0, SLUG_MAX + 1);
  const at = cut.lastIndexOf("-");
  return (at > 0 ? cut.slice(0, at) : slug.slice(0, SLUG_MAX)).replace(/-+$/, "");
}

/** 非 ASCII 标题的兜底：保留其中的英文词，没有就用 `task`。slug 只给人看，身份是 id。 */
export function fallbackSlug(title: string): string {
  return deriveSlug(title.replace(/[^\x20-\x7E]+/g, " ").trim()) ?? "task";
}

export function roleNames(project: Project): string[] {
  return project.roles.map((r) => r.name);
}

function assertRole(project: Project, role: string, field: string): void {
  const names = roleNames(project);
  if (!names.includes(role)) {
    const available = names.length > 0 ? names.join(", ") : "(no roles in this project)";
    throw new TaskError(`${field} "${role}" does not resolve to a role. Available: ${available}`);
  }
}

export function findTask(project: Project, id: string): TaskCard {
  const card = project.tasks.find((t) => t.id === id);
  if (card === undefined) {
    const known = project.tasks.map((t) => t.id).join(", ") || "(no tasks)";
    throw new TaskError(`Task ${id} not found. Available: ${known}`);
  }
  return card;
}

/** 把候选卡放进内存中的依赖图，校验通过后才允许写盘。 */
function assertDependencies(project: Project, candidate: Pick<TaskCard, "id" | "dir" | "dependsOn">): void {
  const tasks = [...project.tasks.filter((t) => t.id !== candidate.id), candidate];
  const problems = validateTaskDependencies(tasks);
  if (problems.length > 0) throw new TaskError(formatProblems(problems));
}

function writeBody(dir: string, body: string): void {
  const path = join(dir, TASK_BODY);
  const text = body.replace(/^\n+/, "").replace(/\s*$/, "");
  writeFileSync(path, text === "" ? "" : `${text}\n`);
}

/** 只重写元数据文件 —— 散文一个字都不碰。 */
export function writeTaskMeta(project: Project, card: TaskCard, patch: Record<string, unknown>): void {
  const dir = join(project.herdrDir, card.dir);
  mkdirSync(dir, { recursive: true });
  replaceFile(join(dir, TASK_META), emitYaml({ ...card.meta, ...patch }, TASK_FIELD_ORDER));
}

export interface CreateOptions {
  title: string;
  role: string;
  handoff: string[];
  dependsOn?: string[];
  priority: string;
  body: string;
  slug?: string;
  requirement?: string;
  iteration?: string;
  feature?: string;
}

export interface CreatedTask {
  id: string;
  /** 相对 .herdr/ 的目录，如 `tasks/0001-fix-login`。 */
  dir: string;
  path: string;
}

export function createTask(project: Project, opts: CreateOptions): CreatedTask {
  if (opts.requirement !== undefined) {
    const issue = requireIssueMetadata(project, opts.requirement);
    if (issue.disposition === "deleted") throw new RequirementError(`Issue ${opts.requirement} was permanently deleted`);
    if (issue.acceptedAt) throw new RequirementError(`Requirement ${opts.requirement} has already been accepted`);
  }
  const iteration = validateIteration(opts.iteration ?? "");
  const feature = validateFeature(opts.feature ?? "");
  const title = opts.title.trim();
  if (title === "") throw new TaskError("title cannot be empty");
  if (title.length > 80) throw new TaskError(`title length ${title.length} exceeds 80`);

  const handoff = opts.handoff;
  assertRole(project, opts.role, "role");
  for (const h of handoff) assertRole(project, h, "handoff entry");

  if (!(PRIORITIES as readonly string[]).includes(opts.priority)) {
    throw new TaskError(`priority "${opts.priority}" must be one of ${PRIORITIES.join(" / ")}`);
  }

  const slug = opts.slug ?? deriveSlug(title) ?? fallbackSlug(title);
  if (!SLUG_RE.test(slug)) throw new TaskError(`slug "${slug}" must match ${SLUG_RE}`);
  if (slug.length > SLUG_MAX) throw new TaskError(`slug length ${slug.length} exceeds ${SLUG_MAX}`);

  const id = nextId(project);
  const dirName = `${id}-${slug}`;
  const dir = join(project.herdrDir, "tasks", dirName);
  if (existsSync(dir)) throw new TaskError(`tasks/${dirName} already exists`);

  const dependsOn = opts.dependsOn ?? [];
  assertDependencies(project, { id, dir: `tasks/${dirName}`, dependsOn });

  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, TASK_META),
    emitYaml(
      {
        title,
        priority: opts.priority,
        status: "todo",
        execution: "task",
        role: opts.role,
        handoff,
        depends_on: dependsOn,
        ...(opts.requirement === undefined ? {} : { requirement: opts.requirement }),
        ...(iteration ? { iteration } : {}),
        ...(feature ? { feature } : {}),
      },
      TASK_FIELD_ORDER,
    ),
  );
  writeBody(dir, opts.body);

  return { id, dir: `tasks/${dirName}`, path: dir };
}

/** Only the relationship changes. This also allows linking archived task cards as evidence. */
export function linkRequirementTask(project: Project, requirement: string, taskId: string, unlink: boolean): void {
  withTeamLock(project, "queue", () => {
    const fresh = loadProject(project.root, { taskBodies: false, roleBodies: false });
    const card = requireIssueMetadata(fresh, requirement);
    const task = findTask(fresh, taskId);
    const previous = task.meta["requirement"];
    if (unlink) {
      if (previous !== requirement) throw new RequirementError(`Task ${taskId} is not linked to ${requirement}`);
      writeTaskMeta(fresh, task, { requirement: null });
      return;
    }
    if (card.disposition === "deleted") throw new RequirementError(`Issue ${requirement} was permanently deleted`);
    if (previous === requirement) return;
    if (previous) throw new RequirementError(`Task ${taskId} is already linked to ${previous}; unlink it first`);
    if (card.acceptedAt && task.status !== "done") throw new RequirementError(`Requirement ${requirement} has already been accepted`);
    writeTaskMeta(fresh, task, { requirement });
  });
}

export interface EditOptions {
  title?: string;
  role?: string;
  handoff?: string[];
  dependsOn?: string[];
  priority?: string;
  status?: string;
  body?: string;
  iteration?: string;
  feature?: string;
}

/**
 * 改一个任务。
 *
 * 只有 `todo`（还没派出去）能随便改。已经在跑的改派会让人和 agent 对不上，
 * 所以必须显式 `--force`。
 */
export function editTask(
  project: Project,
  id: string,
  patch: EditOptions,
  force: boolean,
): { dir: string; schedulingOnly?: true } {
  return withTeamLock(project, "queue", () => editTaskLocked(loadProject(project.root), id, patch, force));
}

const clearedAssignment = { delivery: null, review: null, acceptance: null, integration: null, test_result: null, pr_decision: null };

export function setTaskDisposition(project: Project, id: string, disposition?: CardDisposition, force = false): TaskCard {
  return setTasksDisposition(project, [id], disposition, force)[0]!;
}

export function setTasksDisposition(project: Project, ids: readonly string[], disposition?: CardDisposition, force = false): TaskCard[] {
  return withTeamLock(project, "queue", () => {
    const fresh = loadProject(project.root);
    const uniqueIds = [...new Set(ids)];
    const targetIds = new Set(uniqueIds);
    const cards = uniqueIds.map(id => findTask(fresh, id));
    const updates: { card: TaskCard; patch: Record<string, unknown> }[] = [];

    for (const card of cards) {
      if (taskDisposition(card) === disposition) continue;
      if (card.status === "done") {
        // A hidden completed task still satisfies dependencies and issue acceptance.
        updates.push({ card, patch: { disposition } });
      } else if (!disposition) {
        assertRole(fresh, card.role, "role");
        for (const role of card.handoff) assertRole(fresh, role, "handoff entry");
        if (typeof card.meta.requirement === "string") {
          const issue = requireIssueMetadata(fresh, card.meta.requirement);
          if (issue.disposition !== "deleted" && issue.acceptedAt) {
            throw new TaskError(`Task #${card.id} belongs to an accepted issue. Create a follow-up task instead.`);
          }
        }
        updates.push({ card, patch: { status: "todo", disposition: undefined, ...clearedAssignment } });
      } else if (taskDisposition(card)) {
        updates.push({ card, patch: { disposition, ...(isTerminal(card.status) ? { status: "todo" } : {}) } });
      } else {
        if (integrationFor(card)?.state === "running") throw new TaskError("Integration is running; wait for it to finish before changing visibility");
        const dependents = fresh.tasks.filter(task => !isTaskInactive(task) && !targetIds.has(task.id) && task.dependsOn.includes(card.id));
        if (dependents.length) {
          throw new TaskError(`Tasks ${dependents.map(task => "#" + task.id).join(", ")} depend on #${card.id}. Update their dependencies first.`);
        }
        if (card.status !== "todo" && !force) throw new TaskError(`#${card.id} is ${card.status}. Use --force to end its current assignment.`);
        // Preserve the assignment address so the daemon can verify and reclaim its agent.
        const delivery = deliveryFor(card);
        updates.push({ card, patch: { ...clearedAssignment, disposition,
          ...(delivery?.terminal || delivery?.pane_id ? { delivery } : {}) } });
      }
    }

    for (const { card, patch } of updates) writeTaskMeta(fresh, card, patch);
    if (!updates.length) return cards;
    const reloaded = loadProject(project.root);
    return uniqueIds.map(id => findTask(reloaded, id));
  });
}

export function archiveCompletedTasks(
  project: Project,
  options: { iteration?: string; role?: string } = {},
): TaskCard[] {
  const selectedVersion = options.iteration === undefined ? undefined : validateIteration(options.iteration);
  return withTeamLock(project, "queue", () => {
    const fresh = loadProject(project.root, { taskBodies: false, roleBodies: false });
    const inherited = new Set<string>();
    for (const task of fresh.tasks) {
      if (!task.meta.iteration && typeof task.meta.requirement === "string") inherited.add(task.meta.requirement);
    }
    const issueIterations = new Map(listIssueMetadata(fresh, inherited).map(card => [card.id, iterationVersion(card.iteration)] as const));
    const hiddenIterations = readHiddenIterations(fresh);
    const targets = fresh.tasks.filter(task => {
      if (taskDisposition(task) !== undefined || task.status !== "done") return false;
      if (options.role !== undefined && task.role !== options.role) return false;
      return matchesIteration(taskIteration(task, issueIterations), selectedVersion, hiddenIterations);
    });
    if (!targets.length) return [];
    for (const task of targets) writeTaskMeta(fresh, task, { disposition: "archived" });
    const reloaded = loadProject(project.root, { taskBodies: false, roleBodies: false });
    return targets.map(task => findTask(reloaded, task.id));
  });
}

function editTaskLocked(project: Project, id: string, patch: EditOptions, force: boolean): { dir: string; schedulingOnly?: true } {
  const card = findTask(project, id);
  const iteration = patch.iteration === undefined ? undefined : validateIteration(patch.iteration);
  const feature = patch.feature === undefined ? undefined : validateFeature(patch.feature);
  if (card.meta.feature_dispatched === true &&
      (iteration !== undefined && iteration !== card.meta.iteration || feature !== undefined && feature !== card.meta.feature)) {
    throw new TaskError(`Task ${id}'s feature and iteration are fixed after delivery starts; schedule follow-up work as a new task`);
  }
  const scheduling = {
    ...(iteration !== undefined ? { iteration: iteration || undefined } : {}),
    ...(feature !== undefined ? { feature: feature || undefined } : {}),
  };
  if (Object.keys(scheduling).length && Object.entries(patch).every(([key, value]) => key === "iteration" || key === "feature" || value === undefined)) {
    // Scheduling metadata does not change assignments, deliveries or task state.
    writeTaskMeta(project, card, scheduling);
    return { dir: card.dir, schedulingOnly: true };
  }

  if (integrationFor(card)?.state === "running") throw new TaskError("Integration is running; wait for it to finish before editing this task");
  if (isTaskInactive(card)) {
    throw new TaskError(`${id} is terminal (${taskDisposition(card) ?? card.status}); create a new task instead of editing it`);
  }
  if (card.status !== "todo" && !force) {
    throw new TaskError(
      `${id} is ${card.status}, not todo; it may already be dispatched. Use --force to edit it.`,
    );
  }

  if (patch.title !== undefined) {
    const title = patch.title.trim();
    if (title === "") throw new TaskError("title cannot be empty");
    if (title.length > 80) throw new TaskError(`title length ${title.length} exceeds 80`);
  }
  if (patch.role !== undefined) assertRole(project, patch.role, "role");
  for (const h of patch.handoff ?? []) assertRole(project, h, "handoff entry");
  if (patch.priority !== undefined && !(PRIORITIES as readonly string[]).includes(patch.priority)) {
    throw new TaskError(`priority "${patch.priority}" must be one of ${PRIORITIES.join(" / ")}`);
  }
  if (patch.dependsOn !== undefined) {
    assertDependencies(project, { ...card, dependsOn: patch.dependsOn });
  }

  const meta: Record<string, unknown> = { ...scheduling };
  if (patch.title !== undefined) meta["title"] = patch.title.trim();
  if (patch.role !== undefined) meta["role"] = patch.role;
  if (patch.handoff !== undefined) meta["handoff"] = patch.handoff;
  if (patch.dependsOn !== undefined) meta["depends_on"] = patch.dependsOn;
  if (patch.priority !== undefined) meta["priority"] = patch.priority;
  if (patch.status !== undefined) meta["status"] = patch.status;
  if (patch.role !== undefined && patch.role !== card.role ||
      patch.status !== undefined && (patch.status === "todo" || patch.status !== "done" && isTerminal(patch.status))) {
    Object.assign(meta, clearedAssignment);
  } else if (patch.status === "blocked") {
    meta["delivery"] = null;
  }
  if (Object.keys(meta).length > 0) writeTaskMeta(project, card, meta);

  // 正文只在显式给了 --body 时才动。
  if (patch.body !== undefined) writeBody(join(project.herdrDir, card.dir), patch.body);

  return { dir: card.dir };
}

/** 读一个 item 目录的元数据，用于测试和调试。 */
export function readMeta(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  return require("../shared/yaml.ts").parseYaml(readFileSync(path, "utf8")) as Record<string, unknown> | null;
}

export { ID_RE };
