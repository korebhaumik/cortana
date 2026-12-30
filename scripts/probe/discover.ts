import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { AGENTS } from "../../src/agents/commands.ts";
import { withAgent, withTimeout } from "./client.ts";

/** Opens a session on every agent without prompting, and saves what each advertises. */
const root = process.argv[2];
if (!root) throw new Error("usage: node scripts/probe/discover.ts <scratch-dir>");

await Promise.all(
  Object.values(AGENTS).map(async (agent) => {
    const cwd = join(root, agent.id);
    await mkdir(cwd, { recursive: true });
    const started = performance.now();
    try {
      const found = await withTimeout(
        withAgent(agent, cwd, () => false, async ({ ctx, init }) => {
          const session = await ctx.request(acp.methods.agent.session.new, { cwd, mcpServers: [] });
          return { init, session };
        }),
        50_000,
        agent.id,
      );
      await writeFile(join(root, `${agent.id}.json`), JSON.stringify(found, null, 2));
      console.log(`${agent.id}: ok in ${((performance.now() - started) / 1000).toFixed(1)}s`);
    } catch (error) {
      console.log(`${agent.id}: FAILED ${error instanceof Error ? error.message : JSON.stringify(error)}`);
    }
  }),
);
process.exit(0);
