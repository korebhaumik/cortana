import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reasonToKeep } from "../src/worker/cleanup.ts";
import { space } from "../src/hub/text.ts";
import { onGitHub } from "./github.ts";
import { connected, disconnected, setUp, until, type FakeChat } from "./helpers.ts";

const idOf = (chat: FakeChat, n = 1) => /`(\w{6})`/.exec(chat.status(n))![1]!;
const cardWith = (chat: FakeChat, label: string) => chat.cards.findLastIndex(({ buttons }) => buttons.some((button) => button.label === label)) + 1;
/** Presses a button about cleaning up, and waits for what happened. */
async function remove(chat: FakeChat, label: string) {
  await until(() => cardWith(chat, label) > 0, () => `${label}: ${JSON.stringify(chat.cards)}`);
  const before = chat.posts.length;
  await chat.choose(cardWith(chat, label), label);
  await until(() => chat.posts.length > before, "the result");
  return chat.posts.slice(before).join("\n");
}

it("says how much space something takes", () => {
  assert.deepEqual([0, 4096, 999_999, 2_340_000_000, 45_000_000].map(space), ["0 KB", "5 KB", "1.0 MB", "2.3 GB", "45 MB"]);
});

describe("/cleanup", { concurrency: 4 }, () => {
  it("removes only worktrees that are pushed and clean, and brings one back when you go on", async (t) => {
    const { chat, dir, git, set, task } = await onGitHub(t);
    const tree = (n: number) => join(dir, "worktrees/demo", idOf(chat, n));
    await task("WRITE a.txt");
    await until(() => chat.said(1).includes("Open pull request"), "the first task");
    set({ permission: "READ" });
    await task("WRITE b.txt");
    await until(() => chat.said(2).includes("can't push"), "the second task");
    set({});
    await task("WRITE c.txt");
    await until(() => chat.said(3).includes("Open pull request"), "the third task");
    writeFileSync(join(tree(3), "notes.txt"), "mine\n");
    git("config", "status.showUntrackedFiles", "no"); // It must not hide that from the check.

    assert.match(await chat.command("cleanup", {}, { userId: "stranger" }), /someone else/);
    const shown = await chat.command("cleanup");
    assert.match(shown, /I ask in the channel what to remove/);
    assert.ok(shown.includes(`\`${idOf(chat, 2)}\` has commits that aren't pushed`), shown);
    assert.ok(shown.includes(`\`${idOf(chat, 3)}\` has uncommitted changes`), shown);
    await until(() => cardWith(chat, "Remove worktrees") > 0, "the question");
    const card = chat.cards[cardWith(chat, "Remove worktrees") - 1]!;
    assert.match(card.text, /\*\*Worktrees\*\* of 1 finished task, about \d+ KB/);
    assert.deepEqual(card.buttons.map(({ label }) => label), ["Remove worktrees", "Keep everything"]);
    assert.ok(existsSync(tree(1)));
    assert.match(await remove(chat, "Remove worktrees"), /Removed 1 worktree on \*\*air\*\*/);
    assert.deepEqual([1, 2, 3].map((n) => existsSync(tree(n))), [false, true, true]);
    assert.equal(git("branch", "--list", "feat/*").split("\n").length, 3);
    assert.doesNotMatch(git("worktree", "list"), new RegExp(idOf(chat, 1)));

    await chat.reply("thread-1", "WRITE d.txt");
    await until(() => chat.said(1).includes("2 commits · 2 files changed"), () => chat.said(1));
    assert.ok(existsSync(join(tree(1), "a.txt")));
    assert.ok(readdirSync(join(dir, "worktrees/demo")).includes(`${idOf(chat, 1)}.resumed`));
  });

  it("removes attachments and general files, but nothing that was used since you looked", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SAY hi" });
    await until(() => chat.said(1).includes("✅"), "the task");
    await chat.command("task", { project: "personal", prompt: "SAY hi" });
    await until(() => chat.said(2).includes("✅"), "the general task");
    const attachments = join(dir, "attachments", idOf(chat));
    mkdirSync(attachments, { recursive: true });
    writeFileSync(join(attachments, "a.png"), "x");
    writeFileSync(join(dir, "personal/plan.md"), "x");

    await chat.command("cleanup");
    await until(() => cardWith(chat, "Remove general files") > 0, "the question");
    assert.match(chat.cards.at(-1)!.text, /1 in all and about 5 KB: plan\.md/);
    writeFileSync(join(dir, "personal/later.md"), "x");
    assert.match(await remove(chat, "Remove general files"), /Removed 1 general file or folder[^]*For the rest/);
    assert.deepEqual(readdirSync(join(dir, "personal")), ["later.md"]);

    await chat.command("cleanup");
    await chat.reply("thread-1", "SAY more");
    await chat.reply("thread-2", "SAY more");
    await until(() => chat.said(1).includes("✅ more") && chat.said(2).includes("✅ more"), "the replies");
    assert.match(await remove(chat, "Remove attachments"), /Removed 0 tasks' attachments[^]*was used since you looked/);
    assert.ok(existsSync(attachments));
    // An older question no longer counts once you looked again.
    await chat.command("cleanup");
    await until(() => chat.cards.filter(({ buttons }) => buttons.length).length === 1, "the question");
    const old = cardWith(chat, "Remove attachments");
    await chat.command("cleanup");
    const before = chat.posts.length;
    await chat.choose(old, "Remove attachments");
    await until(() => chat.posts.length > before, "the refusal");
    assert.match(chat.posts.at(-1)!, /Removed 0[^]*may have changed since you looked/);
    assert.match(await remove(chat, "Remove attachments"), /Removed 1 task's attachments/);
    assert.equal(existsSync(attachments), false);
  });

  it("leaves running tasks alone", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "personal", prompt: "PAUSE" });
    await until(() => chat.status().includes("Now:"), "the task to run");
    writeFileSync(join(dir, "personal/draft.md"), "x");
    assert.match(await chat.command("cleanup"), /there is nothing to remove\.\nKept:\n- `personal` is in use by a task/);
    assert.equal(chat.cards.length, 0);
  });

  it("lets a reviewer see what changed, although its copy was removed", async (t) => {
    const { chat, dir, task } = await onGitHub(t);
    await task("WRITE a.txt");
    await chat.choose(1, "Review");
    await until(() => chat.cards.length === 2, "the findings");
    await chat.command("cleanup");
    assert.match(await remove(chat, "Remove worktrees"), /Removed 2 worktrees/);
    assert.equal(readdirSync(join(dir, "worktrees/demo")).filter((name) => /^\w{6}$/.test(name)).length, 0);
    await chat.choose(2, "Send to author");
    await until(() => chat.said().includes("Wrote fix.txt"), () => chat.said());
    await until(() => cardWith(chat, "Review") > 0, "the Review button");
    await chat.choose(cardWith(chat, "Review"), "Review");
    await until(() => chat.said().includes("looked again"), () => chat.said());
    assert.match(chat.said(), /codex looked again: feat: add fix\.txt\n-# Reviewed by [^\n]*$/);
  });

  it("sets up a worktree again when it comes back", async (t) => {
    const env = await setUp(t);
    const { chat, dir, repo } = env;
    await env.worker.close();
    await disconnected(chat);
    env.worker = env.startWorker({
      config: { name: "air", maxTasks: 1, workOnBattery: false, taskMinutes: 1, opencodeModel: "free/model", projects: { demo: { path: repo, setup: 'echo ran >> "$PWD.setup"' } } },
    });
    await connected(chat);
    await chat.command("task", { project: "demo", prompt: "SAY hi" });
    await until(() => chat.said().includes("✅"), "the task");
    await chat.command("cleanup");
    await remove(chat, "Remove worktrees");
    await chat.reply("thread-1", "SAY again");
    await until(() => chat.said().includes("✅ again"), () => chat.said());
    await chat.reply("thread-1", "SAY once more");
    await until(() => chat.said().includes("✅ once more"), () => chat.said());
    assert.equal(readFileSync(join(dir, "worktrees/demo", `${idOf(chat)}.setup`), "utf8"), "ran\nran\n");
  });

  it("says so when the branch is gone too", async (t) => {
    const { chat, git } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SAY hi" });
    await until(() => chat.said().includes("✅"), "the task");
    await chat.command("cleanup");
    await remove(chat, "Remove worktrees");
    git("branch", "-D", /`((?:feat|fix|docs|chore|test)\/[^`]+)`/.exec(chat.status())![1]!);
    await chat.reply("thread-1", "SAY again");
    await until(() => chat.said().includes("no longer exists, so this can't go on"), () => chat.said());
  });
});

it("keeps commits that are on no branch, and anything it can't check", async (t) => {
  const { repo, git, dir } = await setUp(t);
  const path = join(dir, "copy");
  const base = git("rev-parse", "main");
  git("worktree", "add", "-q", "--detach", path, "main");
  assert.equal(await reasonToKeep({ path, branch: null, base }), undefined);
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "chore: lost"], { cwd: path });
  assert.match((await reasonToKeep({ path, branch: null, base }))!, /aren't pushed/);
  assert.match((await reasonToKeep({ path: join(repo, "gone"), branch: "x", base }))!, /couldn't be checked/);
});
