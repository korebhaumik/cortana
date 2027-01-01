import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ComponentType } from "discord.js";
import { reasonToKeep } from "../src/worker/cleanup.ts";
import { layOutList } from "../src/hub/discord.ts";
import { cleanupCard, Leftovers, type LeftoverOptions } from "../src/hub/leftovers.ts";
import { space } from "../src/hub/text.ts";
import { onGitHub } from "./github.ts";
import { fits, wordsOf, connected, disconnected, setUp, until, type FakeChat } from "./helpers.ts";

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

describe("what is left", () => {
  const about = [
    { id: "aaaaaa", project: "demo", branch: "feat/a", treeBytes: 38_000_000, fileBytes: 5000 },
    { id: "bbbbbb", project: "site", treeBytes: 1_000_000 },
    { id: "cccccc", project: "demo", branch: "fix/c", treeBytes: 2_000_000 },
    { id: "dddddd", project: "demo", branch: "feat/key-hunter2", treeBytes: 3_000_000 },
  ];
  const tasks: Record<string, ReturnType<LeftoverOptions["taskOf"]>> = {
    aaaaaa: { title: "Add login", prompt: "x", thread_id: "1", review_of: null },
    bbbbbb: { title: null, prompt: "Review it with hunter2", thread_id: "2#bbbbbb", review_of: "eeeeee" },
    dddddd: { title: "Keys", prompt: "x", thread_id: "4", review_of: null },
  };
  const survey = { trees: { names: ["aaaaaa", "bbbbbb", "cccccc"], bytes: 41_000_000 }, files: { names: ["aaaaaa"], bytes: 5000 }, general: { names: ["plan.md"], bytes: 50_000 }, about };
  const options = { host: "air", taskOf: (id: string) => tasks[id], redact: (text: string) => text.replace("hunter2", "[hidden]") };
  const leftovers = new Leftovers({ ...options, survey });

  it("says which project and thread everything belongs to", () => {
    const card = leftovers.card([]);
    fits(card);
    assert.equal(card.tone, "yellow");
    const texts = card.parts.filter((part) => part !== "line").map(({ text }) => text);
    assert.deepEqual(texts.slice(0, 4), [
      "🧹 **Clean up air**\n-# 3 worktrees, 41 MB · 1 task's attachments, 5 KB · 1 general file or folder, 50 KB",
      "**demo**\n<#1>\n-# worktree 38 MB · attachments 5 KB · `feat/a` · `aaaaaa`\n**fix/c**\n-# thread deleted · worktree 2.0 MB · `cccccc`",
      "**site**\n<#2> · review\n-# worktree 1.0 MB · `bbbbbb`",
      "**General files**\nplan.md\n-# in the personal space · 50 KB",
    ]);
    assert.match(texts[4]!, /^-# What you remove is deleted for good\.\n-# Worktrees are pushed/);
    assert.match(wordsOf(leftovers.card(["0"])), /\*\*Picked\*\* · 2 worktrees, about 40 MB\n-# What you remove/);
    assert.deepEqual(leftovers.kept([{ name: "dddddd", why: "has uncommitted changes" }, { name: "personal", why: "is in use by a task" }]), [
      "**personal**\n-# is in use by a task",
      "**demo**\n<#4>\n-# has uncommitted changes · worktree 3.0 MB · `feat/key-[hidden]` · `dddddd`",
    ]);
  });

  it("says what was removed", () => {
    const picked = { trees: ["aaaaaa", "bbbbbb", "cccccc"], files: ["aaaaaa"], general: ["plan.md"] };
    const removed = { trees: 3, files: 1, general: 1 };
    assert.deepEqual(leftovers.result({ removed, kept: [] }, picked), { tone: "green", parts: [{ text: "🧹 **Removed 3 worktrees, 1 task's attachments and 1 general file or folder**\n-# on air" }] });
    const partly = leftovers.result({ removed: { ...removed, trees: 2 }, kept: [{ name: "bbbbbb", why: "was used since you looked" }] }, { ...picked, files: [] });
    assert.equal(partly.tone, "yellow");
    assert.match(wordsOf(partly), /on air · for the rest, use `\/cleanup` again\n\*\*Kept\*\*\n\*\*site\*\*\n<#2> · review\n-# was used since you looked/);
  });

  it("offers projects and single things to pick", () => {
    const choices = leftovers.choices();
    assert.deepEqual(choices.map(({ label, detail }) => `${label} | ${detail}`), [
      "All of demo | 2 worktrees · 40 MB",
      "Add login | worktree 38 MB · demo · aaaaaa",
      "fix/c (thread deleted) | worktree 2.0 MB · demo · cccccc",
      "Review it with [hidden] | worktree 1.0 MB · site · bbbbbb",
      "Add login | attachments 5 KB · demo · aaaaaa",
      "plan.md | general file or folder",
    ]);
    // A project and one of its tasks don't count twice.
    const both = leftovers.picked(["0", "1", "4"]);
    assert.deepEqual(both, { trees: ["aaaaaa", "cccccc"], files: ["aaaaaa"], general: [] });
    assert.equal(leftovers.describe(both), "2 worktrees and 1 task's attachments, about 41 MB");
    assert.equal(leftovers.describe(leftovers.picked(["3", "4", "5"])), "1 worktree, 1 task's attachments and 1 general file or folder");

    const many = Array.from({ length: 60 }, (_, n) => ({ id: `${n}`, project: `${n % 20}${"p".repeat(200)}`, branch: "b".repeat(200), treeBytes: 1, fileBytes: 1 }));
    const names = many.map(({ id }) => id);
    const pile = { names, bytes: 1 };
    const big = new Leftovers({ ...options, survey: { trees: pile, files: pile, general: { names: names.map((name) => name.repeat(40)), bytes: 1 }, about: many } });
    const all = big.choices();
    assert.equal(all.length, 25);
    const buttons = ["a", "b", "c", "d"].map((id) => ({ id, label: id }));
    const card = { ...big.card(["0"]), menu: { id: "m", placeholder: "Pick", options: all, picked: ["0"] }, buttons };
    fits(card);
    assert.match(wordsOf(card), /-# And \d+ more/);
    const rows = layOutList(card, "1").toJSON().components.flatMap((part) => (part.type === ComponentType.ActionRow ? [part.components[0]!] : []));
    const menu = rows[0]!;
    assert.ok(menu.type === ComponentType.StringSelect && menu.options[0]!.default && !menu.options[1]!.default && menu.min_values === 0 && menu.max_values === 25);
    const kept = names.map((name) => ({ name, why: "has commits that aren't pushed" }));
    fits(cleanupCard(Array.from({ length: 12 }, () => ({ host: "air", found: { leftovers: big, kept } }))));
  });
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
    assert.match(shown, /I ask in the channel what to remove\n🖥️ \*\*air\*\*\n-# Some of it can go · 2 kept/);
    assert.match(shown, new RegExp(`\\*\\*demo\\*\\*\\n<#thread-2>\\n-# has commits that aren't pushed · worktree \\d+ KB · \`feat/[^\`]+\` · \`${idOf(chat, 2)}\``));
    assert.match(shown, new RegExp(`<#thread-3>\\n-# has uncommitted changes · [^\\n]*\`${idOf(chat, 3)}\``));
    await until(() => cardWith(chat, "Remove worktrees") > 0, "the question");
    const card = chat.cards[cardWith(chat, "Remove worktrees") - 1]!;
    assert.match(card.text, /\*\*Clean up air\*\*\n-# 1 worktree, \d+ KB\n/);
    assert.match(card.text, new RegExp(`\\*\\*demo\\*\\*\\n<#thread-1>\\n-# worktree \\d+ KB · \`feat/[^\`]+\` · \`${idOf(chat)}\``));
    assert.deepEqual(card.buttons.map(({ label }) => label), ["Remove worktrees", "Keep everything"]);
    assert.ok(existsSync(tree(1)));
    assert.match(await remove(chat, "Remove worktrees"), /Removed 1 worktree\*\*\n-# on air/);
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
    assert.match(chat.cards.at(-1)!.text, /\*\*General files\*\*\nplan\.md\n-# in the personal space · 5 KB/);
    writeFileSync(join(dir, "personal/later.md"), "x");
    assert.match(await remove(chat, "Remove general files"), /Removed 1 general file or folder[^]*for the rest/);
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

  it("keeps files that were edited since you looked", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SAY hi" });
    await until(() => chat.said(1).includes("✅"), "the task");
    const [attachments, personal] = [join(dir, "attachments", idOf(chat)), join(dir, "personal")];
    /** Some tools set the time of a file, so an edit may show in neither that nor the size. */
    const write = (path: string, text: string) => (writeFileSync(path, text), utimesSync(path, 1_700_000_000, 1_700_000_000));
    mkdirSync(attachments, { recursive: true });
    mkdirSync(join(personal, "trip/days"), { recursive: true });
    for (const path of [join(attachments, "a.txt"), join(personal, "plan.md"), join(personal, "same.md"), join(personal, "trip/days/one.md")]) write(path, "old");

    await chat.command("cleanup");
    await until(() => cardWith(chat, "Remove general files") > 0, "the question");
    for (const path of [join(attachments, "a.txt"), join(personal, "plan.md"), join(personal, "trip/days/one.md")]) write(path, "new");
    assert.match(await remove(chat, "Remove general files"), /Removed 1 general file or folder[^]*changed since you looked/);
    assert.deepEqual(readdirSync(personal).sort(), ["plan.md", "trip"]);
    assert.equal(readFileSync(join(personal, "trip/days/one.md"), "utf8"), "new");

    await chat.command("cleanup");
    await until(() => cardWith(chat, "Remove attachments") > 0, "the question");
    writeFileSync(join(attachments, "a.txt"), "newer");
    assert.match(await remove(chat, "Remove attachments"), /Removed 0 tasks' attachments[^]*changed since you looked/);
    assert.equal(readFileSync(join(attachments, "a.txt"), "utf8"), "newer");
  });

  it("removes only what you picked", async (t) => {
    const { chat, dir, repo } = await setUp(t);
    for (const n of [1, 2, 3]) {
      await chat.command("task", { project: "demo", prompt: `SAY hi ${n}` });
      await until(() => chat.said(n).includes("✅"), "the task");
    }
    const there = () => [1, 2, 3].map((n) => existsSync(join(dir, "worktrees/demo", idOf(chat, n))));
    await chat.command("cleanup");
    await until(() => cardWith(chat, "Remove worktrees") > 0, "the question");
    const n = cardWith(chat, "Remove worktrees");
    const card = () => chat.cards[n - 1]!;
    assert.deepEqual(new Set(card().menu!.options.map(({ label }) => label)), new Set(["All of demo", "SAY hi 1", "SAY hi 2", "SAY hi 3"]));

    assert.match(await chat.pick(n, ["All of demo"], { userId: "stranger" }), /someone else/);
    assert.equal(card().menu!.picked.length, 0);
    assert.equal(await chat.pick(n, ["All of demo"]), "");
    assert.match(card().text, /\*\*Picked\*\* · 3 worktrees, about/);
    const old = card().buttons[0]!;
    assert.equal(old.label, "Remove what I picked");
    await chat.pick(n, ["SAY hi 2"]);
    assert.match(card().text, /\*\*Picked\*\* · 1 worktree, about/);
    assert.match(await chat.press(n, old.id), /picked something else/); // It stood for all three.
    assert.deepEqual(there(), [true, true, true]);
    await chat.pick(n, []);
    assert.doesNotMatch(card().text, /Picked/);
    assert.deepEqual(card().buttons.map(({ label }) => label), ["Remove worktrees", "Keep everything"]);

    await chat.pick(n, ["SAY hi 2"]);
    assert.match(await remove(chat, "Remove what I picked"), /Removed 1 worktree\*\*\n-# on air · for the rest/);
    assert.deepEqual(there(), [true, false, true]);
    assert.ok(existsSync(repo));
    assert.equal(card().menu, undefined);
    assert.match(card().text, /\*\*Your answer\*\* · Remove what I picked: 1 worktree/);
    assert.match(await chat.press(n, card().buttons[0]?.id ?? old.id), /already closed/);
  });

  it("leaves running tasks alone", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "personal", prompt: "PAUSE" });
    await until(() => chat.working(), "the task to run");
    writeFileSync(join(dir, "personal/draft.md"), "x");
    assert.match(await chat.command("cleanup"), /There is nothing to remove\n[^]*\*\*personal\*\*\n-# is in use by a task/);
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
      config: { name: "air", maxTasks: 1, workOnBattery: false, taskMinutes: 1, quietMinutes: 10, opencodeModel: "free/model", projects: { demo: { path: repo, setup: 'echo ran >> "$PWD.setup"' } } },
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
