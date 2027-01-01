import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Helpers } from "../src/agents/helpers.ts";
import { setUp, until } from "./helpers.ts";

/** Counts as quiet after half a second. */
const start = (t: Parameters<typeof setUp>[0]) => setUp(t, { quietMinutes: 0.5 / 60 }, undefined, {}, { limits: { everyMs: 50, marginMs: 0 } });
const helped = (dir: string) => readdirSync(join(dir, "worktrees/demo")).some((name) => name.endsWith(".helped") && existsSync(join(dir, "worktrees/demo", name)));

describe("an agent's own subagents", { concurrency: 4 }, () => {
  it("are waited for with Codex, which ends its turn without them", async (t) => {
    const { chat, dir } = await start(t);
    await chat.command("task", { project: "demo", prompt: "HELP 2\nSAY too early", model: "sol" });
    await until(() => chat.status().includes("🧩 Scout: looking at part"), () => chat.status());
    assert.ok(!chat.said().includes("✅"));
    await until(() => chat.said().includes("✅"), "the answer");
    assert.ok(helped(dir));
    assert.match(chat.said(), /✅ Helped: true/);
    assert.doesNotMatch(chat.said(), /too early|helper talk/);
    assert.ok(!chat.cards.some(({ text }) => text.includes("No sign of life")));
  });

  it("show with Claude, which waits for them itself, and stay out of its answer", async (t) => {
    const { chat, dir } = await start(t);
    await chat.command("task", { project: "demo", prompt: "HELP 2\nSAY my answer", model: "opus" });
    await until(() => chat.status().includes("🧩 Subagent: looking at part"), () => chat.status());
    await until(() => chat.said().includes("✅"), "the answer");
    assert.ok(helped(dir));
    assert.match(chat.said(), /✅ my answer\n\nThey are done\./);
    assert.doesNotMatch(chat.said(), /helper talk|Helped/);
    assert.ok(!chat.cards.some(({ text }) => text.includes("No sign of life")));
  });

  it("don't keep a task from being stopped", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "HELP 60", model: "sol" });
    await until(() => chat.status().includes("🧩 Scout"), () => chat.status());
    await chat.reply("thread-1", "stop");
    await until(() => chat.said().includes("⏹️ Stopped at your request"), () => chat.said());
  });
});

it("knows whose update it is, and which subagents still run", async () => {
  const helpers = new Helpers();
  const read = (sessionId: string, update: object) => helpers.read({ sessionId, update } as unknown as Parameters<Helpers["read"]>[0], "root");
  const state = (id: string, state: string | null, parent = "root") => read(parent, { sessionUpdate: "subagent_update", sessionId: id, state: state && { state } });
  const step = { sessionUpdate: "tool_call", toolCallId: "1", title: "ls" };
  assert.equal(read("root", step), undefined);
  assert.deepEqual(read("root", { ...step, _meta: { claudeCode: { parentToolUseId: "x" } } }), {});
  read("root", { sessionUpdate: "subagent_update", sessionId: "a", title: "Scout" });
  assert.equal(helpers.running, 0); // Only announced so far.
  assert.equal(read("a", step)?.title, "Scout");
  state("a", "running");
  state("b", "running", "a"); // Started by the other one.
  let done = false;
  const waiting = helpers.done().then(() => (done = true));
  state("a", "idle");
  await Promise.resolve();
  assert.deepEqual([helpers.running, done], [1, false]);
  state("b", "unknown"); // It can't be followed any more.
  await waiting;
  assert.equal(helpers.running, 0);
});
