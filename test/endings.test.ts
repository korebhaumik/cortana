import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { rowsOf } from "../src/hub/discord.ts";
import { onGitHub, PR_URL } from "./github.ts";
import { setUp, until } from "./helpers.ts";

describe("task endings", { concurrency: 7 }, () => {
  it("puts the result, its summary and its buttons in one message", async (t) => {
    const { chat, task } = await onGitHub(t);
    await task("WRITE a.txt");
    await until(() => chat.cards.length === 1, "the result");
    const [card] = chat.cards;
    const link = { label: "Open pull request", url: PR_URL };
    assert.match(card!.text, /^✅ Wrote a\.txt\.\n-# feat\/write-txt · 1 commit · 1 file changed$/);
    assert.deepEqual(card!.buttons.map(({ label }) => label), ["Review"]);
    assert.deepEqual(card!.links, [link]);
    assert.equal(card!.notify, false);
    assert.equal(chat.threads.get("thread-1")!.filter((text) => text.includes("✅")).length, 1);

    assert.match(await chat.choose(1, "Review"), /^Started/);
    await until(() => chat.cards.length === 2, "the findings");
    assert.match(chat.cards[0]!.text, /^✅ Wrote a\.txt\.\n[^\n]*\n-# You chose: Review$/);
    assert.deepEqual([chat.cards[0]!.buttons, chat.cards[0]!.links], [[], [link]]); // The link stays.
    assert.match(chat.cards[1]!.text, /\n-# Reviewed by [^\n]*sol, high$/);
    assert.deepEqual(chat.cards[1]!.buttons.map(({ label }) => label), ["Send to author", "Not now"]);
  });

  it("keeps the link when the task goes on", async (t) => {
    const { chat, task } = await onGitHub(t);
    await task("WRITE a.txt");
    await until(() => chat.cards.length === 1, "the result");
    await new Promise((resolve) => setTimeout(resolve, 150)); // The buttons are saved just after they are posted.
    await chat.reply("thread-1", "SAY more");
    await until(() => chat.cards[0]!.buttons.length === 0, "the button to go");
    assert.match(chat.cards[0]!.text, /\n-# The task has moved on\.$/);
    assert.deepEqual(chat.cards[0]!.links, [{ label: "Open pull request", url: PR_URL }]);
  });

  it("keeps the buttons when it may not attach files", async (t) => {
    const { chat } = await setUp(t);
    chat.refusesFiles = true;
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt" });
    await until(() => chat.cards.length === 1, "the result");
    assert.match(chat.cards[0]!.text, /couldn't attach changes\.diff/);
    assert.equal(chat.said().match(/✅/g)!.length, 1);
    assert.match(await chat.choose(1, "Review"), /^Started/);
  });

  it("only stays silent about progress", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SLEEP 1" });
    await chat.command("task", { project: "demo", prompt: "SAY two" });
    await until(() => chat.said(2).includes("✅"), "the second task");
    assert.ok(chat.silent.some((text) => text.startsWith("⏳ Queued")));
    assert.ok(chat.silent.every((text) => !text.includes("✅")));
  });

  it("lays out buttons as Discord takes them", () => {
    const styles = (rows: ReturnType<typeof rowsOf>) => rows.map((row) => row.toJSON().components.map((button) => ("style" in button ? button.style : 0)));
    assert.deepEqual(styles(rowsOf([{ id: "a", label: "Review" }, { id: "b", label: "Not now" }, { url: PR_URL, label: "Open" }], "1")), [[1, 2, 5]]);
    assert.deepEqual(styles(rowsOf([{ id: "dismiss", label: "Dismiss" }], "1")), [[2]]);
    assert.deepEqual(styles(rowsOf(Array.from({ length: 7 }, (_, n) => ({ id: `${n}`, label: `${n}` })), "1")), [[1, 2, 2, 2, 2], [2, 2]]);
    assert.deepEqual(rowsOf([], "1"), []);
  });
});
