import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Attention } from "../src/hub/attention.ts";
import type { ListCard } from "../src/hub/chat.ts";
import { Habits, type Activity } from "../src/hub/habits.ts";
import { MAX_FACTS, Memory } from "../src/hub/memory.ts";
import { Notebook } from "../src/hub/notebook.ts";
import { HubStore } from "../src/store/hub-store.ts";
import { onGitHub } from "./github.ts";
import type { HubOptions } from "../src/hub/hub.ts";
import { connected, FAKE_AGENTS, setUp, until, wordsOf } from "./helpers.ts";

type Test = Parameters<typeof setUp>[0];
const MORNING = "The user usually reviews pull requests in the morning";
const EVENING = "The user usually reviews pull requests in the evening";

/** A local time in January 2027, or later for higher days. The 4th is a Monday. */
const at = (day: number, hour = 9) => new Date(2027, 0, day, hour, 30).getTime();
const now = at(15, 11);

function fixture(t: Test) {
  const dir = mkdtempSync(join(tmpdir(), "cortana-habits-"));
  const file = join(dir, "memory.md");
  const store = new HubStore(":memory:");
  t.after(async () => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const redact = (text: string) => text;
  const memory = new Memory(file, redact);
  const habits = new Habits(store, memory);
  const alerts: ListCard[] = [];
  const attention = new Attention({ store, notebook: new Notebook(store, redact), habits, redact, dependencies: () => [], mayAct: () => true, alert: async (card) => void alerts.push(card) });
  const did = (days: number[], hour = 9, activity: Activity = "review") => days.forEach((day) => habits.note(activity, at(day, hour)));
  const facts = (time = now) => habits.found(time).map(({ fact }) => fact);
  return { file, store, memory, habits, attention, alerts, did, facts };
}

const WEEKDAYS = [4, 5, 6, 11, 12];

function press(attention: Attention, card: ListCard, label: string, time = now): string {
  const button = card.buttons?.find((each) => each.label === label);
  assert.ok(button && "id" in button, `no button ${label}`);
  return wordsOf(attention.inbox(button.id.slice("inbox:".length), time));
}

describe("noticing habits", () => {
  it("needs five days in more than one week", (t) => {
    const { did, facts } = fixture(t);
    did([4, 5, 6, 7, 8]);
    assert.deepEqual(facts(), []);
    did([11]);
    assert.deepEqual(facts(), [MORNING]);
  });

  it("counts a busy morning once", (t) => {
    const { did, facts, store } = fixture(t);
    did([4, 4, 4, 11, 11, 12]);
    assert.deepEqual(facts(), []);
    assert.equal(JSON.parse(store.setting("habits")!).seen.length, 3);
  });

  it("sees no pattern in what happens all day long", (t) => {
    const { did, facts } = fixture(t);
    for (const hour of [9, 14, 19]) did(WEEKDAYS, hour);
    assert.deepEqual(facts(), []);
  });

  it("keeps activities apart, and counts after midnight as the night before", (t) => {
    const { did, facts } = fixture(t);
    did(WEEKDAYS);
    did([4, 5, 6], 23, "task");
    did([8, 12, 13], 1, "task"); // The nights of the 7th, 11th and 12th.
    did([5], 1, "task"); // The same night as the 4th.
    assert.deepEqual(facts(), [MORNING, "The user usually starts tasks at night"]);
  });

  it("finds a weekday after four weeks", (t) => {
    const { did, facts } = fixture(t);
    const fridays = [1, 8, 15, 22];
    fridays.forEach((day, n) => did([day], [9, 14, 19, 9][n]));
    assert.deepEqual(facts(at(22, 20)), ["The user usually reviews pull requests on Fridays"]);
  });

  it("drops what is older than six weeks", (t) => {
    const { did, facts, habits, store } = fixture(t);
    did(WEEKDAYS);
    assert.deepEqual(facts(at(60)), []);
    habits.note("brief", at(60));
    assert.equal(JSON.parse(store.setting("habits")!).seen.length, 1);
  });
});

describe("asking about a habit", () => {
  it("asks once, and saves only after a yes", async (t) => {
    const { attention, alerts, did, memory } = fixture(t);
    did(WEEKDAYS);
    await attention.check(now);
    await attention.check(now);
    assert.equal(alerts.length, 1);
    assert.match(wordsOf(alerts[0]!), /reviewed pull requests on 5 days in the last 6 weeks, always in the morning\.\nSave this as a habit\?/);
    assert.deepEqual(alerts[0]!.buttons!.map(({ label }) => label), ["Yes, save it", "Later (24h)", "No"]);
    assert.deepEqual(memory.facts(), []);
    assert.match(press(attention, alerts[0]!, "Yes, save it"), /^Saved: The user usually reviews/);
    assert.deepEqual(memory.facts(), [MORNING]);
    assert.match(press(attention, alerts[0]!, "Yes, save it"), /question is closed/);
    assert.match(wordsOf(attention.inbox("", now)), /clear/);
    assert.deepEqual(memory.facts(), [MORNING]);
  });

  it("doesn't ask again after a no, until a reset", (t) => {
    const { attention, did, facts, memory } = fixture(t);
    did(WEEKDAYS);
    press(attention, attention.inbox("", now), "No");
    did([13, 14]);
    assert.deepEqual(facts(), []);
    assert.deepEqual(memory.facts(), []);
    attention.preferences("reset");
    assert.deepEqual(facts(), []); // It starts over from nothing.
    did(WEEKDAYS);
    assert.deepEqual(facts(), [MORNING]);
  });

  it("waits a day after Later, and never tops the brief", (t) => {
    const { attention, did } = fixture(t);
    did(WEEKDAYS);
    assert.equal(attention.focus(now), undefined);
    assert.match(press(attention, attention.inbox("", now), "Later (24h)"), /clear/);
    assert.match(wordsOf(attention.inbox("", now + 25 * 3_600_000)), /Save this as a habit/);
  });

  it("replaces a habit that changed, and leaves your other facts alone", (t) => {
    const { attention, habits, did, file, memory } = fixture(t);
    writeFileSync(file, `# Mine\n\n- ${MORNING}\n- The board means tackle\n`);
    did([25, 26, 27, 32, 33], 19);
    const time = at(33, 20);
    const card = attention.inbox("", time);
    assert.match(wordsOf(card), /It replaces: .*in the morning/);
    press(attention, card, "Yes, save it", time);
    assert.deepEqual(memory.facts(), ["The board means tackle", EVENING]);
    assert.match(readFileSync(file, "utf8"), /^# Mine/);
    assert.deepEqual(habits.found(time), []);
  });

  it("says so when memory is full, and can still be answered later", (t) => {
    const { attention, did, memory } = fixture(t);
    for (let n = 0; n < MAX_FACTS; n++) memory.add(`Fact ${n}`);
    did(WEEKDAYS);
    const card = attention.inbox("", now);
    assert.match(press(attention, card, "Yes, save it"), /Memory is full/);
    memory.forget("Fact 0");
    memory.forget("fact 59");
    assert.match(press(attention, card, "Yes, save it"), /^Saved/);
  });
});

/** Gives the hub a history, as if you had done this on earlier days. */
function pretend(dir: string, activity: Activity) {
  const store = new HubStore(join(dir, "hub.db"));
  const habits = new Habits(store, new Memory(join(dir, "memory.md"), (text) => text));
  for (let n = 10; n >= 1; n--) {
    const date = new Date();
    date.setDate(date.getDate() - n);
    date.setHours(9, 0, 0, 0);
    habits.note(activity, date.getTime());
  }
  store.close();
}
const seen = (dir: string): string[] => {
  const store = new HubStore(join(dir, "hub.db"));
  const activities = JSON.parse(store.setting("habits") ?? '{"seen":[]}').seen.map(({ activity }: { activity: string }) => activity);
  store.close();
  return activities;
};

describe("habits in the hub", { concurrency: 4 }, () => {
  it("saves from the inbox for its owner only, and doesn't ask again once you forget it", async (t) => {
    const { chat, dir } = await setUp(t);
    pretend(dir, "brief");
    assert.match(await chat.command("inbox"), /You asked for a brief on 10 days/);
    const yes = chat.listButtons.find(({ label }) => label === "Yes, save it")!;
    assert.match(await chat.pressListed(yes, { userId: "stranger" }), /someone else/);
    assert.match(await chat.command("memory"), /haven't saved/);
    assert.match(await chat.pressListed(yes), /^Saved/);
    assert.match(await chat.command("memory"), /asks for a brief in the morning/);
    assert.match(await chat.command("forget", { fact: "brief" }), /^Forgot/);
    assert.match(await chat.command("inbox"), /clear/);
  });

  it("notes the tasks you start, the plans you approve and the briefs you ask for", async (t) => {
    const { chat, dir } = await setUp(t, {}, undefined, {}, { usage: async (id) => ({ id, limits: [] }) });
    assert.match(await chat.command("task", { project: "nowhere", prompt: "x" }), /nowhere/);
    assert.deepEqual(seen(dir), []);
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt", plan: "true" });
    assert.deepEqual(seen(dir), ["task"]);
    await chat.choose(1, "Build it");
    await chat.command("brief");
    assert.deepEqual(seen(dir), ["task", "plan", "brief"]);
  });

  it("notes a review when you look at a pull request to merge it", async (t) => {
    const { chat, dir, task } = await onGitHub(t);
    await task("WRITE a.txt");
    await until(() => chat.statusButtons().includes("Merge"), "the buttons");
    await chat.pressStatus(1, "Merge");
    assert.ok(seen(dir).includes("review"));
  });

  it("counts what you ask Cortana for, but not the follow-ups it noted for itself", async (t) => {
    const options: Partial<HubOptions> = { scheduleEveryMs: 20 };
    const env = await setUp(t, {}, undefined, options);
    const { chat, dir } = env;
    const { port } = env.hub;
    await env.hub.close();
    options.brain = { dir: join(dir, "brain"), socket: join(dir, "c.sock"), agents: FAKE_AGENTS };
    env.hub = await env.startHub(port);
    await connected(chat);
    const start = (prompt: string) => `TOOL start_task ${JSON.stringify({ project: "demo", title: prompt, prompt, kind: "light", model: "haiku", reasoning: "medium" })}`;
    await chat.reply("main", start("WRITE a.txt\nPAUSE"));
    await until(() => chat.status().includes("**Now** · waiting"), "the first task");
    assert.deepEqual(seen(dir), ["task"]);
    await chat.command("proactive", { action: "reset" });
    const id = /`(\w{6})`/.exec(chat.status())![1]!;
    await chat.reply("main", `TOOL follow_up ${JSON.stringify({ after: id, title: "Go on", text: start("WRITE b.txt") })}`);
    await until(() => chat.posts.some((post) => post.includes("Waiting")), "the follow-up");
    await chat.reply("thread-1", "go on");
    await until(() => chat.threads.size === 2, () => `the follow-up's task: ${chat.posts.join("\n")}`);
    await until(() => chat.status(2).startsWith("✅"), () => chat.status(2));
    assert.deepEqual(seen(dir), []);
  });
});
