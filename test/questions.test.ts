import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answerForm, fieldsOf, type Answer } from "../src/agents/questions.ts";
import { cable, connected, disconnected, setUp, until, type FakeChat } from "./helpers.ts";

const COLOURS = [{ const: "Red", title: "Red", description: "Warm" }, { const: "Blue", title: "Blue" }];
const COLOUR = { question_0: { type: "string", title: "Color", oneOf: COLOURS }, question_0_custom: { type: "string", title: "Other" } };
const ask = (fields: object = COLOUR) => `ASK ${JSON.stringify(fields)}`;
const card = (chat: FakeChat, n = 1) => chat.cards[n - 1];
const shown = (chat: FakeChat, n = 1) => until(() => !!card(chat, n), `card ${n}`);

describe("question cards", { concurrency: 7 }, () => {
  it("shows the options, pings you, and passes your choice on once", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: ask() });
    await shown(chat);
    assert.match(card(chat)!.text, /Which colour\?\n- \*\*Red\*\*: Warm\n- \*\*Blue\*\*/);
    assert.deepEqual(card(chat)!.buttons.map(({ label }) => label), ["Red", "Blue", "Other", "Dismiss"]);
    assert.deepEqual([card(chat)!.notify, card(chat)!.thread], [true, "thread-1"]);
    assert.match(chat.status(), /Needs your answer/);
    const red = card(chat)!.buttons[0]!.id;
    assert.match(await chat.choose(1, "Red", { userId: "stranger" }), /someone else/);
    assert.equal(await chat.choose(1, "Blue"), "Got it.");
    assert.match(await chat.press(1, red), /already closed/);
    await until(() => chat.said().includes('Got {"action":"accept","content":{"question_0":"Blue"}}'), "the answer");
    assert.match(card(chat)!.text, /\*\*Blue\*\*$/);
    assert.doesNotMatch(chat.status(), /Needs your answer/);
  });

  it("takes a typed answer, and a refusal to answer", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: ask() });
    assert.match(await chat.choose(1, "Other"), /Type your answer/);
    await chat.reply("thread-1", "a bit of both");
    await until(() => chat.said().includes('"content":{"question_0_custom":"a bit of both"}'), "the typed answer");
    await until(() => card(chat)!.buttons.length === 0, "the card to close");
    await chat.reply("thread-1", ask());
    await shown(chat, 2);
    await chat.choose(2, "Dismiss");
    await until(() => chat.said().includes('Got {"action":"decline"}'), "the refusal");
  });

  it("keeps the question through a hub restart, and the answer until the Mac is back", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    await chat.command("task", { project: "demo", prompt: ask() });
    await shown(chat);
    const port = env.hub.port;
    await env.hub.close();
    env.hub = await env.startHub(port);
    await connected(chat);
    await chat.choose(1, "Red");
    await until(() => chat.said().includes('"question_0":"Red"'), "the answer after a restart");
  });

  it("delivers an answer given while the Mac was away", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    const wire = await cable(env.hub.port);
    t.after(() => wire.close());
    await env.worker.close();
    await disconnected(chat);
    env.worker = env.startWorker({ hubUrl: wire.url });
    await connected(chat);
    await chat.command("task", { project: "demo", prompt: ask() });
    await shown(chat);
    wire.cut();
    await disconnected(chat);
    assert.match(await chat.choose(1, "Red"), /gets your answer when it's back/);
    wire.mend();
    await until(() => chat.said().includes('"question_0":"Red"'), "the late answer");
  });

  it("closes the question when the task stops, and doesn't count the wait as work", async (t) => {
    const { chat } = await setUp(t, { taskMinutes: 8 / 60 });
    await chat.command("task", { project: "demo", prompt: ask() });
    await shown(chat);
    await new Promise((resolve) => setTimeout(resolve, 8500)); // Longer than a task may work.
    assert.match(chat.status(), /Needs your answer/);
    await chat.command("stop", {}, { channelId: "thread-1" });
    await until(() => chat.said().includes("⏹️"), "the stop");
    await until(() => card(chat)!.buttons.length === 0, "the card to close");
  });

  it("goes on without an answer in the end", async (t) => {
    const { chat } = await setUp(t, {}, undefined, {}, { answerMs: 200 });
    await chat.command("task", { project: "demo", prompt: ask() });
    await until(() => chat.said().includes('Got {"action":"decline"}'), "the agent to go on");
    await until(() => /went on without/.test(card(chat)!.text), "the card to say so");
  });

  it("leaves Codex to ask in its last message", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: ask(), model: "sol" });
    await until(() => chat.said().includes('Got {"action":"decline"}'), "no card");
    assert.equal(chat.cards.length, 0);
  });
});

it("reads every agent's form", async () => {
  const fill = async (properties: object, message: string, ...answers: Answer[]) => {
    const asked: string[] = [];
    const request = { sessionId: "s", mode: "form" as const, message, requestedSchema: { type: "object" as const, properties } } as Parameters<typeof answerForm>[0];
    const reply = await answerForm(request, async ({ text, options, several }) => {
      asked.push(`${text} [${options.map(({ label }) => label).join("|")}]${several ? "+" : ""}`);
      return answers.shift();
    });
    return { asked, reply };
  };
  // As Antigravity and OpenCode really sent them.
  const antigravity = { q1: { title: "Red or blue?", oneOf: [{ const: "1", title: "red" }, { const: "2", title: "blue" }], type: "string" }, q1_other: { title: "Other", type: "string" } };
  assert.deepEqual(await fill(antigravity, "The agent has a question.", { option: 1 }), { asked: ["Red or blue? [red|blue]"], reply: { action: "accept", content: { q1: "2" } } });
  assert.deepEqual((await fill(antigravity, "The agent has a question.", { text: "BLUE" })).reply, { action: "accept", content: { q1: "2" } });
  const opencode = { q0: { title: "Color preference", description: "Red or blue?", oneOf: COLOURS, type: "string" }, q0_custom: { title: "Color preference (other)", type: "string" } };
  assert.deepEqual(await fill(opencode, "Questions", { text: "green" }), { asked: ["Red or blue? [Red|Blue]"], reply: { action: "accept", content: { q0_custom: "green" } } });
  // Claude Code with two questions, one of which takes several answers.
  const two = {
    question_0: { type: "string", title: "A", description: "First?", oneOf: COLOURS }, question_0_custom: { type: "string" },
    question_1: { type: "array", title: "B", description: "Second?", items: { anyOf: COLOURS } }, question_1_custom: { type: "string" },
  };
  assert.deepEqual(await fill(two, "Please answer the following questions.", { option: 0 }, { option: 1 }), {
    asked: ["First? [Red|Blue]", "Second? [Red|Blue]+"],
    reply: { action: "accept", content: { question_0: "Red", question_1: ["Blue"] } },
  });
  // Forms from other tools.
  const other = { sure: { type: "boolean", description: "Sure?" }, port: { type: "integer", title: "Port?" }, name: { type: "string", title: "Name?" } };
  assert.deepEqual(await fill(other, "Questions", { option: 0 }, { text: "abc" }, { text: "80" }, { text: "x" }), {
    asked: ["Sure? [Yes|No]", "Port? []", "Port? []", "Name? []"],
    reply: { action: "accept", content: { sure: true, port: 80, name: "x" } },
  });
  assert.deepEqual((await fill(two, "x", { option: 0 }, undefined)).reply, { action: "decline" });
  assert.equal(fieldsOf({}, "x").length, 0);
});
