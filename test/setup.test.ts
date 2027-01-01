import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { connected, disconnected, setUp, until } from "./helpers.ts";

describe("a project's setup command", { concurrency: 4 }, () => {
  const start = (t: Parameters<typeof setUp>[0], setup: string) =>
    setUp(t).then(async (env) => {
      await env.worker.close();
      await disconnected(env.chat);
      env.worker = env.startWorker({ config: { name: "air", maxTasks: 1, workOnBattery: false, taskMinutes: 1, quietMinutes: 10, opencodeModel: "free/model", projects: { demo: { path: env.repo, setup } } } });
      await connected(env.chat);
      return env;
    });

  it("runs once in the new worktree, without provider keys", async (t) => {
    process.env.ANTHROPIC_API_KEY = "not-for-setup";
    t.after(() => void delete process.env.ANTHROPIC_API_KEY);
    const { chat, dir, repo } = await start(t, 'echo "ran $ANTHROPIC_API_KEY" >> "$PWD.setup"');
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt" });
    await until(() => chat.said().includes("✅"), "the task");
    await chat.reply("thread-1", "WRITE b.txt");
    await until(() => chat.said().includes("Wrote b.txt"), "the reply");
    const trees = join(dir, "worktrees/demo");
    const note = readdirSync(trees).find((name) => name.endsWith(".setup"))!;
    assert.equal(execFileSync("cat", [join(trees, note)], { encoding: "utf8" }), "ran \n");
    assert.deepEqual(readdirSync(repo).filter((name) => name !== ".git"), ["README.md"]);
    assert.doesNotMatch(chat.said(), /setup command/);
  });

  it("starts the agent anyway when it fails, and hides keys", async (t) => {
    const { chat } = await start(t, "echo sk-abcdefghijklmnopqrstuvwx; echo no network >&2; exit 7");
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt" });
    await until(() => chat.said().includes("✅"), "the task");
    assert.match(chat.said(), /⚠️ The project's setup command, `[^`]*`, ended with 7, so the agent starts without it\.\n```\n\[hidden\]\nno network\n```/);
    assert.doesNotMatch(chat.said(), /sk-abc/);
  });

  it("stops with the task", async (t) => {
    const { chat } = await start(t, "sleep 97541; true");
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt" });
    await until(() => chat.status().includes("Setting up: `sleep 97541; true`"), () => chat.status());
    await chat.command("stop", {}, { channelId: "thread-1" });
    await until(() => chat.said().includes("⏹️ Stopped at your request"), "the stop");
    assert.throws(() => execFileSync("pgrep", ["-f", "sleep 97541"]));
    assert.doesNotMatch(chat.said(), /Wrote/);
  });
});
