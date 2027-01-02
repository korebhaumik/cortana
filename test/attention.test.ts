import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Attention } from "../src/hub/attention.ts";
import type { ListCard } from "../src/hub/chat.ts";
import { Habits } from "../src/hub/habits.ts";
import { Memory } from "../src/hub/memory.ts";
import { Notebook } from "../src/hub/notebook.ts";
import { redactor } from "../src/hub/text.ts";
import { HubStore } from "../src/store/hub-store.ts";
import { setUp, wordsOf } from "./helpers.ts";

const day = 86_400_000;
const now = new Date(2027, 0, 10, 11).getTime();

function fixture(t: Parameters<typeof setUp>[0]) {
  const store = new HubStore(":memory:");
  t.after(async () => store.close());
  const redact = redactor(["private-value"]);
  const notebook = new Notebook(store, redact);
  const alerts: ListCard[] = [];
  const habits = new Habits(store, new Memory("/nonexistent/memory.md", redact));
  const options = { store, notebook, habits, mayAct: () => true, redact, dependencies: () => ["aaaaaa"], alert: async (card: ListCard) => void alerts.push(card) };
  return { store, notebook, alerts, options, attention: new Attention(options) };
}

function data(card: ListCard, label: string) {
  const button = card.buttons?.find((entry) => entry.label === label);
  assert.ok(button && "id" in button);
  return button.id.slice(6);
}

describe("proactive assistance", () => {
  it("connects commands, the brief and the owner-only decision buttons", async (t) => {
    const { chat } = await setUp(t, {}, undefined, {}, { usage: async (id) => ({ id, limits: [] }) });
    const goal = await chat.command("track", { action: "add", kind: "goal", text: "Ship the release", next: "Check migrations" });
    assert.match(goal, /Ship the release/);
    assert.match(await chat.command("goals"), /Check migrations/);
    assert.match(await chat.command("brief"), /First.*Ship the release.*Check migrations/);
    assert.match(await chat.command("inbox"), /Ship the release/);
    const done = chat.listButtons.find(({ label }) => label === "Mark done")!;
    assert.match(await chat.pressListed(done, { userId: "stranger" }), /someone else/);
    assert.match(await chat.pressListed(done), /inbox is clear/);
    assert.match(await chat.command("goals"), /goal · done/);
    assert.match(await chat.command("proactive", { action: "pause" }), /paused/);
  });

  it("validates dates, searches decisions, redacts before storage and forgets", (t) => {
    const { notebook, store } = fixture(t);
    const add = { action: "add", kind: "decision", text: "Avoid retries because private-value", project: "demo" };
    assert.match(notebook.command({ ...add, due: "2027-02-30T09:00" }), /real local/);
    assert.match(notebook.command({ ...add, task: "absent" }), /don't know/);
    notebook.command(add);
    assert.doesNotMatch(store.setting("notebook")!, /private-value/);
    assert.match(notebook.command({ action: "list", text: "retries", project: "demo" }), /hidden/);
    const id = notebook.entries()[0]!.id;
    notebook.command({ action: "forget", id });
    assert.deepEqual(notebook.context(), []);
  });

  it("respects quiet hours, hub ownership, pause, deduplication and daily limits", async (t) => {
    const { notebook, alerts, attention, options } = fixture(t);
    for (let n = 0; n < 4; n++) notebook.apply({ action: "add", kind: "commitment", text: "Follow up " + n }, "chat", now - 5 * day);
    await attention.check(now - 4 * 3_600_000);
    await new Attention({ ...options, mayAct: () => false }).check(now);
    attention.preferences("pause");
    await attention.check(now);
    assert.equal(alerts.length, 0);
    attention.preferences("resume");
    for (let n = 0; n < 5; n++) await new Attention(options).check(now);
    assert.equal(new Set(alerts.map(wordsOf)).size, 3);
    await attention.check(now + day);
    await attention.check(now + day);
    assert.equal(alerts.length, 4);
  });

  it("learns once, snoozes, and ignores a stale completion after a goal changes", (t) => {
    const { notebook, attention } = fixture(t);
    notebook.apply({ action: "add", kind: "goal", text: "Ship", due: "2027-01-10T15:00" }, "chat", now);
    const first = attention.inbox("", now);
    const id = notebook.entries()[0]!.id;
    notebook.apply({ action: "update", id, next: "Check logs" }, "chat", now + 5);
    assert.match(wordsOf(attention.inbox(data(first, "Mark done"), now)), /Check logs/);
    const later = data(attention.inbox("", now), "Later (24h)");
    assert.match(wordsOf(attention.inbox(later, now)), /clear/);
    const useful = data(attention.inbox("", now + day), "Useful");
    attention.inbox(useful, now + day);
    attention.inbox(useful, now + day);
    assert.match(attention.preferences(), /goal \+1/);
    assert.match(attention.preferences("reset"), /none yet/);
  });

  it("honors a snooze across a deadline and retries failed delivery", async (t) => {
    const { alerts, options, attention, notebook } = fixture(t);
    notebook.apply({ action: "add", kind: "goal", text: "Launch", due: "2027-01-10T15:00" }, "chat", now);
    await assert.rejects(new Attention({ ...options, alert: async () => { throw new Error("offline"); } }).check(now));
    await attention.check(now);
    attention.inbox(data(alerts[0]!, "Later (24h)"), now);
    await attention.check(now + 6 * 3_600_000);
    assert.equal(alerts.length, 1);
    await attention.check(now + day);
    assert.match(wordsOf(alerts[1]!), /overdue/);
  });

  it("adjusts future rankings without closing the underlying commitment", (t) => {
    const { notebook, attention } = fixture(t);
    notebook.apply({ action: "add", kind: "commitment", text: "Call Ben" }, "chat", now);
    attention.inbox(data(attention.inbox("", now), "Useful"), now);
    notebook.apply({ action: "add", kind: "commitment", text: "Call Jim" }, "chat", now);
    notebook.apply({ action: "add", kind: "goal", text: "Launch" }, "chat", now);
    assert.match(wordsOf(attention.inbox("", now)), /Call Jim/);
    attention.preferences("reset");
    assert.match(wordsOf(attention.inbox("", now)), /Launch/);
    assert.ok(notebook.entries().every(({ state }) => state === "open"));
  });

  it("finds blocked chains and clusters of failures and reevaluates linked work", async (t) => {
    const { store, notebook, attention } = fixture(t);
    for (const id of ["aaaaaa", "bbbbbb"]) {
      store.add({ id, project: "demo", host: "air", prompt: id, title: id, model: "haiku", reasoning: "medium", kind: "light", review_of: null, thread_id: id, status_id: id });
      store.setState(id, "failed");
    }
    assert.match(attention.focus()!, /1 waiting on this.*\n.*2 failures/);
    notebook.command({ action: "add", kind: "goal", text: "Rollout", task: "aaaaaa" });
    store.setState("aaaaaa", "done");
    assert.match(attention.focus()!, /Verify the result/);
    store.setState("aaaaaa", "running");
    assert.doesNotMatch(attention.focus()!, /Verify|2 failures/);
  });

  for (const label of ["Useful", "Dismiss"]) {
    it(`still warns of a deadline after ${label}`, async (t) => {
      const { alerts, attention, notebook } = fixture(t);
      notebook.apply({ action: "add", kind: "commitment", text: "File taxes", due: "2027-01-20T15:00" }, "chat", now);
      attention.inbox(data(attention.inbox("", now), label), now);
      for (let n = 0; n < 9; n++) await attention.check(now + n * day);
      assert.equal(alerts.length, 0);
      await attention.check(now + 10 * day); // Four hours before.
      await attention.check(now + 10 * day);
      assert.equal(alerts.length, 1);
      attention.inbox(data(alerts[0]!, label), now + 10 * day);
      assert.match(wordsOf(attention.inbox("", now + 10 * day)), /clear/);
      await attention.check(now + 11 * day);
      await attention.check(now + 11 * day);
      assert.equal(alerts.length, 2);
      assert.match(wordsOf(alerts[1]!), /overdue/);
      attention.inbox(data(alerts[1]!, label), now + 11 * day);
      await attention.check(now + 12 * day);
      assert.equal(alerts.length, 2);
    });
  }

  it("reports a cluster of failures again only after a new one", async (t) => {
    const { store, alerts, attention } = fixture(t);
    const fail = (id: string, at: number) => {
      t.mock.timers.setTime(at);
      if (!store.get(id)) store.add({ id, project: "demo", host: "air", prompt: id, title: id, model: "haiku", reasoning: "medium", kind: "light", review_of: null, thread_id: id, status_id: id });
      store.setState(id, "failed");
    };
    t.mock.timers.enable({ apis: ["Date"], now });
    const hour = 3_600_000;
    for (const [n, id] of ["one", "two", "three", "four"].entries()) fail(id, now - (4 - n) * hour);
    await attention.check(now);
    assert.match(wordsOf(alerts[0]!), /4 failures/);
    attention.inbox(data(alerts[0]!, "Dismiss"), now);
    store.setState("four", "running"); // The latest one runs again.
    await attention.check(now);
    await attention.check(now - 4 * hour + day + 1); // The first one is too old to count.
    assert.equal(alerts.length, 1);
    fail("four", now + 21 * hour);
    await attention.check(now + 21 * hour);
    assert.equal(alerts.length, 2);
  });

  it("keeps a linked commitment snoozed while its task makes progress", (t) => {
    const { store, notebook, attention } = fixture(t);
    store.add({ id: "cccccc", project: "demo", host: "air", prompt: "x", title: "x", model: "haiku", reasoning: "medium", kind: "light", review_of: null, thread_id: "c", status_id: "c" });
    notebook.apply({ action: "add", kind: "commitment", text: "Call Ben", task: "cccccc" });
    attention.inbox(data(attention.inbox(), "Later (24h)"));
    for (const state of ["running", "queued", "running"] as const) {
      store.setState("cccccc", state);
      assert.match(wordsOf(attention.inbox()), /clear/);
    }
    store.setState("cccccc", "done");
    assert.match(wordsOf(attention.inbox()), /Verify the result/);
  });
});
