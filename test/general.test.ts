import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import { readCall } from "../src/hub/discord.ts";
import type { HubOptions } from "../src/hub/hub.ts";
import { connected, FAKE_AGENTS, OWNER, setUp, until, type FakeChat } from "./helpers.ts";

/** A hub that also listens in the general channel. */
async function withGeneral(t: Parameters<typeof setUp>[0]) {
  const options: Partial<HubOptions> = { owner: { ...OWNER, generalChannelId: "general" }, scheduleEveryMs: 50 };
  const env = await setUp(t, {}, undefined, options);
  const port = env.hub.port;
  await env.hub.close();
  options.brain = { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS };
  env.hub = await env.startHub(port);
  await connected(env.chat);
  return env;
}

async function call(chat: FakeChat, text: string, channel = "general"): Promise<string> {
  const before = chat.posts.length;
  await chat.reply(channel, text, { called: channel === "general" });
  await until(() => chat.posts.length > before, () => `an answer to: ${text}`);
  return chat.posts.slice(before).join("\n");
}

const task = (more: object = {}) =>
  `TOOL start_task ${JSON.stringify({ project: "demo", title: "Fix login", prompt: "WRITE a.txt", kind: "light", model: "haiku", reasoning: "medium", ...more })}`;

it("answers in the general channel only when you mention it", async (t) => {
  const { chat } = await withGeneral(t);
  await chat.reply("general", "SAY not for you");
  await chat.reply("general", "SAY stranger", { called: true, userId: "stranger" });
  await chat.reply("elsewhere", "SAY elsewhere", { called: true });
  chat.typed = [];
  assert.equal(await call(chat, "SAY hello"), "hello");
  assert.ok(chat.typed.includes("general") && !chat.typed.includes("main"));
  assert.equal(await call(chat, "SAY as always", "main"), "as always");
  assert.deepEqual(chat.posts, ["hello", "as always"]);
  assert.deepEqual(chat.postedIn, ["general", "main"]);
  assert.match(await chat.command("status", {}, { channelId: "general" }), /Use this in Cortana's channel/);
});

it("keeps a task from the general channel there, and its thread needs no mention", async (t) => {
  const { chat } = await withGeneral(t);
  await call(chat, task());
  await until(() => chat.status().startsWith("✅"), "the task to finish");
  assert.equal(chat.parents.get("status-1"), "general"); // Also for the edits after it opened.
  await chat.reply("thread-1", "WRITE b.txt");
  await until(() => chat.said().includes("Wrote b.txt"), "the follow-up");

  const id = /`(\w{6})`/.exec(chat.status())![1]!;
  await until(() => chat.status().startsWith("✅"), "the end");
  await call(chat, task({ title: "Next", after: id }));
  await until(() => chat.threads.size === 2, "the next task");
  assert.equal(chat.parents.get("status-2"), "general");

  await call(chat, task({ title: "In the main one" }), "main");
  assert.equal(chat.parents.get("status-3"), "main");
});

it("remembers the channel for work that waits", async (t) => {
  const { chat } = await withGeneral(t);
  await call(chat, task({ title: "Slow", prompt: "SLEEP 97611" }));
  await until(() => chat.working(), "the first task to run");
  const id = /`(\w{6})`/.exec(chat.status())![1]!;
  assert.match(await call(chat, task({ title: "Later", after: id })), /Waiting/);
  assert.match(await call(chat, `TOOL follow_up ${JSON.stringify({ after: id, title: "Say so", text: "SAY it is done" })}`), /Waiting/);
  const before = chat.posts.length;
  await chat.command("stop", { task: id });
  await until(() => chat.status().startsWith("⏹️"), "the stop");
  await chat.reply("thread-1", "SAY finished");
  await until(() => chat.threads.size === 2 && chat.posts.length > before, () => chat.posts.join("\n"));
  assert.equal(chat.parents.get("status-2"), "general");
  assert.ok(chat.postedIn.every((channel) => channel === "general"), chat.postedIn.join());
});

it("tells a mention from a reply", () => {
  assert.deepEqual(readCall("<@1> fix it", "1"), { text: "@Cortana fix it", called: true });
  assert.deepEqual(readCall("hey <@!1>", "1"), { text: "hey @Cortana", called: true });
  assert.deepEqual(readCall("<@&2> hi", "1", "2"), { text: "@Cortana hi", called: true });
  assert.equal(readCall("cortana, <@3> and <@&4>", "1", "2").called, false);
});
