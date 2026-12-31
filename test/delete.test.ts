import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { removeSession } from "../src/agents/remove.ts";
import { HubStore } from "../src/store/hub-store.ts";
import { WorkerStore } from "../src/store/worker-store.ts";
import { connected, disconnected, FAKE_AGENTS, setUp, until, type FakeChat } from "./helpers.ts";

const idOf = (chat: FakeChat, n = 1) => /`(\w{6})`/.exec(chat.status(n))![1]!;
const task = async (chat: FakeChat, prompt: string, n: number, model = "haiku") => {
  await chat.command("task", { project: "demo", prompt, model });
  await until(() => chat.said(n).includes("✅"), `task ${n}`);
};
/** The sessions that agents were told to delete. */
const sessions = (dir: string) => (existsSync(join(dir, "worktrees.deleted")) ? readFileSync(join(dir, "worktrees.deleted"), "utf8").trim().split("\n").sort() : []);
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

  it("keeps a thread that you write in while its deletion waits its turn", async (t) => {
    const { chat } = await setUp(t);
    await task(chat, "SAY one", 1);
    await task(chat, "SAY two", 2);
    await chat.command("archive", { task: "all" });
    await chat.command("delete");
    // Discord is slow with something that was said earlier.
    const { promise, resolve } = Promise.withResolvers<void>();
    const send = chat.send.bind(chat);
    let held = false;
    chat.send = async (...args) => {
      held = true;
      await promise;
      return send(...args);
    };
    await chat.command("task", { project: "demo", prompt: "SAY three", model: "haiku" });
    await until(() => held, "the slow message");
    await chat.choose(1, "Delete for good");
    await chat.reply("thread-1", "SAY more");
    resolve();
    assert.match(await result(chat), /Deleted 1 thread\.\n`\w{6}` is in use again, so I kept it/);
    assert.deepEqual(chat.deleted, ["thread-2 status-2"]);
    await until(() => chat.said().includes("✅ more"), "the reply");
  });

  it("starts nothing in a thread that is already being deleted", async (t) => {
    const { chat, dir } = await setUp(t);
    await task(chat, "SAY one", 1);
    const id = idOf(chat);
    await chat.command("archive", { task: "all" });
    await chat.command("delete");
    const { promise, resolve } = Promise.withResolvers<void>();
    const remove = chat.deleteThread.bind(chat);
    let begun = false;
    chat.deleteThread = async (...args) => {
      begun = true;
      await promise;
      return remove(...args);
    };
    await chat.choose(1, "Delete for good");
    await until(() => begun, "the deletion");
    await chat.reply("thread-1", "WRITE late.txt");
    assert.match(chat.posts.at(-1)!, new RegExp(`already deleting the thread of \`${id}\``));
    resolve();
    assert.equal(await result(chat), "🗑️ Deleted 1 thread.");
    const worker = new WorkerStore(join(dir, "worker.db"));
    t.after(async () => worker.close());
    assert.equal(worker.get(id)!.state, "done");
    assert.equal(worker.get(id)!.pending, null);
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

  it("deletes the agents' sessions and worktrees of a task and its reviews, but no branch", async (t) => {
    const { chat, dir, git } = await setUp(t);
    await task(chat, "WRITE a.txt", 1, "opus");
    await chat.choose(1, "Review");
    await until(() => chat.cards.length === 2, "the findings");
    await task(chat, "SAY other", 2);
    assert.equal(git("worktree", "list").split("\n").length, 4);
    await chat.command("archive", { task: idOf(chat) });
    await chat.command("delete");
    await chat.choose(3, "Keep them");
    assert.deepEqual(sessions(dir), []);
    await chat.command("delete");
    await chat.choose(4, "Delete for good");
    assert.equal(await result(chat), "🗑️ Deleted 1 thread.");
    assert.deepEqual(sessions(dir), ["claude fake-session", "codex fake-session"]);
    const left = git("worktree", "list").split("\n");
    assert.equal(left.length, 2);
    assert.ok(left[1]!.includes(idOf(chat, 2)));
    assert.equal(git("branch", "--list", "feat/*").split("\n").length, 2);
  });

  it("keeps a worktree with uncommitted changes, and says so", async (t) => {
    const { chat, dir } = await setUp(t);
    await task(chat, "SAY one", 1);
    const id = idOf(chat);
    const file = join(dir, "worktrees/demo", id, "mine.txt");
    writeFileSync(file, "x");
    await chat.command("archive", { task: "all" });
    await chat.command("delete");
    await chat.choose(1, "Delete for good");
    assert.match(await result(chat), new RegExp(`Deleted 1 thread\\.\n⚠️ On air, \`${id}\` still has its worktree, which has uncommitted changes\\.`));
    assert.deepEqual(sessions(dir), ["claude fake-session"]);
    assert.ok(existsSync(file));
  });

  it("says when an agent can't delete its session, and leaves the personal space alone", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "personal", prompt: "SAY one", model: "opencode" });
    await until(() => chat.said(1).includes("✅"), "the general task");
    await chat.command("archive", { task: "all" });
    writeFileSync(join(dir, "personal/plan.md"), "x");
    await chat.command("delete");
    await chat.choose(1, "Delete for good");
    assert.equal(await result(chat), "🗑️ Deleted 1 thread.");
    assert.deepEqual(sessions(dir), ["opencode fake-session"]);
    assert.ok(existsSync(join(dir, "personal/plan.md")));

    const agent = { ...FAKE_AGENTS.antigravity };
    assert.equal(await removeSession(agent, "x", dir), "antigravity has no way to delete a session");
    const failing = { ...FAKE_AGENTS.codex, remove: { command: process.execPath, args: ["-e", "console.error('it broke'); process.exit(1)"] } };
    assert.equal(await removeSession(failing, "x", dir), "it broke");
    assert.equal(await removeSession({ ...failing, remove: { command: "true", args: [] } }, "x", dir), undefined);
  });

  it("cleans up on a Mac that was away once it is back, also after the hub restarted", async (t) => {
    const env = await setUp(t);
    const { chat, dir } = env;
    await task(chat, "SAY one", 1);
    const tree = join(dir, "worktrees/demo", idOf(chat));
    await chat.command("archive", { task: "all" });
    await env.worker.close();
    await disconnected(chat);
    await chat.command("delete");
    await chat.choose(1, "Delete for good");
    assert.match(await result(chat), /Deleted 1 thread\.\nair didn't answer, so its sessions and worktrees go when it connects again/);
    assert.ok(existsSync(tree));
    await env.hub.close();
    env.hub = await env.startHub();
    env.worker = env.startWorker();
    await connected(chat);
    await until(() => chat.posts.at(-1)!.includes("is back"), () => chat.posts.join("\n"));
    assert.equal(chat.posts.at(-1), "🗑️ air is back, and cleaned up after 1 deleted task.");
    assert.equal(existsSync(tree), false);
    assert.deepEqual(sessions(dir), ["claude fake-session"]);
    const store = new HubStore(join(dir, "hub.db"));
    t.after(async () => store.close());
    assert.deepEqual(store.discards("air"), []);
  });

  it("remembers the sessions of models that handed a task over", async (t) => {
    const { dir } = await setUp(t);
    const store = new WorkerStore(join(dir, "other.db"));
    t.after(async () => store.close());
    store.add({ id: "aaaaaa", project: "demo", prompt: "x", model: "opus", reasoning: "medium", wanted: "feat/x" });
    store.setSession("aaaaaa", "one");
    store.handOver("aaaaaa", "sol");
    store.handOver("aaaaaa", "opus"); // Before it had a session.
    store.setSession("aaaaaa", "two");
    assert.deepEqual(store.sessions("aaaaaa"), [{ model: "opus", session: "one" }, { model: "opus", session: "two" }]);
    store.forgetSession("aaaaaa", "one");
    assert.deepEqual(store.sessions("aaaaaa"), [{ model: "opus", session: "two" }]);
    store.forgetSession("aaaaaa", "two");
    assert.deepEqual(store.sessions("aaaaaa"), []);
  });
});
