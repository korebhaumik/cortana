import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setUp, until, type FakeChat } from "./helpers.ts";

const ASK = `ASK ${JSON.stringify({ question_0: { type: "string", title: "Color", oneOf: [{ const: "Red", title: "Red" }] } })}`;

/** Whether it still shows up in a thread, over a few rounds. */
async function typesOn(chat: FakeChat, threadId = "thread-1") {
  await new Promise((resolve) => setTimeout(resolve, 100)); // One may just be on its way.
  chat.typed = [];
  await new Promise((resolve) => setTimeout(resolve, 300));
  return chat.typed.includes(threadId);
}

describe("typing in a task's thread", { concurrency: 4 }, () => {
  it("shows as soon as an agent starts, without waiting for the next round", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.typed.includes("thread-1"), "typing", 5000);
    assert.ok(!chat.typed.includes("main"));
  });

  it("goes on while the agent works, and ends with the task", async (t) => {
    const { chat } = await setUp(t, {}, undefined, { typingEveryMs: 20 });
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.working(), "the agent to work");
    assert.ok(await typesOn(chat));
    await chat.command("task", { project: "demo", prompt: "SAY two" });
    await until(() => chat.said(2).includes("Queued"), "the queue");
    assert.ok(!(await typesOn(chat, "thread-2")));
    await chat.reply("thread-1", "go on");
    await until(() => chat.said().includes("✅") && chat.said(2).includes("✅"), "the results");
    assert.ok(!(await typesOn(chat)));
  });

  it("stops while a question waits for you", async (t) => {
    const { chat } = await setUp(t, {}, undefined, { typingEveryMs: 20 });
    await chat.command("task", { project: "demo", prompt: `${ASK}\nPAUSE` });
    await until(() => chat.cards.length > 0, "the question");
    assert.ok(!(await typesOn(chat)));
    await chat.choose(1, "Red");
    await until(() => chat.typed.includes("thread-1"), "typing again");
  });

  it("stops while the Mac is away", async (t) => {
    const env = await setUp(t, {}, undefined, { typingEveryMs: 20 });
    await env.chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => env.chat.working(), "the agent to work");
    await env.worker.close();
    assert.ok(!(await typesOn(env.chat)));
  });
});
