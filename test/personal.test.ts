import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { configSchema } from "../src/config.ts";
import { setUp, until } from "./helpers.ts";

const times = (text: string, word: string) => text.split(word).length - 1;

describe("the personal space", { concurrency: 4 }, () => {
  it("runs general work in a plain folder, without a branch", async (t) => {
    const { chat, dir, git } = await setUp(t);
    assert.match(await chat.command("task", { project: "personal", prompt: "Compare tents\nMESS tents.md" }), /^Started/);
    await until(() => /✅/.test(chat.said()), "the result");
    assert.ok(existsSync(join(dir, "personal", "tents.md")));
    await until(() => chat.status().includes("Done ·"), "the status post");
    assert.doesNotMatch(chat.said() + chat.status(), /Branch|uncommitted|pull request/i);
    assert.doesNotMatch(chat.said(), /-# /); // Nothing about a branch below the answer.
    assert.equal(chat.files.length, 0);
    assert.equal(existsSync(join(dir, "personal", ".git")), false);
    assert.equal(existsSync(join(dir, "worktrees")), false);
    assert.equal(git("branch", "--format=%(refname:short)"), "main");
  });

  it("continues a conversation, and shares the folder with later tasks", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "personal", prompt: "MESS first.md" });
    await until(() => times(chat.said(), "✅") === 1, "the first result");
    await chat.reply("thread-1", "MESS more.md");
    await until(() => times(chat.said(), "✅") === 2, "the reply's result");
    assert.equal(readFileSync(join(dir, "personal.resumed"), "utf8").trim().split("\n").length, 1);
    await chat.command("task", { project: "personal", prompt: "MESS second.md" });
    await until(() => chat.said(2).includes("✅"), "the second task");
    for (const name of ["first.md", "more.md", "second.md"]) assert.ok(existsSync(join(dir, "personal", name)), name);
  });

  it("doesn't share its name with a project", () => {
    const named = (name: string) => configSchema.safeParse({ worker: { name: "air", projects: { [name]: { path: "/x" } } } }).success;
    assert.equal(named("scratch"), true);
    assert.equal(named("personal"), false);
  });
});
