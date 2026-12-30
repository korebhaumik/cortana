import { z } from "zod";
import { MODEL_NAMES } from "./agents/profiles.ts";

export const PROTOCOL = 3;

const finalStates = ["done", "failed", "stopped", "interrupted"] as const;
export type FinalState = (typeof finalStates)[number];
export type TaskState = "queued" | "running" | FinalState;

export const taskEvent = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("queued"), ahead: z.number() }),
  z.object({ kind: z.literal("running"), branch: z.string() }),
  /** What the agent reports it is using, which can differ from what was asked for. */
  z.object({ kind: z.literal("settings"), model: z.string(), reasoning: z.string() }),
  z.object({ kind: z.literal("activity"), text: z.string() }),
  z.object({ kind: z.literal("notice"), text: z.string() }),
  z.object({
    kind: z.literal("finished"),
    state: z.enum(finalStates),
    text: z.string(),
    branch: z.string().optional(),
    commits: z.number().default(0),
    files: z.array(z.string()).default([]),
    uncommitted: z.number().default(0),
  }),
]);
export type TaskEvent = z.infer<typeof taskEvent>;

export const taskStart = z.object({
  type: z.literal("start"),
  taskId: z.string().regex(/^[0-9a-f]{6}$/),
  project: z.string(),
  prompt: z.string(),
  branch: z.string().regex(/^[a-z]+\/[a-z0-9-]+$/),
  model: z.enum(MODEL_NAMES),
  reasoning: z.string(),
});
export type TaskStart = z.infer<typeof taskStart>;

export const toWorker = z.discriminatedUnion("type", [
  z.object({ type: z.literal("welcome") }),
  taskStart,
  z.object({ type: z.literal("message"), taskId: z.string(), text: z.string() }),
  z.object({ type: z.literal("stop"), taskId: z.string() }),
  z.object({ type: z.literal("ack"), taskId: z.string(), seq: z.number() }),
]);
export type ToWorker = z.infer<typeof toWorker>;

export const hello = z.object({
  type: z.literal("hello"),
  protocol: z.number(),
  host: z.string(),
  projects: z.array(z.string()),
  maxTasks: z.number(),
  /** Every task this worker has a record of, so the hub can spot one that never arrived. */
  taskIds: z.array(z.string()),
});
export type Hello = z.infer<typeof hello>;

const agentReport = z.object({
  type: z.literal("agents"),
  agents: z.array(z.object({ id: z.string(), ready: z.boolean(), detail: z.string() })),
});
export type AgentReport = z.infer<typeof agentReport>["agents"];

export const toHub = z.discriminatedUnion("type", [
  hello,
  agentReport,
  z.object({ type: z.literal("event"), taskId: z.string(), seq: z.number(), event: taskEvent }),
]);
export type ToHub = z.infer<typeof toHub>;
