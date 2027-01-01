import type * as acp from "@agentclientprotocol/sdk";
import { z } from "zod";

/** An agent's own subagent, as far as it says who that is. */
export interface Helper {
  title?: string | undefined;
}

/** The SDK's stable types don't have this message yet, but it passes it on. */
const subagentUpdate = z.object({
  sessionUpdate: z.literal("subagent_update"),
  sessionId: z.string(),
  title: z.string().nullish(),
  state: z.object({ state: z.string() }).nullish(),
});

/**
 * Keeps track of the subagents of one session. Codex reports each as a session of its own. Claude's
 * adapter only marks their steps, and doesn't end a turn while they work.
 */
export class Helpers {
  readonly #titles = new Map<string, string | undefined>();
  readonly #running = new Set<string>();
  #waiting: (() => void)[] = [];

  get running(): number {
    return this.#running.size;
  }

  /** Whose update this is, or undefined if it is the agent's own. */
  read({ sessionId, update }: acp.SessionNotification, root: string): Helper | undefined {
    const { data: news } = subagentUpdate.safeParse(update);
    if (news) {
      if (news.title !== undefined) this.#titles.set(news.sessionId, news.title ?? undefined);
      if (news.state?.state === "running" || news.state?.state === "requires_action") this.#running.add(news.sessionId);
      else if (news.state !== undefined) this.#running.delete(news.sessionId);
      if (!this.#running.size) this.release();
      return { title: this.#titles.get(news.sessionId) };
    }
    if (sessionId !== root) return { title: this.#titles.get(sessionId) };
    return (update._meta?.claudeCode as { parentToolUseId?: unknown } | undefined)?.parentToolUseId ? {} : undefined;
  }

  /** Resolves once none is running any more. */
  async done(): Promise<void> {
    if (this.#running.size) await new Promise<void>((resolve) => this.#waiting.push(resolve));
  }

  /** Ends the waiting, for example because you stopped the task. */
  release(): void {
    for (const resolve of this.#waiting.splice(0)) resolve();
  }
}
