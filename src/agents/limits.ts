import { z } from "zod";
import type { AgentUsage } from "../protocol.ts";

/** ACP's code for a plan that is used up. Too many requests at once is a different error. */
const quotaExceeded = z.object({ code: z.literal(-32003), data: z.object({ resetsAt: z.string().nullish() }).nullish().catch(undefined) });

export interface UsedUp {
  /** When the agent can go on, in milliseconds. Unknown for a spending limit, which only you can raise. */
  resets?: number | undefined;
}

/** Whether an agent stopped because its plan is used up. */
export function usedUp(error: unknown): UsedUp | undefined {
  const { data: found } = quotaExceeded.safeParse(error);
  if (!found) return undefined;
  const at = found.data?.resetsAt ? Date.parse(found.data.resetsAt) : NaN;
  return Number.isNaN(at) ? {} : { resets: at };
}

/** When every limit that is used up has started again. */
export function resetOf({ limits }: Pick<AgentUsage, "limits">): number | undefined {
  const times = limits.flatMap(({ used, resets }) => (used >= 100 && resets ? [resets] : []));
  return times.length ? Math.max(...times) : undefined;
}
