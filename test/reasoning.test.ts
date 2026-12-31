import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reasoningIn } from "../src/hub/hub.ts";
import { setUp, until, type FakeChat } from "./helpers.ts";

const runsAt = (chat: FakeChat, level: string) => until(() => chat.status().includes("✅") && new RegExp(`\\*\\*Model\\*\\* · .*, ${level}`).test(chat.status()), `a run at ${level}`);

describe("changing the reasoning of a task", { concurrency: 4 }, () => {
  it("recognizes a request for nothing else", () => {
    for (const [text, level, model] of [
      ["For this session set the sol reasoning to high", "high", "sol"],
      ["set reasoning to low", "low"],
      ["Could you switch your reasoning effort to High, please?", "high"],
      ["raise Sol’s thinking for this thread to **high**", "high", "sol"],
      ["use high reasoning from now on", "high"],
      ["ok, change to medium reasoning", "medium"],
    ] as const) {
      assert.deepEqual(reasoningIn(text), { level, ...(model ? { model } : {}) }, text);
    }
    for (const text of [
      "set the reasoning to high and fix the login page",
      "set the reasoning field to high",
      "set the default reasoning to high in the config",
      "why is the reasoning high?",
      "don't set the reasoning to high",
      "set the volume to high",
    ]) {
      assert.equal(reasoningIn(text), undefined, text);
    }
  });

  it("goes on in the same session with the new level, without starting a run by itself", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SAY one", model: "sol" });
    await runsAt(chat, "medium");
    await chat.reply("thread-1", "For this session set the sol reasoning to high");
    await until(() => chat.said().includes("Reasoning is set to high. The agent uses it from your next message on."), "the answer");
    assert.doesNotMatch(chat.said(), /Queued/);
    await chat.reply("thread-1", "SAY two");
    await until(() => chat.said().includes("✅ two"), "the next answer");
    await runsAt(chat, "high");
    await chat.reply("thread-1", "SAY three");
    await until(() => chat.said().includes("✅ three"), "the answer after that");
    await runsAt(chat, "high");
  });

  it("leaves a running agent as it is until it is done", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.status().includes("**Now** · waiting"), "the agent to work");
    assert.match(await chat.command("mode", { reasoning: "high" }), /in a task's thread/);
    await chat.command("mode", { reasoning: "high" }, { channelId: "thread-1" });
    await until(() => chat.said().includes("finishes its current work as it is"), "the answer");
    await chat.reply("thread-1", "go on");
    await runsAt(chat, "medium");
    await chat.reply("thread-1", "SAY two");
    await until(() => chat.said().includes("✅ two"), "the next answer");
    await runsAt(chat, "high");
  });

  it("applies to a task that is still queued", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.status().includes("**Now** · waiting"), "the first task");
    await chat.command("task", { project: "demo", prompt: "SAY two" });
    await until(() => chat.said(2).includes("1 task ahead"), "the queue");
    await chat.reply("thread-2", "use high reasoning");
    await until(() => chat.said(2).includes("uses it when this task starts"), "the answer");
    await chat.reply("thread-1", "go on");
    await until(() => chat.said(2).includes("✅ two"), "the second task");
    await until(() => /\*\*Model\*\* · .*, high/.test(chat.status(2)), "the level it ran at");
  });

  it("changes nothing if you name another model", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SAY one" });
    await runsAt(chat, "medium");
    await chat.reply("thread-1", "set the sol reasoning to high");
    await until(() => chat.said().includes("This thread runs on opus, not sol"), "the answer");
    assert.doesNotMatch(chat.said(), /Reasoning is set/);
  });
});
