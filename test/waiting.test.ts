import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Waiting } from "../src/hub/waiting.ts";
import { HubStore } from "../src/store/hub-store.ts";
import { onGitHub, PR_URL } from "./github.ts";
import { setUp, until, wordsOf, type FakeChat } from "./helpers.ts";

const ASK = `ASK ${JSON.stringify({ question_0: { type: "string", title: "Color", oneOf: [{ const: "Red", title: "Red" }] } })}`;
const idOf = (chat: FakeChat, n = 1) => /`(\w{6})`/.exec(chat.status(n))![1]!;
const waiting = (chat: FakeChat, clear?: string) => chat.command("waiting", clear ? { clear } : {});
const NOTHING = "Nothing is waiting on you.";
const soon = { everyMs: 50, questionMs: 100, restMs: 100 };

describe("what waits on you", { concurrency: 5 }, () => {
  it("lists a question until you answer it, and doesn't let you clear it", async (t) => {
    const { chat } = await setUp(t);
    assert.equal(await waiting(chat), NOTHING);
    await chat.command("task", { project: "demo", prompt: ASK });
    await until(() => chat.cards.length === 1, "the question");
    assert.match(await waiting(chat), /^\*\*Waiting on you: 1\*\*\n❓ \*\*Questions\*\*\n\*\*ASK .*\*\*\n-# demo · `\w{6}` · <t:\d+:R>/);
    assert.deepEqual(chat.listButtons, [{ label: "Open", threadId: "thread-1" }]);
    assert.match(await waiting(chat, "all"), /needs an answer in <#thread-1>/);
    await chat.choose(1, "Red");
    await until(() => chat.said().includes("Got {"), "the answer");
    assert.match(await waiting(chat), /^Nothing is waiting on you\.\n\*\*Open sessions: 1\*\*\n📬 \*\*Finished\*\*/);
  });

  it("lists finished work until you go on with it, archive it or clear it, but not what you stopped", async (t) => {
    const { chat } = await setUp(t);
    for (const n of [1, 2, 3]) {
      await chat.command("task", { project: "demo", prompt: `SAY hi ${n}` });
      await until(() => chat.said(n).includes("✅"), `task ${n}`);
    }
    assert.match(await waiting(chat), /Open sessions: 3/);
    assert.match(await waiting(chat, `${idOf(chat, 1)}, nope`), new RegExp(`Took \`${idOf(chat, 1)}\` off the list\\.\\n\`nope\` isn't on the list`));
    await chat.command("archive", { task: idOf(chat, 2) });
    const left = await waiting(chat);
    assert.match(left, /Open sessions: 1/);
    assert.ok(left.includes(idOf(chat, 3)));

    await chat.reply("thread-3", "HANG");
    await until(() => chat.status(3).startsWith("⚙️"), "the task to go on");
    assert.equal(await waiting(chat), NOTHING);
    await chat.command("stop", { task: idOf(chat, 3) });
    await until(() => chat.status(3).includes("Stopped"), "the stop");
    assert.equal(await waiting(chat), NOTHING);
  });

  it("clears a task from its button, but not what it did since", async (t) => {
    const { chat } = await setUp(t);
    for (const n of [1, 2]) {
      await chat.command("task", { project: "demo", prompt: `SAY hi ${n}` });
      await until(() => chat.said(n).includes("✅"), `task ${n}`);
    }
    assert.match(await waiting(chat), /<#thread-1>\n-# demo · /);
    const [one, two] = chat.listButtons;
    assert.deepEqual([one!.label, two!.label], ["Clear", "Clear"]);
    assert.match(await chat.pressListed(one!, { userId: "stranger" }), /someone else/);
    const left = await chat.pressListed(one!);
    assert.match(left, /Open sessions: 1/);
    assert.ok(left.includes("<#thread-2>") && !left.includes("<#thread-1>"), left);
    await chat.reply("thread-2", "SAY more");
    await until(() => chat.said(2).split("✅").length === 3, "the second answer");
    assert.match(await chat.pressListed(two!), /Open sessions: 1/);
    assert.equal(await chat.pressListed(chat.listButtons[0]!), NOTHING);
  });

  it("lists a draft pull request until it is merged", async (t) => {
    const { chat, set, task } = await onGitHub(t);
    await task("WRITE a.txt");
    await until(() => chat.said().includes("Open pull request"), "the pull request");
    const shown = await waiting(chat);
    assert.match(shown, /🔀 \*\*Draft pull requests\*\*/);
    assert.ok(shown.includes(`[Pull request](<${PR_URL}>)`), shown);
    assert.doesNotMatch(shown, /couldn't check/);
    set({ pr: "MERGED", closedAt: "2020-01-01T00:00:00Z" }); // Work that came after that was never published.
    assert.match(await waiting(chat), /📬 \*\*Finished\*\*/);
    set({ pr: "MERGED" });
    assert.equal(await waiting(chat), NOTHING);
    set({});
    assert.equal(await waiting(chat), NOTHING);
  });

  it("says so when GitHub can't be asked, and only reminds you once it can", async (t) => {
    const { chat, set, task } = await onGitHub(t, {}, undefined, { nudges: { ...soon, restMs: 1000 } });
    await task("WRITE a.txt");
    await until(() => chat.said().includes("Open pull request"), "the pull request");
    set({ down: true });
    assert.match(await waiting(chat), /🔀 [^]*couldn't check every pull request/);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.deepEqual(chat.alerts, []);
    set({});
    await until(() => chat.alerts.length === 1, "the reminder");
    assert.match(chat.alerts[0]!, /^📬 These sessions finished a while ago/);
  });

  it("reminds you once, and pings only for a question", async (t) => {
    const { chat } = await setUp(t, {}, undefined, { nudges: soon });
    await chat.command("task", { project: "demo", prompt: ASK });
    await until(() => chat.alerts.length === 1, "the reminder about the question");
    assert.match(chat.alerts[0]!, /^🔔 ⏳ Still waiting for your answer:\n- `\w{6}`/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(chat.alerts.length, 1);
    await chat.choose(1, "Red");
    await until(() => chat.alerts.length === 2, "the reminder about the result");
    assert.match(chat.alerts[1]!, /^📬 These sessions finished a while ago/);
  });

  it("leaves the rest to a regular brief, but still reminds you of a question", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cortana-waiting-"));
    const store = new HubStore(join(dir, "hub.db"));
    const alerts: string[] = [];
    const list = new Waiting({ store, pulls: async () => [], alert: async (text) => void alerts.push(text), hasBrief: () => true, redact: (text) => text, mayAct: () => true, act: (work) => work(), log: () => {}, everyMs: 20, questionMs: 0, restMs: 0 });
    t.after(async () => {
      await list.close();
      store.close();
      rmSync(dir, { recursive: true });
    });
    for (const id of ["aaaaaa", "bbbbbb"]) store.add({ id, project: "demo", host: "air", prompt: id, title: id, model: "haiku", reasoning: "medium", kind: "light", review_of: null, thread_id: id, status_id: id });
    store.setState("aaaaaa", "done");
    store.setQuestion("bbbbbb", "q");
    list.start();
    await until(() => alerts.length > 0, "the reminder");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(alerts.length, 1);
    assert.match(alerts[0]!, /bbbbbb/);
  });

  it("counts only what can't go on without you as waiting", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "cortana-waiting-"));
    const store = new HubStore(join(dir, "hub.db"));
    const alerts: string[] = [];
    const list = new Waiting({ store, pulls: async () => [], alert: async (text) => void alerts.push(text), redact: (text) => text, mayAct: () => true, act: (work) => work(), log: () => {}, everyMs: 20, restMs: 0 });
    t.after(async () => {
      await list.close();
      store.close();
      rmSync(dir, { recursive: true });
    });
    for (const id of ["finish", "failed", "asking"]) store.add({ id, project: "demo", host: "air", prompt: id, title: id, model: "haiku", reasoning: "medium", kind: "light", review_of: null, thread_id: id, status_id: id });
    store.setState("finish", "done");
    assert.equal((await list.forBrief()).any, false);
    assert.match(wordsOf(await list.forBrief()), /^✅ Nothing is waiting on you\.\n\*\*Open sessions: 1\*\*\n✅ \*\*finish\*\*/);
    store.setState("failed", "failed");
    store.setQuestion("asking", "q");
    const brief = await list.forBrief();
    assert.equal(brief.any, true);
    assert.match(wordsOf(brief), /^\*\*Waiting on you: 2\*\*\n[^\n]*asking[^]*failed[^]*\n\*\*Open sessions: 1\*\*\n✅ \*\*finish\*\*/);
    for (const text of [wordsOf(await list.card()), await list.list()]) assert.match(text, /^\*\*Waiting on you: 2\*\*\n❓[^]*⚠️[^]*\n\*\*Open sessions: 1\*\*\n📬/);
    list.start();
    await until(() => alerts.length > 0, "the reminder");
    assert.match(alerts[0]!, /^⏳ These have been waiting[^]*failed[^]*\n📬 These sessions finished[^]*finish/);
  });

  it("asks you about a review, and is done when you leave it at that", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt" });
    await chat.choose(1, "Review");
    await until(() => chat.cards.some(({ buttons }) => buttons.some(({ label }) => label === "Not now")), "the review");
    assert.match(await waiting(chat), /Open sessions: 1/);
    await chat.choose(chat.cards.length, "Not now");
    assert.equal(await waiting(chat), NOTHING);
  });
});
