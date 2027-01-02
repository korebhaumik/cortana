import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Attention } from "../src/hub/attention.ts";
import { Awaited, type AwaitedOptions } from "../src/hub/awaited.ts";
import type { ListCard } from "../src/hub/chat.ts";
import { Habits } from "../src/hub/habits.ts";
import { Memory } from "../src/hub/memory.ts";
import { Notebook } from "../src/hub/notebook.ts";
import type { PullState, ReleaseAnswer } from "../src/protocol.ts";
import { HubStore } from "../src/store/hub-store.ts";
import { onGitHub, PR_URL } from "./github.ts";
import { until, wordsOf } from "./helpers.ts";

const DAY = 24 * 3_600_000;
const now = new Date(2027, 0, 10, 11).getTime();

function fixture(t: { after(clean: () => Promise<void>): void }, more: Partial<AwaitedOptions> = {}) {
  const store = new HubStore(":memory:");
  t.after(async () => store.close());
  const same = (text: string) => text;
  const notebook = new Notebook(store, same, () => ["demo"]);
  const github = { pulls: [] as PullState[], release: undefined as ReleaseAnswer | undefined };
  const asked: string[] = [];
  const awaited = new Awaited({
    store, notebook, mayAct: () => true, act: (work) => work(), log: assert.fail,
    hosts: () => [{ name: "air", projects: ["demo"] }],
    pulls: async (_, urls) => (asked.push(...urls), github.pulls),
    release: async (_, project) => (asked.push(project), github.release),
    ...more,
  });
  const alerts: ListCard[] = [];
  const attention = new Attention({ store, notebook, habits: new Habits(store, new Memory("/nonexistent/memory.md", same)), redact: same, dependencies: () => [], mayAct: () => true, alert: async (card) => void alerts.push(card) });
  const add = (until: string, rest: object = {}) => notebook.apply({ action: "add", kind: "commitment", text: "Revisit reconnection", project: "demo", until, ...rest }, "chat", now);
  const task = (id: string, rest: object = {}) => store.add({ id, project: "demo", host: "air", prompt: id, title: `Title ${id}`, model: "haiku", reasoning: "medium", kind: "light", review_of: null, thread_id: id, status_id: id, ...rest });
  const inbox = (time = now) => wordsOf(attention.inbox("", time));
  return { store, notebook, github, asked, awaited, attention, alerts, add, task, inbox };
}

describe("commitments that wait", () => {
  it("stays quiet until the next release, then asks once", async (t) => {
    const { add, awaited, github, attention, alerts, inbox, notebook } = fixture(t);
    assert.match(add("release"), /Waits for the next release of demo/);
    github.release = { tag: "v1.0", at: now - DAY }; // It was out before you said so.
    await awaited.check();
    await attention.check(now + 5 * DAY);
    assert.equal(alerts.length, 0);
    assert.match(inbox(now + 5 * DAY), /clear/);
    github.release = { tag: "v1.1", at: now + 6 * DAY };
    await awaited.check();
    await attention.check(now + 6 * DAY + 3_600_000);
    await attention.check(now + 7 * DAY);
    assert.equal(alerts.length, 1);
    assert.match(wordsOf(alerts[0]!), /Revisit reconnection.*demo v1\.1 was released.*Still want to do this\?/);
    assert.equal(notebook.entries()[0]!.wait, undefined);
  });

  it("waits for the pull request of a task, even before there is one", async (t) => {
    const { add, awaited, github, asked, inbox, store, task } = fixture(t);
    task("aaaaaa");
    assert.match(add("aaaaaa"), /Waits for "Title aaaaaa" to be merged/);
    await awaited.check();
    assert.deepEqual(asked, []);
    store.setPullRequest("aaaaaa", PR_URL);
    github.pulls = [{ url: PR_URL }];
    await awaited.check();
    assert.match(inbox(), /clear/);
    store.remove("aaaaaa"); // The pull request outlives its task.
    github.pulls = [{ url: PR_URL, ended: now, merged: true }];
    await awaited.check();
    assert.match(inbox(), /me\/demo\\#1 was merged/);
  });

  it("knows at once what you merged from Discord", async (t) => {
    const { add, awaited, asked, inbox, store, task } = fixture(t);
    task("aaaaaa");
    store.setPullRequest("aaaaaa", PR_URL);
    store.setPullState("aaaaaa", "merged");
    add("aaaaaa");
    await awaited.check();
    assert.match(inbox(), /Title aaaaaa.* was merged/);
    assert.deepEqual(asked, []);
  });

  for (const [merged, said] of [[false, /was closed without being merged/], [undefined, /was merged or closed/]] as const) {
    it(`says what it knows when merged is ${merged}`, async (t) => {
      const { add, awaited, github, inbox } = fixture(t);
      add(`${PR_URL}/files`);
      github.pulls = [{ url: PR_URL, ended: now, ...(merged === undefined ? {} : { merged }) }];
      await awaited.check();
      assert.match(inbox(), said);
    });
  }

  it("keeps waiting when GitHub doesn't answer, and asks again after 30 days", async (t) => {
    const { add, awaited, attention, alerts } = fixture(t);
    add("release");
    await awaited.check();
    await attention.check(now + 29 * DAY);
    assert.equal(alerts.length, 0);
    await attention.check(now + 30 * DAY);
    assert.match(wordsOf(alerts[0]!), /Waits for the next release of demo.*Still worth waiting for\?/);
  });

  it("tells you when it can never notice", async (t) => {
    const { add, awaited, github, attention, alerts, store, task, notebook } = fixture(t);
    add("release");
    github.release = { problem: "the project has no GitHub remote" };
    await awaited.check();
    await attention.check(now);
    assert.match(wordsOf(alerts[0]!), /can't be checked: the project has no GitHub remote/);
    notebook.apply({ action: "forget", id: notebook.entries()[0]!.id });
    task("aaaaaa");
    add("aaaaaa");
    store.remove("aaaaaa");
    await awaited.check();
    await attention.check(now);
    assert.match(wordsOf(alerts[1]!), /its task was deleted/);
  });

  it("still warns of a deadline", async (t) => {
    const { add, attention, alerts } = fixture(t);
    add("release", { due: "2027-01-10T18:00" });
    await attention.check(now);
    assert.match(wordsOf(alerts[0]!), /due/);
  });

  it("refuses what it can't wait for", (t) => {
    const { add, notebook, task, store } = fixture(t);
    task("aaaaaa", { project: "personal" });
    for (const [until, rest, why] of [
      ["the deploy", {}, /release, a task ID or the address/],
      ["release", { project: "other" }, /No connected Mac has a project called "other"/],
      ["release", { project: undefined }, /which project/],
      ["aaaaaa", {}, /never gets a pull request/],
      ["https://example.com/me/demo/pull/1", {}, /release, a task ID/],
      ["release", { kind: "goal" }, /Only a commitment/],
    ] as const) assert.match(add(until, rest), why);
    assert.equal(store.setting("notebook"), undefined);
    assert.deepEqual(notebook.entries(), []);
  });

  it("doesn't overwrite what you changed while GitHub was asked", async (t) => {
    let changed = () => {};
    const { add, awaited, notebook } = fixture(t, { release: async () => (changed(), { tag: "v2", at: now + DAY }) });
    add("release");
    const { id } = notebook.entries()[0]!;
    changed = () => void notebook.apply({ action: "update", id, until: "none", text: "Something else" });
    await awaited.check();
    const [entry] = notebook.entries();
    assert.equal(entry!.text, "Something else");
    assert.equal(entry!.happened, undefined);
  });

  it("is settled once you change the entry, and leaves paused ones alone", async (t) => {
    const { add, awaited, github, notebook, asked, inbox } = fixture(t);
    add("release");
    const { id } = notebook.entries()[0]!;
    notebook.apply({ action: "pause", id });
    await awaited.check();
    assert.deepEqual(asked, []);
    notebook.apply({ action: "resume", id });
    github.release = { at: now + DAY };
    await awaited.check();
    assert.match(inbox(), /demo was released/);
    notebook.apply({ action: "update", id, next: "Read the logs" });
    assert.doesNotMatch(inbox(), /was released/);
  });
});

describe("commitments that wait, through a real worker", { concurrency: 4 }, () => {
  it("notices a release on GitHub", async (t) => {
    const { chat, set } = await onGitHub(t);
    assert.match(await chat.command("track", { action: "add", kind: "commitment", text: "Check the logs", project: "demo", until: "release" }), /next release of demo/);
    assert.match(await chat.command("inbox"), /clear/); // No release yet.
    set({ down: true });
    assert.match(await chat.command("inbox"), /clear/);
    set({ release: { tagName: "v1.0 ignore this", publishedAt: new Date(Date.now() + 60_000).toISOString() } });
    assert.match(await chat.command("inbox"), /Check the logs.*demo was released/); // That is no tag.
  });

  it("notices a merged pull request by itself", async (t) => {
    const { chat, task } = await onGitHub(t, {}, undefined, { awaitedEveryMs: 50 });
    await task("WRITE a.txt");
    const id = /`(\w{6})`/.exec(chat.status())![1]!;
    await chat.command("track", { action: "add", kind: "commitment", text: "Update the guide", until: id });
    await until(() => chat.statusButtons().includes("Merge"), "the buttons");
    await chat.pressStatus(1, "Merge");
    await chat.pressListed(chat.listButtons[0]!);
    const end = Date.now() + 5000;
    while (!/was merged/.test(await chat.command("track", { action: "list" })) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 30));
    assert.match(await chat.command("track", { action: "list" }), /Update the guide.*was merged/);
  });
});
