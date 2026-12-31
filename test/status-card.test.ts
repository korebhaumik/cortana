import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { layOut } from "../src/hub/discord.ts";
import { setUp, until, type FakeChat } from "./helpers.ts";

const tone = (chat: FakeChat, n = 1) => chat.statuses.get(`status-${n}`)?.tone;

describe("task posts", { concurrency: 7 }, () => {
  it("shows how a task stands, from start to end", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt\nSLEEP 1" });
    await until(() => chat.status().includes("Now: sleep"), () => chat.status());
    assert.match(chat.status(), /^⚙️ \*\*WRITE a\.txt SLEEP 1\*\*\n-# Running · demo on air · opus, medium\nNow: [^\n]*\n-# `\w{6}` · `feat\/[^`]+` · started <t:\d+:R>$/);
    assert.equal(tone(chat), "blue");
    assert.deepEqual(chat.statusButtons(), ["Stop"]);
    await until(() => tone(chat) === "green", () => chat.status());
    assert.match(chat.status(), /^✅ [^\n]*\n-# Done · [^\n]*\n1 commit, 1 file changed\n-# [^\n]* · finished <t:\d+:R>$/);
    assert.deepEqual(chat.statusButtons(), []);
  });

  it("stops a task from its post, but only for you", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SLEEP 97543" });
    await until(() => chat.status().includes("Now: sleep"), () => chat.status());
    assert.match(await chat.pressStatus(1, "Stop", { userId: "stranger" }), /someone else/);
    assert.match(await chat.pressStatus(1, "Stop", { messageId: "status-2" }), /don't know this task/);
    const again = chat.statuses.get("status-1")!;
    assert.match(await chat.pressStatus(1, "Stop"), /^Stopping/);
    await until(() => chat.status().includes("Stopped ·"), () => chat.status());
    assert.equal(tone(chat), "gray");
    assert.deepEqual(chat.statusButtons(), []);
    chat.statuses.set("status-1", again); // As if it hadn't been redrawn yet.
    assert.match(await chat.pressStatus(1, "Stop"), /isn't running/);
  });

  it("shows an open question, without secrets", async (t) => {
    const { chat } = await setUp(t);
    const secret = `sk-ant-${"a1B2".repeat(8)}`;
    const fields = { question_0: { type: "string", title: "Color", oneOf: [{ const: "Red", title: "Red" }] } };
    await chat.command("task", { project: "demo", prompt: `Pick ${secret}\nASK ${JSON.stringify(fields)}` });
    await until(() => tone(chat) === "yellow", () => chat.status());
    assert.match(chat.status(), /^❓ [^\n]*\n-# Needs your answer · [^\n]*\nWhich colour\?[^\n]*\n-# [^\n]* · asked <t:\d+:R>$/);
    assert.doesNotMatch(chat.status(), /a1B2/i); // The branch keeps only the start of it.
    assert.deepEqual(chat.statuses.get("status-1")!.buttons, [{ label: "Open thread", threadId: "thread-1" }]);
    await chat.choose(1, "Red");
    await until(() => tone(chat) === "green", () => chat.status());
    assert.doesNotMatch(chat.status(), /Which colour/);
  });

  it("resumes a task that a plan's limit ended, once", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: `LIMIT ${13 * 3600}` });
    await until(() => chat.cards.length === 1 && tone(chat) === "red", () => chat.status());
    assert.match(chat.status(), /\n-# Failed · [^\n]*\nThe plan limit of claude is used up\.\n/);
    assert.deepEqual(chat.statusButtons(), ["Resume"]);
    await new Promise((resolve) => setTimeout(resolve, 150)); // The thread's own button is saved just after it is posted.
    const before = chat.statuses.get("status-1")!;
    assert.equal(await chat.pressStatus(1, "Resume"), "Resuming.");
    chat.statuses.set("status-1", before);
    assert.match(await chat.pressStatus(1, "Resume"), /Already resuming|nothing to resume/);
    await until(() => chat.said().includes("✅ Told: Your plan's usage limit cut you off"), () => chat.said());
    assert.equal(chat.said().match(/✅/g)!.length, 1);
    assert.equal(chat.cards[0]!.buttons.length, 0); // The button in the thread is gone too.
  });

  it("is something Discord accepts", () => {
    const head = "✅ **A**";
    const { accent_color, components } = layOut(
      { tone: "green", head, body: "-# b", buttons: [{ label: "Stop", id: "stop:abc123" }, { label: "Open thread", threadId: "2" }, { label: "Open pull request", url: "https://github.com/a/b/pull/1" }] },
      "1",
    ).toJSON();
    assert.equal(accent_color, 0x23a55a);
    assert.deepEqual(components.map(({ type }) => type), [10, 14, 10, 1]);
    const row = components[3] as unknown as { components: { style: number; url?: string; custom_id?: string }[] };
    assert.deepEqual(row.components.map(({ style, url, custom_id }) => [style, url ?? custom_id]), [
      [2, "stop:abc123"],
      [5, "https://discord.com/channels/1/2"],
      [5, "https://github.com/a/b/pull/1"],
    ]);
    assert.equal(layOut({ tone: "gray", head, body: "-# b", buttons: [] }, "1").toJSON().components.length, 3);
  });
});
