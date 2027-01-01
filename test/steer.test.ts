import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { setUp, until } from "./helpers.ts";

/** Finished work in the first thread, with a review of it that runs until it is told something. */
async function reviewing({ chat, dir }: Awaited<ReturnType<typeof setUp>>) {
  await chat.command("task", { project: "demo", prompt: "WRITE a.txt\nREVIEW PAUSE" });
  await chat.choose(1, "Review");
  await until(() => chat.said().includes("is reviewing this"), "the review");
  // Nothing in Discord shows what a reviewer does, and what you say before it listens is lost.
  await until(() => readdirSync(join(dir, "worktrees"), { recursive: true }).some((name) => String(name).endsWith(".listening")), "the reviewer to listen");
}

describe("steering", { concurrency: 4 }, () => {
  it("stops a review when you write that, instead of queueing it for the author", async (t) => {
    for (const words of ["Stop the review", "Nope stop the review on priority now!!!!", "! stop"]) {
      const env = await setUp(t);
      const { chat } = env;
      await reviewing(env);
      await chat.reply("thread-1", words);
      await until(() => chat.said().includes("⏹️"), `the review to stop after "${words}"`);
      assert.doesNotMatch(chat.said(), /Queued, with/);
    }
  });

  it("passes an urgent message to the reviewer, and queues any other for the author", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    await reviewing(env);
    await chat.reply("thread-1", "SAY later");
    await until(() => chat.said().includes("To reach the reviewer now"), "the hint");
    assert.match(chat.said(), /Queued, with 1 task ahead/);
    await chat.reply("thread-1", "! only the login page");
    await until(() => chat.said().includes("Heard: only the login page"), "the reviewer");
    assert.match(chat.said(), /The reviewer sees it after its current step/);
    await until(() => chat.said().includes("✅ later"), "the author's turn");
  });

  it("does the same with /steer, and shows what you said", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    await reviewing(env);
    assert.match(await chat.command("steer", { message: "be brief" }), /in a task's thread/);
    await chat.command("steer", { message: "be brief" }, { channelId: "thread-1" });
    await until(() => chat.said().includes("Heard: be brief"), "the reviewer");
    assert.match(chat.said(), /💬 be brief/);
  });

  it("interrupts an agent that can't take messages while it works", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SLEEP 97701", model: "opencode" });
    await until(() => chat.status().includes("**Now** · sleep"), "the agent to work");
    await chat.reply("thread-1", "SAY second");
    await until(() => chat.said().includes("can't take messages"), "the note");
    await chat.reply("thread-1", "!WRITE urgent.txt");
    await until(() => chat.said().includes("✅"), "the result");
    assert.match(chat.said(), /Interrupted the agent[^]*urgent\.txt[^]*second[^]*1 commit/);
  });

  it("moves urgent work to the front of the queue", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.status().includes("**Now** · waiting"), "the first task");
    await chat.command("task", { project: "demo", prompt: "SAY two" });
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.said(3).includes("2 tasks ahead"), "the queue");
    await chat.reply("thread-3", "! SAY extra");
    await until(() => chat.said(3).includes("front of the queue"), "the new place");
    await chat.reply("thread-1", "go on");
    await until(() => chat.status(3).includes("**Now** · waiting"), "the urgent task");
    assert.match(chat.status(2), /^⏳/);
    await chat.reply("thread-3", "go on");
    await until(() => chat.said(2).includes("✅ two"), "the other task");
  });

  it("stops a running task, but not over a message that only mentions it", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "PAUSE\nSLEEP 97702" });
    await until(() => chat.status().includes("**Now** · waiting"), "the agent to work");
    await chat.reply("thread-1", "Stop the server when the page closes");
    await until(() => chat.status().includes("**Now** · sleep"), "the agent to go on");
    await chat.reply("thread-1", "stop!");
    await until(() => chat.said().includes("⏹️ Stopped at your request"), "the task to stop");
    await chat.reply("thread-1", "stop");
    await until(() => chat.said().includes("Nothing is running here"), "the answer");
  });
});
