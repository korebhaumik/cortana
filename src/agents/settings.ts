import * as acp from "@agentclientprotocol/sdk";

const CATEGORIES = ["model", "thought_level", "mode"] as const;
export type Settings = Partial<Record<(typeof CATEGORIES)[number], string>>;

/** Applies settings by category, since each agent names its options differently. */
export async function configure(
  ctx: acp.ClientContext,
  sessionId: string,
  options: acp.SessionConfigOption[],
  settings: Settings,
): Promise<Record<string, string>> {
  let current = options;
  const read = (category: string) => current.find((o) => o.category === category);
  for (const category of CATEGORIES) {
    const value = settings[category];
    const option = read(category);
    if (!value || !option) continue;
    const reply = await ctx.request(acp.methods.agent.session.setConfigOption, {
      sessionId,
      configId: option.id,
      value,
    });
    current = reply.configOptions;
  }
  return Object.fromEntries(
    Object.keys(settings).map((c) => [c, String(read(c)?.currentValue ?? "not offered")]),
  );
}
