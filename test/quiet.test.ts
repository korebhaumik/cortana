import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { setUp, until } from "./helpers.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Counts as quiet after half a second. */
const start = (t: Parameters<typeof setUp>[0]) => setUp(t, { quietMinutes: 0.5 / 60 }, undefined, {}, { limits: { everyMs: 50, marginMs: 0 } });

describe("an agent that goes quiet", { concurrency: 4 }, () => {
  it("is reported once, with what it was doing, and can be stopped", async (t) => {
    const { chat } = await start(t);
    await chat.command("task", { project: "demo", prompt: "SLEEP 97541" });
    await until(() => chat.cards.length === 1, "the alert");
    assert.match(chat.cards[0]!.text, /No sign of life[^]*The last thing I saw: sleep 97541/);
    assert.equal(chat.cards[0]!.thread, "thread-1");
    await wait(1000);
    assert.equal(chat.cards.length, 1);
    assert.match(await chat.choose(1, "Stop"), /^Stopping/);
    await until(() => chat.said().includes("⏹️ Stopped at your request"), () => chat.said());
  });

  it("loses the button once it works again, and is reported again if it stops again", async (t) => {
    const { chat } = await start(t);
    await chat.command("task", { project: "demo", prompt: "PAUSE\nSLEEP 97542" });
    await until(() => chat.cards.length === 1, "the first alert");
    await wait(150); // Its button is saved just after it is posted.
    await chat.reply("thread-1", "go on");
    await until(() => chat.cards[0]!.text.includes("-# It is working again."), () => chat.cards[0]!.text);
    assert.deepEqual(chat.cards[0]!.buttons, []);
    await until(() => chat.cards.length === 2, "the second alert");
    assert.match(await chat.choose(2, "Stop"), /^Stopping/);
    await until(() => chat.said().includes("⏹️"), "the stop");
  });

  it("leaves no button behind when it works again before Discord has the alert", async (t) => {
    const env = await start(t);
    const { chat } = env;
    const { port } = env.hub;
    const send = chat.sendCard.bind(chat);
    chat.sendCard = async (...card) => (await wait(300), send(...card));
    await chat.command("task", { project: "demo", prompt: "SLEEP 2\nSAY finished" });
    await until(() => chat.working(), "the agent to work");
    // Everything that happens meanwhile reaches the next hub at once.
    await env.hub.close();
    await wait(4000);
    env.hub = await env.startHub(port);
    await until(() => chat.said().includes("✅"), "the end");
    await until(() => chat.cards.length === 1 && !chat.cards[0]!.buttons.length, () => JSON.stringify(chat.cards));
    assert.match(chat.cards[0]!.text, /-# No longer needed\./);
  });

  it("isn't reported while it waits for your answer", async (t) => {
    const { chat } = await start(t);
    await chat.command("task", { project: "demo", prompt: `ASK ${JSON.stringify({ colour: { type: "string", enum: ["Red", "Blue"] } })}` });
    await until(() => chat.cards.length === 1, "the question");
    await wait(1200);
    assert.equal(chat.cards.length, 1);
    await chat.choose(1, "Red");
    await until(() => chat.said().includes("✅"), "the end");
    assert.ok(!chat.cards.some(({ text }) => text.includes("No sign of life")));
  });
});
