import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { HubStore } from "../src/store/hub-store.ts";
import { setUp, until, type FakeChat } from "./helpers.ts";

const idOf = (chat: FakeChat, n = 1) => /`(\w{6})`/.exec(chat.status(n))![1]!;
const task = async (chat: FakeChat, prompt: string, n: number, model = "haiku") => {
  await chat.command("task", { project: "demo", prompt, model });
  await until(() => chat.said(n).includes("✅"), `task ${n}`);
};
const result = async (chat: FakeChat) => {
  await until(() => chat.posts.some((post) => post.startsWith("🗑️")), "the result");
  return chat.posts.findLast((post) => post.startsWith("🗑️"))!;
};

describe("/delete", { concurrency: 4 }, () => {
  it("deletes archived threads for good, but only after a yes", async (t) => {
    const { chat, git, dir } = await setUp(t);
    await task(chat, "SAY one sk-abcdefghijklmnopqrstuvwx", 1);
    await task(chat, "SAY two", 2);
    const [one, two] = [idOf(chat, 1), idOf(chat, 2)];
    assert.match(await chat.command("delete"), /no archived threads/);
    assert.match(await chat.command("delete", { task: `${one} nope` }), /isn't archived[^]*no task `nope`/);
    await chat.command("archive", { task: one });
    assert.match(await chat.command("delete", {}, { userId: "stranger" }), /someone else/);

    assert.match(await chat.command("delete"), /before I delete 1 thread\./);
    await until(() => chat.cards.length === 1, "the question");
    assert.match(chat.cards[0]!.text, new RegExp(`Delete 1 archived thread for good\\?[^]*\`${one}\` SAY one`));
    assert.doesNotMatch(chat.cards[0]!.text, /sk-abc/);
    await chat.choose(1, "Keep them");
    assert.deepEqual(chat.deleted, []);

    await chat.command("delete", { task: one });
    await chat.choose(2, "Delete for good");
    assert.equal(await result(chat), "🗑️ Deleted 1 thread.");
    assert.deepEqual(chat.deleted, ["thread-1 status-1"]);
    const status = await chat.command("status");
    assert.ok(!status.includes(one) && status.includes(two), status);
    assert.equal(git("branch", "--list", "feat/*").split("\n").length, 2);
    const store = new HubStore(join(dir, "hub.db"));
    t.after(async () => store.close());
    assert.equal(store.get(one), undefined);
  });

  it("keeps a thread that you wrote in after the question", async (t) => {
    const { chat } = await setUp(t);
    await task(chat, "SAY one", 1);
    await chat.command("archive", { task: "all" });
    await chat.command("delete");
    await until(() => chat.cards.length === 1, "the question");
    await chat.reply("thread-1", "SAY more");
    await until(() => chat.said().includes("✅ more"), "the reply");
    await chat.choose(1, "Delete for good");
    assert.match(await result(chat), /Deleted 0 threads\.\n`\w{6}` is in use again, so I kept it/);
    assert.deepEqual(chat.deleted, []);
  });

  it("says which permission is missing, and forgets nothing", async (t) => {
    const { chat } = await setUp(t);
    await task(chat, "SAY one", 1);
    await task(chat, "SAY two", 2);
    await chat.command("archive", { task: "all" });
    chat.mayDelete = false;
    await chat.command("delete");
    await chat.choose(1, "Delete for good");
    const said = await result(chat);
    assert.match(said, /Deleted 0 threads/);
    assert.equal(said.match(/Manage Threads/g)!.length, 1);
    assert.match(await chat.command("delete"), /delete 2 threads/);
  });

  it("forgets the reviews of a task along with it", async (t) => {
    const { chat, dir } = await setUp(t);
    await task(chat, "WRITE a.txt", 1, "opus");
    await chat.choose(1, "Review");
    await until(() => chat.cards.length === 2, "the findings");
    await chat.command("archive", { task: "all" });
    await chat.command("delete");
    await chat.choose(3, "Delete for good");
    await result(chat);
    const store = new HubStore(join(dir, "hub.db"));
    t.after(async () => store.close());
    assert.deepEqual(store.recent(9), []);
  });
});
