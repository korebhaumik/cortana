import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { antigravityPlan, claudePlan, codexPlan, readUsage } from "../src/agents/usage.ts";
import { FAKE_AGENTS, setUp, until, type FakeChat } from "./helpers.ts";

const RESET = "2026-12-30T12:10:00+00:00";
const AT = Date.parse(RESET);

const CLAUDE = {
  subscription_type: "pro",
  rate_limits: {
    limits: [
      { kind: "session", group: "session", percent: 47, resets_at: RESET, scope: null },
      { kind: "weekly_scoped", group: "weekly", percent: 24, resets_at: null, scope: { model: { display_name: "Opus" } } },
    ],
  },
};
const CODEX = {
  rateLimits: { limitName: null, planType: "plus", primary: { usedPercent: 3, windowDurationMins: 300, resetsAt: AT / 1000 }, secondary: { usedPercent: 9, windowDurationMins: 10080, resetsAt: null } },
  rateLimitsByLimitId: null,
};
const ANTIGRAVITY = {
  command: { data: { groups: [{ name: "Gemini Models", buckets: [{ name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.98302585, reset_time: RESET }, { name: "Unknown", window: "5h" }] }] } },
};

describe("reading an agent's usage", () => {
  it("understands what each agent reports", () => {
    assert.deepEqual(claudePlan(CLAUDE), { plan: "pro", limits: [{ name: "5 hours", used: 47, resets: AT }, { name: "Week, Opus", used: 24 }] });
    assert.deepEqual(claudePlan({ subscription_type: null, rate_limits: null }), { limits: [] }); // An API key has no plan.
    assert.deepEqual(codexPlan(CODEX), { plan: "plus", limits: [{ name: "5 hours", used: 3, resets: AT }, { name: "Week", used: 9 }] });
    const spark = { ...CODEX.rateLimits, limitName: "Spark", secondary: null };
    assert.deepEqual(codexPlan({ ...CODEX, rateLimitsByLimitId: { spark } }).limits, [{ name: "5 hours, Spark", used: 3, resets: AT }]);
    // It says what is left, and leaves out what it doesn't know.
    assert.deepEqual(antigravityPlan(ANTIGRAVITY), { limits: [{ name: "Week", used: 2, resets: AT }] });
  });

  it("asks the installed programs, and says when that fails", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cortana-usage-"));
    const { PATH } = process.env;
    t.after(() => {
      process.env.PATH = PATH;
      rmSync(dir, { recursive: true });
    });
    process.env.PATH = `${dir}:/bin:/usr/bin`;
    const program = (name: string, script: string) => {
      writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
      chmodSync(join(dir, name), 0o755);
    };
    const say = (message: object) => `echo '${JSON.stringify(message)}'`;
    const log: string[] = [];
    const read = (id: Parameters<typeof readUsage>[0]) => readUsage(id, (line) => log.push(line));

    assert.deepEqual(await read("codex"), { id: "codex", limits: [], problem: "not installed" });
    // Like the real ones, these stay open after they have answered.
    program("claude", `read ask\necho starting\n${say({ type: "control_response", response: { request_id: "usage", response: CLAUDE } })}\nexec sleep 60`);
    program("codex", `read a; read b; read c\n${say({ id: 1, result: {} })}\n${say({ id: 2, result: CODEX })}\nexec sleep 60`);
    program("agy", say(ANTIGRAVITY));
    assert.equal((await read("claude")).limits[0]!.used, 47);
    assert.equal((await read("codex")).limits[0]!.used, 3);
    assert.equal((await read("antigravity")).limits[0]!.used, 2);
    assert.deepEqual(log, []);

    program("codex", `${say({ id: 2, error: { code: 1, message: "authentication required" } })}\nexec sleep 60`);
    assert.match((await read("codex")).problem!, /couldn't read its limits/);
    program("claude", `${say({ type: "control_response", response: { request_id: "usage", subtype: "error", error: "not supported" } })}\nexec sleep 60`);
    assert.match((await read("claude")).problem!, /couldn't read its limits/);
    program("claude", "exit 3");
    assert.match((await read("claude")).problem!, /couldn't read its limits/);
    program("agy", say({ command: { data: { groups: [] } } }));
    assert.match((await read("antigravity")).problem!, /no plan limits/);
    assert.match(log.join("\n"), /codex: authentication required\n.*claude: not supported\n.*claude: it ended without an answer \(3\)/);
  });
});

async function shows(chat: FakeChat, command: string, text: string): Promise<void> {
  let shown = "";
  await until(() => (void chat.command(command).then((answer) => (shown = answer)), shown.includes(text)), `${text} in /${command}`);
}

describe("/usage", { concurrency: 4 }, () => {
  const usage = async (id: string) => ({ id, plan: "pro", limits: [{ name: "5 hours", used: 47, resets: AT }] });

  it("shows each Mac's limits, to you and to Cortana", async (t) => {
    const options = {};
    const env = await setUp(t, {}, undefined, options, {
      usage,
      check: async (id) => ({ id, ready: id !== "codex", detail: id === "codex" ? "not signed in" : "signed in" }),
    });
    const { chat } = env;
    await shows(chat, "agents", "codex"); // Its checks are in.
    const mini = env.secondMac();
    await mini.add({ agents: FAKE_AGENTS, usage: async (id) => ({ id, limits: [], problem: "not installed" }) });
    const shown = await chat.command("usage");
    assert.match(shown, new RegExp(`^📊 \\*\\*Plan usage\\*\\*\n🖥️ \\*\\*air\\*\\*\n\\*\\*Claude\\*\\* · pro\n\`▰▰▰▰▰▱▱▱▱▱  47%\` 5 hours\n-# Resets <t:${AT / 1000}:R>\n\\*\\*Codex\\*\\* · not signed in\n\\*\\*Antigravity\\*\\* · pro`));
    assert.match(shown, /\*\*mini\*\*\n/);
    assert.match(await chat.command("usage", {}, { userId: "stranger" }), /belongs to someone else/);

    const { port } = env.hub;
    await env.hub.close();
    Object.assign(options, { brain: { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS } });
    env.hub = await env.startHub(port);
    await shows(chat, "status", "air");
    const before = chat.posts.length;
    await chat.reply("main", "TOOL plan_usage {}");
    await until(() => chat.posts.length > before, "Cortana's answer");
    assert.match(chat.posts.slice(before).join("\n"), /5 hours: 47% used/);
  });

  it("doesn't wait forever for a Mac that stays silent or drops off", async (t) => {
    const silent = () => new Promise<never>(() => {});
    const { chat } = await setUp(t, {}, undefined, { usageMs: 100 }, { usage: silent });
    assert.match(await chat.command("usage"), /Plan usage on air\*\*\nDidn't answer/);

    const other = await setUp(t, {}, undefined, {}, { usage: silent });
    const asking = other.chat.command("usage");
    await other.worker.close();
    assert.match(await asking, /Didn't answer/);
    assert.match(await other.chat.command("usage"), /No worker is connected/);
  });
});
