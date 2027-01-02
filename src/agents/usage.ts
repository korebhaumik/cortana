import { execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { z } from "zod";
import { reasonOf } from "../hub/text.ts";
import type { AgentUsage, PlanLimit } from "../protocol.ts";
import { agentEnv } from "./commands.ts";

const run = promisify(execFile);
const TIMEOUT_MS = 30_000;

/** OpenCode is missing, because its providers have no common plan to ask about. */
export const PLAN_AGENTS = ["claude", "codex", "antigravity"] as const;
export type PlanAgent = (typeof PLAN_AGENTS)[number];
type Plan = Pick<AgentUsage, "plan" | "limits">;

const READERS: Record<PlanAgent, () => Promise<Plan>> = {
  // The request behind the usage screen of Claude Code. Without settings and MCP servers, it starts nothing of yours.
  claude: async () =>
    claudePlan(
      await converse(
        "claude",
        ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--setting-sources", "", "--strict-mcp-config"],
        [{ type: "control_request", request_id: "usage", request: { subtype: "get_usage", skip_behaviors: true } }],
        claudeAnswer,
      ),
    ),
  codex: async () =>
    codexPlan(
      await converse(
        "codex",
        ["app-server"],
        [
          { id: 1, method: "initialize", params: { clientInfo: { name: "cortana", version: "0.0.0" } } },
          { method: "initialized" },
          { id: 2, method: "account/rateLimits/read" },
        ],
        codexAnswer,
      ),
    ),
  antigravity: async () => {
    const { stdout } = await run("agy", ["usage", "--json"], { env: agentEnv(), cwd: homedir(), timeout: TIMEOUT_MS });
    return antigravityPlan(JSON.parse(stdout));
  },
};

/** How much of its plan an agent has used. Asks no model, so it costs no quota. */
export async function readUsage(id: PlanAgent, log?: (line: string) => void): Promise<AgentUsage> {
  try {
    const plan = await READERS[id]();
    return { id, ...plan, ...(plan.limits.length ? {} : { problem: "reports no plan limits for this account" }) };
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return { id, limits: [], problem: "not installed" };
    log?.(`could not read the usage of ${id}: ${reasonOf(error)}`);
    return { id, limits: [], problem: "couldn't read its limits. The worker's log on that Mac says why" };
  }
}

/** Starts a program that speaks JSON lines, sends it these and waits for the answer. */
function converse(command: string, args: string[], messages: object[], answer: (message: unknown) => { result: unknown } | undefined): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env: agentEnv(), cwd: homedir(), stdio: ["pipe", "pipe", "ignore"] });
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      child.kill();
      settle();
    };
    const timer = setTimeout(() => finish(() => reject(new Error("no answer in time"))), TIMEOUT_MS);
    child.once("error", (error) => finish(() => reject(error)));
    child.once("close", (code) => finish(() => reject(new Error(`it ended without an answer (${code})`))));
    child.stdin.on("error", () => {}); // Its end is reported by `close`.
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        const found = answer(JSON.parse(line));
        if (found) finish(() => resolve(found.result));
      } catch (error) {
        if (!(error instanceof SyntaxError)) finish(() => reject(error)); // Other lines may not be JSON.
      }
    });
    child.stdin.write(messages.map((message) => `${JSON.stringify(message)}\n`).join(""));
  });
}

const claudeReply = z.object({
  type: z.literal("control_response"),
  response: z.object({ request_id: z.literal("usage"), response: z.unknown().optional(), error: z.string().optional() }),
});

function claudeAnswer(message: unknown): { result: unknown } | undefined {
  const { data } = claudeReply.safeParse(message);
  if (data?.response.error) throw new Error(data.response.error);
  return data && { result: data.response.response };
}

const codexReply = z.object({ id: z.number(), result: z.unknown().optional(), error: z.object({ message: z.string() }).optional() });

function codexAnswer(message: unknown): { result: unknown } | undefined {
  const { data } = codexReply.safeParse(message);
  if (data?.error) throw new Error(data.error.message);
  return data?.id === 2 ? { result: data.result } : undefined;
}

const claudeUsage = z.object({
  subscription_type: z.string().nullish(),
  rate_limits: z
    .object({
      limits: z
        .array(
          z.object({
            group: z.string(),
            percent: z.number(),
            resets_at: z.string().nullish(),
            scope: z.object({ model: z.object({ display_name: z.string() }).nullish(), surface: z.object({ display_name: z.string() }).nullish() }).nullish(),
          }),
        )
        .nullish(),
    })
    .nullish(),
});

export function claudePlan(answer: unknown): Plan {
  const { subscription_type: plan, rate_limits } = claudeUsage.parse(answer);
  const limits = (rate_limits?.limits ?? []).map(({ group, percent, resets_at, scope }) => {
    const only = scope?.model?.display_name ?? scope?.surface?.display_name;
    const name = group === "session" ? "5 hours" : group === "weekly" ? "Week" : group.replaceAll("_", " ");
    return limit(only ? `${name}, ${only}` : name, percent, resets_at);
  });
  return { ...(plan ? { plan } : {}), limits };
}

const codexWindow = z.object({ usedPercent: z.number(), windowDurationMins: z.number().nullish(), resetsAt: z.number().nullish() }).nullish();
const codexLimits = z.object({ limitName: z.string().nullish(), planType: z.string().nullish(), primary: codexWindow, secondary: codexWindow });
const codexUsage = z.object({ rateLimits: codexLimits, rateLimitsByLimitId: z.record(z.string(), codexLimits).nullish() });

export function codexPlan(answer: unknown): Plan {
  const { rateLimits, rateLimitsByLimitId } = codexUsage.parse(answer);
  const all = Object.values(rateLimitsByLimitId ?? {});
  const limits = (all.length ? all : [rateLimits]).flatMap(({ limitName, primary, secondary }) =>
    [primary, secondary].flatMap((window) => {
      if (!window) return [];
      const name = windowName(window.windowDurationMins);
      return [limit(limitName ? `${name}, ${limitName}` : name, window.usedPercent, window.resetsAt && window.resetsAt * 1000)];
    }),
  );
  return { ...(rateLimits.planType ? { plan: rateLimits.planType } : {}), limits };
}

const antigravityUsage = z.object({
  command: z.object({
    data: z.object({
      groups: z
        .array(
          z.object({
            name: z.string(),
            buckets: z.array(z.object({ name: z.string(), window: z.string().nullish(), remaining_fraction: z.number().nullish(), reset_time: z.string().nullish() })).nullish(),
          }),
        )
        .nullish(),
    }),
  }),
});

/** It reports what is left, and the others what is used. */
export function antigravityPlan(answer: unknown): Plan {
  const groups = antigravityUsage.parse(answer).command.data.groups ?? [];
  const limits = groups.flatMap(({ name: group, buckets }) =>
    (buckets ?? []).flatMap(({ name, window, remaining_fraction: left, reset_time }) => {
      if (left == null) return []; // Unknown, which is not the same as used up.
      const span = window === "5h" ? "5 hours" : window === "weekly" ? "Week" : name;
      return [limit(groups.length > 1 ? `${span}, ${group}` : span, (1 - left) * 100, reset_time)];
    }),
  );
  return { limits };
}

function windowName(minutes: number | null | undefined): string {
  if (!minutes) return "Limit";
  if (minutes === 7 * 24 * 60) return "Week";
  const [count, unit] = minutes % 1440 === 0 ? [minutes / 1440, "day"] : [Math.round(minutes / 60), "hour"];
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

function limit(name: string, used: number, resets: string | number | null | undefined): PlanLimit {
  const at = resets ? new Date(resets).getTime() : NaN;
  return { name, used: Math.min(Math.max(Math.round(used), 0), 100), ...(Number.isNaN(at) ? {} : { resets: at }) };
}
