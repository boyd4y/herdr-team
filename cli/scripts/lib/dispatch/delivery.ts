import { randomUUID } from "node:crypto";
import { isTaskInactive, type TaskCard } from "../shared/types.ts";

export const DELIVERY_STATES = ["queued", "running", "failed"] as const;
const LEGACY_DELIVERY_STATES: Readonly<Record<string, typeof DELIVERY_STATES[number]>> = {
  queued: "queued",
  sending: "failed",
  submitted: "running",
  claimed: "running",
  running: "running",
  uncertain: "failed",
  failed: "failed",
};
export class WorkspaceProvisionError extends Error {}
export interface Delivery {
  id: string;
  state: typeof DELIVERY_STATES[number];
  role: string;
  sender?: string;
  summary_ref?: string;
  summary_length?: number;
  phase: "dispatch" | "handoff";
  queued_at: string;
  sent_at?: string;
  claimed_at?: string;
  pane_id?: string;
  runtime?: "desktop";
  terminal?: string;
  space?: string;
  process_id?: number;
  session_id?: string;
  reason?: string;
}

export const AGENT_AWAITING_INPUT = "Agent is waiting for input";
export const CORE_RECEIVER_CHANGED = "Core receiver changed before send; waiting for an available terminal";
export const CORE_START_UNCONFIRMED = "Core did not confirm a new turn; inspect the receiving agent before retrying";

export function deliveryReasonLabel(reason: string): string {
  return reason === "Agent is blocked" ? AGENT_AWAITING_INPUT : reason;
}

export function deliveryFor(task: Pick<TaskCard, "meta">): Delivery | undefined {
  const value = task.meta["delivery"];
  if (value === undefined || value === null) return;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid task delivery record");
  const raw = value as Record<string, unknown>;
  const rawState = typeof raw.state === "string" ? raw.state : "";
  const normalizedState = LEGACY_DELIVERY_STATES[rawState];
  const d = {
    ...raw,
    state: normalizedState,
    ...(rawState === "sending" || rawState === "uncertain"
      ? { reason: typeof raw.reason === "string" && raw.reason ? raw.reason : "Delivery failed; inspect before retrying" }
      : {}),
  } as Delivery;
  if (typeof d.id !== "string" || !d.id || !normalizedState ||
    typeof d.role !== "string" || !d.role || !["dispatch", "handoff"].includes(d.phase) ||
    typeof d.queued_at !== "string" || !Number.isFinite(Date.parse(d.queued_at)) ||
    [d.pane_id, d.terminal, d.space, d.session_id, d.reason, d.sender, d.summary_ref].some((value) => value !== undefined && typeof value !== "string") ||
    d.summary_length !== undefined && (!d.summary_ref || !Number.isSafeInteger(d.summary_length) || d.summary_length < 1) ||
    d.runtime !== undefined && d.runtime !== "desktop" ||
    (d.terminal !== undefined || d.space !== undefined) && d.runtime !== "desktop" ||
    d.runtime === "desktop" && (d.pane_id !== undefined || !d.space || d.space.includes("/") || d.terminal?.includes("/")) ||
    d.process_id !== undefined && (d.runtime !== "desktop" || !Number.isSafeInteger(d.process_id) || d.process_id <= 0) ||
    d.sent_at !== undefined && (typeof d.sent_at !== "string" || !Number.isFinite(Date.parse(d.sent_at))) ||
    d.claimed_at !== undefined && (typeof d.claimed_at !== "string" || !Number.isFinite(Date.parse(d.claimed_at)))) {
    throw new Error("Invalid task delivery record");
  }
  return d;
}

export function newDelivery(role: string, phase: Delivery["phase"], now = new Date()): Delivery {
  return { id: randomUUID(), state: "queued", role, phase, queued_at: now.toISOString() };
}

export function waitingDelivery(task: TaskCard): boolean {
  return deliveryState(task) === "queued";
}

export function deliveryState(task: TaskCard): string | undefined {
  try { return deliveryFor(task)?.state; }
  catch { return "invalid"; }
}

export function completedDeliveries(task: TaskCard): string[] {
  const value = task.meta["completed_deliveries"];
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

/** A terminal task owns its completed assignments and its last, explicitly ended assignment. */
export function finishedAssignment(task: TaskCard | undefined, id: string | undefined,
  owns: (delivery: Delivery) => boolean): task is TaskCard {
  if (!task || !id || !isTaskInactive(task) || task.meta.pending_history) return false;
  if (completedDeliveries(task).includes(id)) return true;
  const delivery = deliveryFor(task);
  return Boolean(delivery?.id === id && owns(delivery));
}
