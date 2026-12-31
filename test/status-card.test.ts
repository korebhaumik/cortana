import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Button } from "../src/hub/chat.ts";
import { layOut } from "../src/hub/discord.ts";
import { Relay, type StatusTask } from "../src/hub/relay.ts";
import type { HubTask } from "../src/store/hub-store.ts";
import { FakeChat, setUp, until } from "./helpers.ts";

const tone = (chat: FakeChat, n = 1) => chat.statuses.get(`status-${n}`)?.tone;

describe("task posts", { concurrency: 7 }, () => {
  it("shows how a task stands, from start to end", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt\nSLEEP 1" });
    await until(() => chat.status().includes("**Now** · sleep"), () => chat.status());
    assert.match(chat.status(), /^⚙️ \*\*WRITE a\.txt SLEEP 1\*\*\n\*\*Now\*\* · sleep 1\n\*\*Project\*\* · demo on air\n\*\*Model\*\* · Opus, medium\n\*\*Branch\*\* · `feat\/[^`]+`\n-# `\w{6}` · started <t:\d+:R>$/);
    assert.equal(tone(chat), "blue");
    assert.deepEqual(chat.statusButtons(), ["Stop"]);
    await until(() => tone(chat) === "green", () => chat.status());
    assert.match(chat.status(), /^✅ [^\n]*\n\*\*Result\*\* · 1 commit, 1 file changed\n\*\*Project\*\* · demo on air\n\*\*Model\*\* · opus, medium\n\*\*Branch\*\* · [^\n]*\n-# `\w{6}` · finished <t:\d+:R>$/);
    assert.deepEqual(chat.statusButtons(), []);
  });

  it("stops a task from its post, but only for you", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SLEEP 97543" });
    await until(() => chat.status().includes("**Now** · sleep"), () => chat.status());
    assert.match(await chat.pressStatus(1, "Stop", { userId: "stranger" }), /someone else/);
    assert.match(await chat.pressStatus(1, "Stop", { messageId: "status-2" }), /don't know this task/);
    const again = chat.statuses.get("status-1")!;
    assert.match(await chat.pressStatus(1, "Stop"), /^Stopping/);
    await until(() => chat.status().startsWith("⏹️"), () => chat.status());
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
    assert.match(chat.status(), /^❓ [^\n]*\n\*\*Needs your answer\*\* · Which colour\?[^]*\n-# `\w{6}` · asked <t:\d+:R>$/);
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
    assert.match(chat.status(), /\n\*\*Failed\*\* · The plan limit of claude is used up\.\n\*\*Project/);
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

  it("puts each detail on its own line, whatever the state", async () => {
    const chat = new FakeChat();
    const relay = new Relay(chat, (text: string) => text.replace(/key-\w+/g, "[hidden]"), () => {}, 0);
    const task: StatusTask = {
      id: "abc123", project: "demo", host: "air", prompt: "x", title: "A", model: "gemini-helium", reasoning: "medium", state: "running", branch: null,
      thread_id: "1", created_at: 1000, began: 1000, ended: 2000, waits: null, note: null, question: null, pr: null, pr_state: null, resumes: null, planning: 0, stopping: 0, last_seq: 1,
    };
    const lines = (change: Partial<StatusTask>) => relay.status({ ...task, ...change }).body.split("\n");
    assert.deepEqual(lines({}), ["**Now** · Getting started", "**Project** · demo on air", "**Model** · Helium, medium"]);
    assert.equal(lines({ stopping: 1 })[0], "**Status** · Stopping");
    assert.equal(lines({ state: "waiting", resumes: 5000 })[0], "**Status** · Waiting for a plan limit, goes on <t:5:f>");
    assert.equal(lines({ state: "done", planning: 1 })[0], "**Plan ready** · waiting for your go-ahead");
    assert.deepEqual(lines({ state: "done" }), ["**Status** · Done", "**Project** · demo on air", "**Model** · gemini-helium, medium"]);
    assert.equal(lines({ state: "done", note: "1 commit, 2 files changed\n⚠️ 1 uncommitted change" })[0], "**Result** · 1 commit, 2 files changed · ⚠️ 1 uncommitted change");
    assert.deepEqual(lines({ state: "failed", note: "Reached the 60 minute limit.\n1 commit, 3 files changed" }).slice(0, 2), ["**Failed** · Reached the 60 minute limit.", "**Result** · 1 commit, 3 files changed"]);
    assert.deepEqual(lines({ state: "stopped", note: "1 commit, 3 files changed" }).slice(0, 2), ["**Status** · Stopped", "**Result** · 1 commit, 3 files changed"]);
    assert.equal(lines({ model: "opencode/deepseek-v4.1-sol" }).at(-1), "**Model** · opencode/deepseek-v4.1-sol, medium");

    const doing = (text: string) => (relay.show(task as HubTask, { kind: "activity", text }), lines({})[0]);
    assert.equal(doing("💻 Running `bun test *_a`"), "**Now** · 💻 Running `bun test *_a`");
    assert.equal(doing("a `b* c"), "**Now** · a \\`b\\* c");
    assert.match(doing(`💻 Running \`${"x".repeat(200)}\``)!, /^\*\*Now\*\* · 💻 Running `x+…`$/);
    assert.equal(doing(`💻 Running \`${"x".repeat(95)} key-${"a".repeat(40)}\``)!.includes("key-"), false); // Hidden before it is cut.
  });

  it("is something Discord accepts", () => {
    const head = "✅ **A**";
    const { accent_color, components } = layOut(
      { tone: "green", head, body: "b", foot: "-# c", buttons: [{ label: "Stop", id: "stop:abc123" }, { label: "Open thread", threadId: "2" }, { label: "Open pull request", url: "https://github.com/a/b/pull/1" }] },
      "1",
    ).toJSON();
    assert.equal(accent_color, 0x23a55a);
    assert.deepEqual(components.map(({ type }) => type), [10, 14, 10, 14, 10, 1]);
    const row = components[5] as unknown as { components: { style: number; url?: string; custom_id?: string }[] };
    assert.deepEqual(row.components.map(({ style, url, custom_id }) => [style, url ?? custom_id]), [
      [2, "stop:abc123"],
      [5, "https://discord.com/channels/1/2"],
      [5, "https://github.com/a/b/pull/1"],
    ]);
    const typesOf = (buttons: Button[]) => layOut({ tone: "gray", head, body: "b", foot: "-# c", buttons }, "1").toJSON().components.map(({ type }) => type);
    assert.deepEqual(typesOf([]), [10, 14, 10, 14, 10]);
    assert.deepEqual(typesOf([{ label: "Stop", id: "stop:abc123" }]), [10, 14, 10, 14, 9]); // Beside the last line.
  });
});
