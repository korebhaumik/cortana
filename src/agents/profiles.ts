import type { AgentId } from "./commands.ts";

/** The names you use for models. They stay the same when a new version comes out. */
export const MODEL_NAMES = ["opus", "sonnet", "haiku", "sol", "helium", "opencode"] as const;
export type ModelName = (typeof MODEL_NAMES)[number];

interface Profile {
  agent: AgentId;
  /** The mode that lets it work unattended. Whatever it still asks, the session approves. */
  mode: string;
  /** An exact model, or a pattern for the newest one, capturing the version if the name has one. */
  model: string | RegExp;
}

const claude = (alias: string): Profile => ({ agent: "claude", mode: "default", model: alias });

const PROFILES: Record<Exclude<ModelName, "opencode">, Profile> = {
  opus: claude("opus"), // Claude Code's own names already mean the newest version.
  sonnet: claude("sonnet"),
  haiku: claude("haiku"),
  sol: { agent: "codex", mode: "agent", model: /^gpt-([\d.]+)-sol$/ },
  helium: { agent: "antigravity", mode: "default", model: /^gemini-(?:([\d.]+)-)?helium$/ },
};

/** OpenCode offers hundreds of models from many providers, so its model comes from the host's settings. */
export function profileFor(name: ModelName, opencodeModel: string): Profile {
  if (name !== "opencode") return PROFILES[name];
  return { agent: "opencode", mode: "build", model: opencodeModel };
}

/** Models whose agent can be kept from changing files. Antigravity and OpenCode act without asking. */
export const REVIEW_MODELS = ["opus", "sonnet", "haiku", "sol"] as const satisfies ModelName[];

/** The same model, in the mode that lets it look but not change anything. */
export function reviewProfileFor(name: ModelName): Profile {
  if (!REVIEW_MODELS.some((known) => known === name)) throw new Error(`${name} can't be kept from editing, so it can't review.`);
  const profile = profileFor(name, "");
  return { ...profile, mode: profile.agent === "codex" ? "read-only" : "default" };
}

/** The newest offered model that matches. A name without a version is the agent's own "latest". */
export function newest(offered: string[], pattern: RegExp): string | undefined {
  const version = (id: string) => pattern.exec(id)?.[1]?.split(".").map(Number) ?? [Infinity];
  return offered
    .filter((id) => pattern.test(id))
    .sort((a, b) => {
      const [x, y] = [version(a), version(b)];
      for (let n = 0; n < Math.max(x.length, y.length); n++) {
        const [left = 0, right = 0] = [x[n], y[n]];
        if (left !== right) return right > left ? 1 : -1;
      }
      return 0;
    })[0];
}
