import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { connected, disconnected, setUp, until } from "./helpers.ts";

const running = (command: string) => {
  try {
    return execFileSync("pgrep", ["-f", command], { encoding: "utf8" }).trim() !== "";
  } catch {
    return false;
  }
};
const finished = /✅|❌|⏹️|⚠️ The/;

describe("tasks", { concurrency: 4 }, () => {
  it("turns /task into a branch with the change", async (t) => {
    const { chat, git, repo } = await setUp(t);
    const reply = await chat.command("task", { project: "demo", prompt: "Add the greeting page\nWRITE hello.txt" });
    assert.match(reply, /Started `[0-9a-f]{6}` on air in <#thread-1>/);
    await until(() => finished.test(chat.said()), "the result");
    assert.match(chat.said(), /✅ Wrote hello\.txt\./);
    assert.match(chat.said(), /-# feat\/add-greeting-page-write-hello · 1 commit · 1 file changed/);
    assert.equal(git("show", "feat/add-greeting-page-write-hello:hello.txt"), "new");
    await until(() => chat.status().startsWith("✅"), "the status post");
    // The user's own checkout is untouched.
    assert.equal(git("branch", "--show-current"), "main");
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(existsSync(join(repo, "hello.txt")), false);
  });

  it("ignores everyone but the owner, and other servers and channels", async (t) => {
    const { chat, git } = await setUp(t);
    const task = { project: "demo", prompt: "WRITE bad.txt" };
    assert.match(await chat.command("task", task, { userId: "stranger" }), /belongs to someone else/);
    assert.match(await chat.command("task", task, { guildId: "other" }), /belongs to someone else/);
    assert.match(await chat.command("task", task, { guildId: null }), /belongs to someone else/);
    assert.match(await chat.command("task", task, { channelId: "random" }), /Cortana's channel/);
    assert.equal(chat.threads.size, 0);

    await chat.command("task", { project: "demo", prompt: "SAY ready" });
    await until(() => finished.test(chat.said()), "the owner's task");
    await chat.reply("thread-1", "WRITE bad.txt", { userId: "stranger" });
    await chat.reply("thread-1", "WRITE good.txt");
    await until(() => chat.said().includes("Wrote good.txt"), "the owner's reply");
    assert.equal(git("log", "--all", "--oneline", "--", "bad.txt"), "");
  });

  it("stops the agent and the command it is running", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SLEEP 97531" });
    await until(() => running("sleep 97531"), "the command to start");
    assert.match(await chat.command("stop", {}, { channelId: "thread-1" }), /Stopping/);
    await until(() => finished.test(chat.said()), "the stop");
    assert.match(chat.said(), /⏹️ Stopped at your request/);
    assert.equal(running("sleep 97531"), false);
    assert.match(await chat.command("stop", {}, { channelId: "thread-1" }), /isn't running/);
  });

  it("finds a task by its ID in capitals", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SLEEP 97613" });
    await until(() => chat.working(), "the task");
    const id = /-# `(\w{6})`/.exec(chat.status())![1]!;
    assert.match(await chat.command("stop", { task: ` ${id.toUpperCase()} ` }), new RegExp(`Stopping \`${id}\``));
    await until(() => chat.said().includes("⏹️"), "the stop");
  });

  it("stops a command the agent left in its own process group", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "HIDE 97535" });
    await until(() => running("sleep 97535"), "the command to start");
    await chat.command("stop", {}, { channelId: "thread-1" });
    await until(() => finished.test(chat.said()), "the stop");
    assert.equal(running("sleep 97535"), false);
  });

  it("continues the same branch and conversation when you reply later", async (t) => {
    const { chat, git, dir } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "WRITE one.txt" });
    await until(() => finished.test(chat.said()), "the first result");
    await chat.reply("thread-1", "WRITE two.txt");
    await until(() => chat.said().includes("2 commits · 2 files"), "the second result");
    assert.equal(git("branch", "--list", "feat/*").split("\n").length, 1);
    const folder = join(dir, "worktrees/demo");
    const note = readdirSync(folder).find((name) => name.endsWith(".resumed"))!;
    assert.equal(readFileSync(join(folder, note), "utf8"), "fake-session\n");
  });

  it("passes a reply to an agent that is still working", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.status().includes("**Now** · waiting"), "the agent to wait");
    await chat.reply("thread-1", "use blue");
    await until(() => chat.said().includes("Heard: use blue"), "the reply to arrive");
  });

  it("asks once for a commit when the agent leaves changes behind", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "MESS loose.txt" });
    await until(() => finished.test(chat.said()), "the result");
    assert.match(chat.said(), /1 commit · 1 file changed/);
    assert.doesNotMatch(chat.said(), /uncommitted/);
  });

  it("reports a crash, and refuses work it can't do", async (t) => {
    const { chat } = await setUp(t);
    assert.match(await chat.command("task", { project: "nope", prompt: "x" }), /air has no project called "nope"/);
    await chat.command("task", { project: "demo", prompt: "CRASH" });
    await until(() => finished.test(chat.said()), "the failure");
    assert.match(chat.said(), /❌ claude exited \(3\)/);
  });

  it("runs each model on its own agent, at the newest version", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SAY hi", model: "sol", reasoning: "high" });
    await until(() => chat.status().startsWith("✅"), "codex");
    assert.match(chat.status(), /gpt-6\.10-sol, high/);
    // This agent has no "high", which has to be said rather than hidden.
    await chat.command("task", { project: "demo", prompt: "SAY hi", model: "opencode", reasoning: "high" });
    await until(() => chat.status(2).startsWith("✅"), "opencode");
    assert.match(chat.status(2), /free\/model, default/);
    assert.match(chat.said(2), /free\/model has no high reasoning, so it is using default/);
    await chat.command("task", { project: "demo", prompt: "SAY hi", model: "helium" });
    await until(() => finished.test(chat.said(3)), "antigravity");
    assert.match(chat.said(3), /❌ The agent doesn't offer the model/);
    assert.match(await chat.command("task", { project: "demo", prompt: "x", model: "gpt-2" }), /I don't know the model/);
  });

  it("holds a reply for an agent that can't take one mid-task", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SLEEP 1.5", model: "opencode" });
    await until(() => chat.status().includes("**Now** · sleep"), "the agent to work");
    await chat.reply("thread-1", "SAY got it");
    await until(() => finished.test(chat.said()), "the result");
    assert.match(chat.said(), /can't take messages while it works[\s\S]*✅ got it/);
  });

  it("says how to sign in when an agent isn't", async (t) => {
    const env = await setUp(t);
    await env.worker.close();
    await disconnected(env.chat);
    env.worker = env.startWorker({
      check: async (id) => ({ id, ready: id !== "claude", detail: id === "claude" ? "not signed in. Run: x" : "signed in" }),
    });
    const { chat } = env;
    await connected(chat);
    let shown = "";
    const ask = setInterval(async () => (shown = await chat.command("agents")), 20);
    t.after(() => clearInterval(ask));
    await until(() => /^🤖 \*\*Agents\*\*\n-# 1 needs you · 3 ready · air\n❌ \*\*Claude\*\* · not signed in\n-# Run this on that Mac:\n`claude auth login`\n✅ \*\*Codex\*\* · signed in/.test(shown), "the agent list");
    clearInterval(ask);
    assert.match(await chat.command("task", { project: "demo", prompt: "x" }), /air can't use claude: not signed in/);
    // Naming the host insists, in case you have just signed in.
    await chat.command("task", { project: "demo", prompt: "CRASH", host: "air" });
    await until(() => finished.test(chat.said()), "the failure");
    assert.match(chat.said(), /❌ claude is not signed in\. Run: x/);
  });

  it("queues tasks past the limit, and runs them in order", async (t) => {
    const { chat, git } = await setUp(t, { maxTasks: 2 });
    // Two start together and want the same branch name.
    const same = { project: "demo", prompt: "SLEEP 1" };
    assert.match(await chat.command("task", same), /^Started/);
    assert.match(await chat.command("task", { ...same, model: "sol" }), /^Started/);
    assert.match(await chat.command("task", { project: "demo", prompt: "WRITE third.txt" }), /^Queued/);
    assert.match(await chat.command("task", { project: "demo", prompt: "WRITE fourth.txt" }), /^Queued/);
    await until(() => chat.said(4) !== "", "the queue notice");
    assert.match(chat.said(3), /Queued, with 2 tasks ahead/);
    assert.match(chat.said(4), /Queued, with 3 tasks ahead/);
    assert.match(chat.status(3), /^⏳[^]*\*\*Status\*\* · Queued/);
    await chat.reply("thread-3", "WRITE extra.txt");
    await chat.command("stop", {}, { channelId: "thread-4" });
    await until(() => chat.said(4).includes("⏹️ Stopped before it started"), "the queued task to stop");
    for (const n of [1, 2, 3]) await until(() => /✅/.test(chat.said(n)), `task ${n}`);
    assert.match(chat.said(3), /2 commits · 2 files changed/); // The reply was added to the task.
    assert.deepEqual(git("branch", "--list", "--format=%(refname:short)", "feat/sleep*").split("\n"), ["feat/sleep-1", "feat/sleep-1-2"]);
    assert.equal(git("log", "--all", "--oneline", "--", "fourth.txt"), "");
  });

  it("queues a reply to a finished task, and keeps the queue through a restart", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    await chat.command("task", { project: "demo", prompt: "WRITE one.txt" });
    await until(() => chat.said().includes("✅"), "the first task");
    await chat.command("task", { project: "demo", prompt: "SLEEP 97532" });
    await until(() => running("sleep 97532"), "the second task");
    await chat.reply("thread-1", "WRITE two.txt");
    await chat.command("task", { project: "demo", prompt: "WRITE three.txt" });
    await until(() => chat.said(3).includes("2 tasks ahead"), "the queue");
    assert.match(chat.status(), /^⏳[^]*\*\*Status\*\* · Queued/);
    await env.worker.close();
    env.worker = env.startWorker();
    await until(() => chat.said(3).includes("✅"), "the last task");
    assert.match(chat.said(), /2 commits · 2 files changed/);
    assert.match(chat.said(2), /⚠️ The worker shut down/);
  });

  it("ends a task at its time limit", async (t) => {
    const { chat } = await setUp(t, { taskMinutes: 0.02 });
    await chat.command("task", { project: "demo", prompt: "SLEEP 97533" });
    await until(() => finished.test(chat.said()), "the limit");
    assert.match(chat.said(), /❌ Reached the 0\.02 minute limit/);
    assert.equal(running("sleep 97533"), false);
  });

  it("keeps working while the hub is down, then reports once", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    await chat.command("task", { project: "demo", prompt: "SLEEP 1\nWRITE late.txt" });
    await until(() => chat.status().startsWith("⚙️"), "the task to run");
    const { port } = env.hub;
    await env.hub.close();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    assert.equal(chat.said(), "");
    env.hub = await env.startHub(port);
    await until(() => finished.test(chat.said()), "the stored result");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(chat.said().match(/Wrote late\.txt/g)?.length, 1);
  });

  it("marks a task interrupted when the worker restarts, and can continue it", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    await chat.command("task", { project: "demo", prompt: "SLEEP 97534" });
    await until(() => running("sleep 97534"), "the command to start");
    await env.worker.close();
    assert.equal(running("sleep 97534"), false);
    await disconnected(chat);
    env.worker = env.startWorker();
    await connected(chat);
    await until(() => chat.said().includes("⚠️ The worker shut down"), "the interruption");
    await chat.reply("thread-1", "WRITE after.txt");
    await until(() => chat.said().includes("Wrote after.txt"), "the task to continue");
  });

  it("shows and forgets what it remembers, only for you", async (t) => {
    const { chat, dir } = await setUp(t);
    assert.match(await chat.command("memory"), /haven't saved anything/);
    writeFileSync(join(dir, "memory.md"), "- The board means tackle\n- Use helium for docs\n");
    assert.match(await chat.command("memory"), /2 of 60[^]*1\. The board means tackle\n2\. Use helium/);
    assert.match(await chat.command("forget", { fact: "1" }, { userId: "stranger" }), /someone else/);
    assert.equal(await chat.command("forget", { fact: "board" }), "Forgot: The board means tackle");
    assert.doesNotMatch(await chat.command("memory"), /board/);
  });

  it("refuses a worker with the wrong key", async (t) => {
    const env = await setUp(t);
    await env.worker.close();
    const lines: string[] = [];
    env.worker = env.startWorker({ key: "x".repeat(64), log: (line) => lines.push(line) });
    await until(() => lines.some((line) => line.includes("doesn't accept this Mac")), "the refusal");
    assert.match(await env.chat.command("task", { project: "demo", prompt: "SAY hi" }), /No worker is connected/);
  });

  it("hides secrets and splits long answers", async (t) => {
    const { chat } = await setUp(t);
    // The key sits across the 2,000 character limit, where a careless cut would leave half of it.
    const secret = `sk-ant-${"a1B2".repeat(12)}`;
    await chat.command("task", { project: "demo", prompt: `SAY ${"x".repeat(1970)} ${secret} ${"y".repeat(1500)}` });
    await until(() => chat.said().includes("\n-# "), "the answer");
    const messages = chat.threads.get("thread-1")!;
    assert.ok(messages.length >= 2 && messages.every((message) => message.length <= 2000));
    assert.doesNotMatch(chat.said() + chat.status(), /sk-ant|a1B2/);
    assert.match(chat.said(), /\[hidden\]/);
  });
});
