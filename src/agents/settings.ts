import * as acp from "@agentclientprotocol/sdk";
import { newest } from "./profiles.ts";

const CATEGORIES = ["model", "thought_level", "mode"] as const;
type Category = (typeof CATEGORIES)[number];
/** A pattern means the newest match. */
export type Settings = Partial<Record<Category, string | RegExp>>;
export type Applied = Partial<Record<Category, string>>;

/**
 * Applies settings by category, since each agent names its options differently. Returns what the
 * agent reports afterwards. A reasoning level it doesn't offer is left at the agent's own default.
 */
export async function configure(
  ctx: acp.ClientContext,
  sessionId: string,
  options: acp.SessionConfigOption[],
  settings: Settings,
): Promise<Applied> {
  let current = options;
  const read = (category: Category) => current.find((o) => o.category === category);
  for (const category of CATEGORIES) {
    const wanted = settings[category];
    const option = read(category);
    if (!wanted || !option) continue;
    const offered = valuesOf(option);
    const value = typeof wanted === "string" ? offered.find((v) => v === wanted) : newest(offered, wanted);
    if (value === undefined) {
      if (category === "thought_level") continue;
      throw new Error(`The agent doesn't offer the ${category} ${typeof wanted === "string" ? wanted : wanted.source}.`);
    }
    const reply = await ctx.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: option.id,
      value,
    });
    current = reply.configOptions;
    const now = read(category)?.currentValue;
    if (now !== value) throw new Error(`The agent kept its ${category} at ${String(now)} instead of ${value}.`);
  }
  return Object.fromEntries(
    CATEGORIES.flatMap((category) => {
      const option = read(category);
      return option ? [[category, String(option.currentValue)]] : [];
    }),
  );
}

function valuesOf(option: acp.SessionConfigOption): string[] {
  if (option.type !== "select") return [];
  return option.options.flatMap((entry) =>
    "options" in entry ? entry.options.map(({ value }) => value) : [entry.value],
  );
}
