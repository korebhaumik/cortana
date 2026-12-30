import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { HubStore } from "../src/store/hub-store.ts";
import { WorkerStore } from "../src/store/worker-store.ts";
import { AgentSession, nextText } from "../src/agents/session.ts";
import { connected, disconnected, FAKE_AGENTS, setUp, until } from "./helpers.ts";

const idOf = (status: string) => /`(\w{6})`/.exec(status)![1]!;

describe("reviews", { concurrency: 4 }, () => {
  it("reviews finished work and sends the findings back, even after a restart", async (t) => {
    const env = await setUp(t);
    const { chat, git } = env;
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt" });
    await until(() => chat.cards.length === 1, "the Review button");
    assert.equal(chat.cards[0]!.thread, "thread-1");

    const port = env.hub.port;
    await env.hub.close();
    env.hub = await env.startHub(port);
    await connected(chat);
    assert.match(await chat.choose(1, "Review", { userId: "stranger" }), /someone else/);
    assert.match(await chat.press(1, chat.cards[0]!.buttons[0]!.id, { messageId: "card-9" }), /already closed/);
    const button = chat.cards[0]!.buttons[0]!.id;
    const presses = await Promise.all([chat.press(1, button), chat.press(1, button)]);
    assert.equal(presses.filter((answer) => /^Started/.test(answer)).length, 1); // A double press counts once.

    // Sol reviews what Opus wrote. It was refused an edit, and still finished.
    await until(() => chat.cards.length === 2, "the findings");
    assert.match(chat.said(), /sol is reviewing this[^]*codex carried on/);
    assert.equal(chat.threads.size, 1);
    assert.deepEqual(chat.cards[0]!.buttons, []);
    assert.doesNotMatch(git("branch", "--list"), /review/);

    assert.equal(await chat.choose(2, "Send to author"), "Sent.");
    await until(() => chat.said().includes("Wrote fix.txt"), "the author's fix");
    await until(() => chat.cards.length === 3, "a new Review button");
    const branch = /`(feat\/[^`]+)`/.exec(chat.status())![1]!;
    assert.match(git("log", "--format=%s", branch), /add fix.txt[^]*add a.txt/);

    // The same reviewer looks again, at the new commit only.
    assert.match(await chat.choose(3, "Review"), /^Started `\w+` again/);
    await until(() => chat.cards.length === 4, "the second findings");
    assert.match(chat.said(), /codex looked again: feat: add fix.txt/);
    const sessions = new DatabaseSync(join(env.dir, "worker.db"), { readOnly: true, timeout: 5000 });
    t.after(() => sessions.close());
    assert.equal(sessions.prepare("SELECT count(*) AS n FROM tasks WHERE review IS NOT NULL").get()!.n, 1);
    assert.equal(chat.threads.size, 1);
    await chat.choose(4, "Not now");

    // Going on with the task closes buttons about the earlier version.
    await chat.reply("thread-1", "SAY more");
    await until(() => /moved on|Review/.test(chat.cards[2]!.text), "the old button to close");
  });

  it("starts a new review for another model, and after one that broke off", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt" });
    await chat.choose(1, "Review");
    await chat.choose(2, "Send to author");
    await until(() => chat.cards.length === 3, "a new Review button");
    // The reviewer's copy is gone, so continuing fails and the next press starts over.
    const db = new DatabaseSync(join(dir, "worker.db"), { readOnly: true, timeout: 5000 });
    const { path } = db.prepare("SELECT path FROM tasks WHERE review IS NOT NULL").get()!;
    db.close();
    rmSync(String(path), { recursive: true });
    assert.match(await chat.choose(3, "Review"), /again/);
    await until(() => chat.cards.length === 4, "another try");
    assert.match(await chat.choose(4, "Review"), /^Started `\w+` on/);
    await until(() => chat.cards.length === 5, "the findings of a new reviewer");
    assert.equal(chat.said().match(/codex carried on/g)!.length, 2);
  });

  it("has another model review Sol's work, and keeps it from writing", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt", model: "sol" });
    await until(() => chat.said().includes("Branch"), "the task");
    assert.equal(chat.cards.length, 0); // Only heavy work gets the button.
    await chat.command("task", { project: "demo", prompt: "WRITE b.txt" });
    await chat.choose(1, "Review");
    await until(() => chat.said(2).includes("carried on"), "the review");
    const id = idOf(chat.status(2));
    assert.ok(!existsSync(join(dir, "worktrees", "demo", id, "reviewed.txt")));
  });

  it("lets a Claude reviewer read outside its copy, but not run what could change something", async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "cortana-reviewer-"));
    let text = "";
    const session = await AgentSession.open({ agent: FAKE_AGENTS.claude, cwd, settings: {}, readOnly: true, onUpdate: (update) => (text = nextText(text, update)) });
    t.after(async () => {
      await session.close();
      rmSync(cwd, { recursive: true, force: true });
    });
    await session.prompt("READ /elsewhere/notes.md");
    assert.equal(text, "It read that.");
    // The command's title imitates a read.
    await session.prompt("SNEAK Read /elsewhere/notes.md");
    assert.equal(text, "Refused.");
  });

  it("offers the review again if the Mac is away", async (t) => {
    const env = await setUp(t);
    await env.chat.command("task", { project: "demo", prompt: "WRITE a.txt" });
    await until(() => env.chat.cards.length === 1, "the button");
    await env.worker.close();
    await disconnected(env.chat);
    assert.match(await env.chat.choose(1, "Review"), /No worker is connected/);
    await until(() => env.chat.cards.length === 2 && env.chat.cards[1]!.buttons.length === 1, "a new button");
  });

  it("adds what is new to databases from the version before", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cortana-old-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const hub = join(dir, "hub.db");
    const old = new DatabaseSync(hub);
    old.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, host TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT NOT NULL,
      reasoning TEXT NOT NULL, state TEXT NOT NULL, branch TEXT, thread_id TEXT NOT NULL UNIQUE, status_id TEXT NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, stopping INTEGER NOT NULL DEFAULT 0);
      INSERT INTO tasks VALUES ('abc123', 'demo', 'air', 'x', 'opus', 'medium', 'done', 'feat/x', 't', 's', 4, 1, 0)`);
    old.close();
    for (let n = 0; n < 2; n++) {
      const store = new HubStore(hub);
      assert.deepEqual([store.get("abc123")?.kind, store.get("abc123")?.review_of], ["heavy", null]);
      store.close();
    }
    const worker = join(dir, "worker.db");
    const before = new DatabaseSync(worker);
    before.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, project TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT NOT NULL, reasoning TEXT NOT NULL,
      state TEXT NOT NULL, branch TEXT, path TEXT, base TEXT, session_id TEXT, seq INTEGER NOT NULL DEFAULT 0,
      wanted TEXT NOT NULL, pending TEXT, place INTEGER NOT NULL DEFAULT 0)`);
    before.close();
    const store = new WorkerStore(worker);
    store.add({ id: "abc124", project: "demo", prompt: "x", model: "sol", reasoning: "high", wanted: "feat/x" }, { review: { task: "abc123" } });
    assert.deepEqual(JSON.parse(store.get("abc124")!.review!), { task: "abc123" });
    store.close();
  });
});
