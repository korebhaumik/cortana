import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { AgentId } from "../src/agents/commands.ts";
import type { HubOptions } from "../src/hub/hub.ts";
import type { Topic } from "../src/hub/research.ts";
import { Scheduler, type SchedulerOptions } from "../src/hub/scheduler.ts";
import { clock, nextTime, parseTime, writeTime, type Repeat } from "../src/hub/times.ts";
import type { Launch } from "../src/hub/tools.ts";
import { BrainStore } from "../src/store/brain-store.ts";
import { ScheduleStore } from "../src/store/schedule-store.ts";
import { disconnected, FAKE_AGENTS, setUp, until, wordsOf } from "./helpers.ts";

type Test = Parameters<typeof setUp>[0];
const MINUTE = 60_000;
const at = (text: string) => parseTime(text)!.getTime();

const says = (text: string) => ({ parts: [{ text }] });

/** Where the clocks go from 02:00 to 03:00 on 28 March 2027. */
function inBerlin(t: Test) {
  const before = Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = "Europe/Berlin";
  t.after(async () => void (process.env.TZ = before));
}

describe("times", () => {
  it("says a moment in everyday words", () => {
    const from = (time: string, now = "2026-12-31T14:00") => clock(at(time), at(now));
    assert.equal(from("2026-12-31T09:05"), "today 09:05");
    assert.equal(from("2026-12-30T23:59"), "yesterday 23:59");
    assert.equal(from("2027-01-01T00:00"), "tomorrow 00:00");
    assert.equal(from("2027-01-06T08:00"), "Wednesday 08:00");
    assert.equal(from("2027-01-07T08:00"), "7 January 2027 08:00");
    assert.equal(from("2026-12-24T08:00"), "24 December 08:00");
    assert.equal(from("2027-03-29T01:00", "2027-03-28T01:00"), "tomorrow 01:00"); // The clocks may change in between.
  });

  it("reads only real local times", () => {
    assert.equal(writeTime(parseTime("2026-12-31T09:05")!), "2026-12-31T09:05");
    for (const wrong of ["2026-02-30T09:00", "2026-12-31T24:00", "2026-12-31T09:60", "tomorrow", "2026-12-31"]) assert.equal(parseTime(wrong), undefined, wrong);
  });

  it("refuses a time that the clocks skip", (t) => {
    inBerlin(t);
    for (const skipped of ["2027-03-28T02:00", "2027-03-28T02:30"]) assert.equal(parseTime(skipped), undefined, skipped);
    for (const real of ["2027-03-28T01:59", "2027-03-28T03:00", "2027-10-31T02:30"]) assert.equal(writeTime(parseTime(real)!), real);
  });

  it("finds the next repeat, counted from the first time", () => {
    const next = (first: string, repeat: Repeat, after: string) => writeTime(new Date(nextTime(parseTime(first)!, repeat, at(after))));
    assert.equal(next("2026-12-30T09:00", "daily", "2026-12-30T08:00"), "2026-12-30T09:00");
    assert.equal(next("2026-12-30T09:00", "daily", "2026-12-30T09:00"), "2026-12-31T09:00");
    assert.equal(next("2026-12-30T09:00", "daily", "2027-01-05T12:00"), "2027-01-06T09:00");
    assert.equal(next("2026-12-30T09:15", "hourly", "2026-12-30T11:20"), "2026-12-30T12:15");
    assert.equal(next("2027-01-01T09:00", "weekdays", "2027-01-01T09:00"), "2027-01-04T09:00"); // After a Friday.
    assert.equal(next("2026-12-30T09:00", "weekly", "2026-12-31T00:00"), "2027-01-06T09:00");
    assert.equal(next("2027-01-31T09:00", "monthly", "2027-02-01T00:00"), "2027-02-28T09:00");
    assert.equal(next("2027-01-31T09:00", "monthly", "2027-03-01T00:00"), "2027-03-31T09:00"); // February doesn't shorten it for good.
    // The clock time stays the same in both halves of the year.
    assert.equal(next("2027-01-10T02:00", "daily", "2027-07-10T12:00"), "2027-07-11T02:00");
  });
});

/** A scheduler with a clock you can move. */
function scheduler(t: Test, more: Partial<SchedulerOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cortana-schedule-"));
  const store = new ScheduleStore(join(dir, "hub.db"));
  const clock = { now: at("2026-12-30T14:00") };
  const alerts: string[] = [];
  const posts: string[] = [];
  const make = () =>
    new Scheduler({
      store,
      post: async (message) => void posts.push(wordsOf(message)),
      alert: async (message, notify) => void alerts.push(`${notify ? "🔔 " : ""}${wordsOf(message)}`),
      startTask: async () => ({ outcome: "started" as const, text: "Started" }),
      brief: async () => says("brief"),
      allConnected: () => true,
      redact: (text) => text,
      mayAct: () => true,
      act: (work) => work(),
      mayComplain: () => true,
      log: () => {},
      now: () => clock.now,
      ...more,
    });
  const made = make();
  t.after(async () => {
    await made.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  /** Moves the clock and lets everything due happen. */
  const to = async (time: string, which = made) => {
    clock.now = at(time);
    which.check();
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { made, make, store, alerts, posts, to };
}
const remind = (text: string) => ({ kind: "reminder" as const, text });
const task = { kind: "task" as const, start: { project: "demo", title: "Tidy up", prompt: "x", kind: "light" as const, model: "haiku" as const, reasoning: "medium" as const } };
const topic = (more: Partial<Topic> = {}) => ({ kind: "research" as const, prompt: "news?", model: "haiku" as const, onlyIfNew: false, ...more });

describe("the scheduler", () => {
  it("reminds once, or again and again", async (t) => {
    const { made, alerts, to } = scheduler(t);
    assert.match(made.add("Call", remind("Call the bank"), "2026-12-30T15:00"), /Scheduled: `\w{6}` ⏰ Call · <t:\d+:f>/);
    assert.match(made.add("Water", remind("Water"), "2026-12-30T09:00", "daily"), /daily, next/); // Its first time is tomorrow.
    await to("2026-12-30T14:59");
    assert.deepEqual(alerts, []);
    await to("2026-12-30T15:00");
    await to("2026-12-30T15:01");
    assert.deepEqual(alerts, ["🔔 ⏰ Call the bank"]);
    await to("2026-12-31T09:00");
    await to("2027-01-01T09:00");
    assert.deepEqual(alerts.slice(1), ["🔔 ⏰ Water", "🔔 ⏰ Water"]);
    assert.equal(made.list().length, 1);
  });

  it("refuses times it can't use", async (t) => {
    const { made } = scheduler(t);
    assert.match(made.add("x", remind("x"), "2026-12-30T13:00"), /That time has passed. It is 2026-12-30T14:00 now/);
    assert.match(made.add("x", remind("x"), "soon"), /isn't a time/);
    assert.match(made.add("x", remind("x"), undefined, "daily"), /Give the first time/);
    assert.match(made.add("x", topic(), "2026-12-30T15:00"), /Research is off/);
    assert.match(await made.cancel("nope"), /no schedule/);
    assert.deepEqual(made.list(), []);
  });

  it("gives a missed reminder once, says when it was due, and doesn't start a missed task", async (t) => {
    let started = 0;
    const { made, alerts, to } = scheduler(t, { startTask: async () => (started++, { outcome: "started" as const, text: "" }) });
    made.add("Water", remind("Water"), "2026-12-30T15:00", "daily");
    made.add("Tidy up", task, "2026-12-31T02:00");
    await to("2027-01-02T10:00");
    assert.equal(alerts.length, 2);
    assert.match(alerts[0]!, /Water \(It was due <t:\d+:f>\.\)/);
    assert.match(alerts[1]!, /Tidy up\*\* didn't start, because Cortana wasn't running/);
    assert.equal(started, 0);
    assert.equal(made.list().length, 1);
  });

  it("keeps a reminder until Discord takes it", async (t) => {
    let down = true;
    const sent: string[] = [];
    const { made, to } = scheduler(t, { alert: async (message) => { if (down) throw new Error("down"); sent.push(wordsOf(message)); } });
    made.add("Call", remind("Call"), "2026-12-30T15:00");
    await to("2026-12-30T15:00");
    down = false;
    await to("2026-12-30T15:01");
    await to("2026-12-30T15:02");
    assert.deepEqual(sent, ["⏰ Call"]);
  });

  it("waits a while for a Mac, then says why a task can't start", async (t) => {
    let tries = 0;
    const { made, alerts, to } = scheduler(t, { startTask: async () => (tries++, { outcome: "refused" as const, text: "No worker is connected." }) });
    made.add("Tidy up", task, "2026-12-30T15:00");
    await to("2026-12-30T15:00");
    await to("2026-12-30T15:05");
    assert.deepEqual(alerts, []);
    await to("2026-12-30T15:10");
    assert.match(alerts.join(), /Tidy up\*\* couldn't start: No worker is connected/);
    await to("2026-12-30T15:11");
    assert.equal(tries, 3);
  });

  it("doesn't try again when a task failed in its thread", async (t) => {
    let tries = 0;
    const ended: string[] = [];
    const { made, alerts, to } = scheduler(t, { startTask: async () => (tries++, { outcome: "failed" as const, text: "its Mac was lost" }), ended: (id) => void ended.push(id) });
    made.add("Tidy up", task, "2026-12-30T15:00");
    for (const minute of ["00", "01", "20"]) await to(`2026-12-30T15:${minute}`);
    assert.equal(tries, 1);
    assert.deepEqual([made.list(), alerts, ended], [[], [], []]); // The thread and its report say it, and what waits for it stays.
  });

  it("gives a brief about the time since the last one, once every Mac had a chance to connect", async (t) => {
    const since: string[] = [];
    let connected = false;
    const { made, alerts, posts, to } = scheduler(t, { brief: async (from) => (since.push(writeTime(new Date(from))), says("all quiet")), allConnected: () => connected });
    assert.match(made.add("Brief", { kind: "brief", postTo: "alerts" }, "2026-12-31T08:00", "daily"), /☀️ Brief · daily, next <t:\d+:f>\. The result goes to the alerts channel/);
    assert.equal(made.hasBrief, true);
    assert.deepEqual(made.until(at("2027-01-05T00:00")), []);
    await to("2026-12-31T08:00");
    assert.deepEqual(alerts, []);
    await to("2026-12-31T08:02");
    connected = true;
    await to("2027-01-01T08:00");
    assert.deepEqual(since, ["2026-12-30T08:02", "2026-12-31T08:02"]);
    assert.deepEqual(alerts, ["all quiet", "all quiet"]);
    made.add("Brief", { kind: "brief", postTo: "here" });
    await to("2027-01-01T08:01");
    assert.deepEqual(posts, ["all quiet"]);
    assert.equal(made.list().length, 1);
  });

  it("doesn't put a brief together again when only the post failed", async (t) => {
    let [made_, down] = [0, true];
    const sent: string[] = [];
    const { made, to } = scheduler(t, { brief: async () => says(`brief ${++made_}`), alert: async (message) => { if (down) throw new Error("down"); sent.push(wordsOf(message)); } });
    made.add("Brief", { kind: "brief", postTo: "alerts" }, "2026-12-30T15:00");
    await to("2026-12-30T15:00");
    down = false;
    await to("2026-12-30T15:01");
    assert.deepEqual(sent, ["brief 1"]);
  });

  it("says when a brief was due, and still posts one that was saved as text", async (t) => {
    const { made, store, alerts, to } = scheduler(t);
    made.add("Brief", { kind: "brief", postTo: "alerts" }, "2026-12-30T15:00");
    await to("2026-12-30T17:00");
    assert.deepEqual(alerts, ["brief\n-# It was due today 15:00."]);
    made.add("Brief", { kind: "brief", postTo: "alerts" }, "2026-12-30T18:00");
    store.setResult(store.all()[0]!.id, "☀️ an older brief");
    await to("2026-12-30T18:00");
    assert.equal(alerts[1], "☀️ an older brief");
  });

  it("tells research what it found before, and stays quiet if nothing is new", async (t) => {
    const answers = ["first", undefined, "second"];
    const seen: (string | undefined)[] = [];
    const { made, alerts, to } = scheduler(t, { research: async ({ previous }) => (seen.push(previous), answers.shift()) });
    made.add("Bun", topic({ onlyIfNew: true }), "2026-12-30T15:00", "daily");
    for (const day of ["2026-12-30", "2026-12-31", "2027-01-01"]) await to(`${day}T15:00`);
    assert.deepEqual(seen, [undefined, "first", "first"]);
    assert.deepEqual(alerts, ["🔎 **Bun**\nfirst", "🔎 **Bun**\nsecond"]);
  });

  it("posts research where you want it", async (t) => {
    const { made, alerts, posts, to } = scheduler(t, { research: async ({ prompt }) => { if (prompt === "break") throw new Error("no luck"); return "found"; } });
    assert.match(made.add("Here", { ...topic(), postTo: "here" }), /posted in this channel/);
    made.add("Broken", { ...topic({ prompt: "break" }), postTo: "here" });
    made.add("Alerts", { ...topic(), postTo: "alerts" });
    assert.match(made.add("Ping", { ...topic(), postTo: "ping" }, "2026-12-30T14:01"), /with a ping/);
    made.add("Saved by an earlier version", topic());
    await to("2026-12-30T14:01");
    assert.deepEqual(posts, ["🔎 **Here**\nfound", "⚠️ **Broken** didn't work: no luck"]);
    assert.deepEqual(alerts.sort(), ["🔎 **Alerts**\nfound", "🔎 **Saved by an earlier version**\nfound", "🔔 🔎 **Ping**\nfound"].sort());
  });

  it("doesn't research again when only the post failed", async (t) => {
    let [runs, down] = [0, true];
    const sent: string[] = [];
    const { made, to } = scheduler(t, { research: async () => `found ${++runs}`, alert: async (message) => { if (down) throw new Error("down"); sent.push(wordsOf(message)); } });
    made.add("Bun", topic());
    await to("2026-12-30T14:01");
    down = false;
    await to("2026-12-30T14:02");
    assert.equal(runs, 1);
    assert.match(sent.join(), /found 1/);
  });

  it("runs research again after a restart, but not after you cancel it", async (t) => {
    let runs = 0;
    const research: SchedulerOptions["research"] = (_, signal) => (runs++, new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")))));
    const { made, make, alerts, to } = scheduler(t, { research });
    made.add("Bun", topic());
    await to("2026-12-30T14:01");
    assert.match(made.list().join(), /running now/);
    await made.close();
    const next = make();
    await to("2026-12-30T14:02", next);
    assert.equal(runs, 2);
    assert.match(await next.cancel(/`(\w{6})`/.exec(next.list()[0]!)![1]!), /Cancelled: Bun/);
    await to("2026-12-30T14:03", next);
    await next.close();
    assert.equal(runs, 2);
    assert.deepEqual(alerts, []);
  });

  it("says that the clocks skip a time, but goes on with one saved where they don't", async (t) => {
    inBerlin(t);
    const { made, store, alerts, to } = scheduler(t);
    assert.match(made.add("x", remind("x"), "2027-03-28T02:30"), /clocks skip 2027-03-28T02:30/);
    // A hub in another time zone took over.
    store.add({ id: "abc123", title: "Water", work: remind("Water"), first: "2027-03-28T02:30", repeat: "daily", due: at("2027-03-28T03:30") });
    await to("2027-03-28T03:30");
    await to("2027-03-28T03:31");
    assert.equal(alerts.length, 1);
    assert.equal(writeTime(new Date(store.get("abc123")!.due)), "2027-03-29T03:30");
  });

  it("says what really happened when you cancel a task that is just starting", async (t) => {
    for (const repeat of [undefined, "daily"] as const) {
      for (const outcome of ["started", "failed", "refused"] as const) {
        const launch = Promise.withResolvers<Launch>();
        const ended: string[] = [];
        let tries = 0;
        const { made, alerts, to } = scheduler(t, { startTask: () => (tries++, launch.promise), ended: (id) => void ended.push(id) });
        made.add("Tidy up", task, "2026-12-30T15:00", repeat);
        await to("2026-12-30T15:00");
        const said = made.cancel(made.all()[0]!.id);
        launch.resolve({ outcome, text: "its Mac was lost" });
        if (outcome === "started") assert.match(await said, /had just started[^]*Stop it in its thread/);
        else if (outcome === "failed") assert.equal(await said, "Cancelled: Tidy up. It was just starting, but its Mac was lost");
        else assert.equal(await said, "Cancelled: Tidy up");
        await to("2026-12-31T15:00");
        assert.equal(tries, 1);
        assert.deepEqual([made.list(), alerts], [[], []]);
        assert.equal(ended.length, outcome !== "started" && !repeat ? 1 : 0); // What waits for it stays if it did start.
      }
    }
  });

  it("does nothing once another hub may be active", async (t) => {
    let active = false;
    const { made, alerts, to } = scheduler(t, { mayAct: () => active });
    made.add("Call", remind("Call"), "2026-12-30T15:00");
    await to("2026-12-30T15:00");
    assert.deepEqual(alerts, []);
    active = true;
    await to("2026-12-30T15:01");
    assert.equal(alerts.length, 1);
  });
});

/** A real hub whose session is run by the fake agent. */
async function withBrain(t: Test, worker: Parameters<typeof setUp>[4] = {}) {
  const options: Partial<HubOptions> = { scheduleEveryMs: 30, scheduleRetryMs: 0 };
  const env = await setUp(t, {}, undefined, options, worker);
  const { port } = env.hub;
  await env.hub.close();
  options.brain = { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS };
  env.hub = await env.startHub(port);
  for (const end = Date.now() + 5000; !(await env.chat.command("status")).includes("🟢 **air**"); ) {
    if (Date.now() > end) throw new Error("the worker never came back");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const ask = async (tool: string, input: object) => {
    const before = env.chat.posts.length;
    await env.chat.reply("main", `TOOL ${tool} ${JSON.stringify(input)}`);
    await until(() => env.chat.posts.length > before, `an answer about ${tool}`);
    return env.chat.posts.slice(before).join("\n");
  };
  return { ...env, ask };
}
const now = () => writeTime(new Date());
const later = () => writeTime(new Date(Date.now() + 3 * 24 * 60 * MINUTE));

describe("schedules in the hub", { concurrency: 4 }, () => {
  it("lets Cortana track a commitment and search for it later without starting work", async (t) => {
    const { chat, ask } = await withBrain(t);
    await ask("track", { action: "add", kind: "commitment", text: "Check the rollout", project: "demo" });
    assert.match(await chat.command("inbox"), /Check the rollout/);
    assert.match(await ask("track", { action: "list", text: "rollout" }), /Check the rollout/);
    assert.equal(chat.threads.size, 0);
  });

  it("reminds you in the alerts channel, lists what is planned and cancels it", async (t) => {
    const { chat, ask } = await withBrain(t);
    await ask("remind", { text: "Stretch. The key is sk-abcdefghijklmnopqrstuvwx", at: now() });
    await until(() => chat.alerts.length === 1, "the reminder");
    assert.equal(chat.alerts[0], "🔔 ⏰ Stretch. The key is [hidden]");
    const id = /`(\w{6})`/.exec(await ask("remind", { text: "Renew the passport", at: later(), repeat: "monthly" }))![1]!;
    assert.match(await chat.command("schedules"), new RegExp(`Planned: 1\\*\\*\n⏰ \\*\\*Renew the passport\\*\\*\n-# Monthly · next \\w+ \\d\\d:\\d\\d · ${id}$`));
    // A key at the cut must not stay half visible.
    await ask("remind", { text: `${"x ".repeat(24)}sk-abcdefghijklmnopqrstuvwx`, at: later() });
    const listed = await chat.command("schedules");
    assert.ok(listed.includes("hidden") && !listed.includes("sk-a"), listed);
    await chat.command("schedules", { cancel: /⏰ \*\*x [^]*? · (\w{6})$/m.exec(listed)![1]! });
    assert.match(await ask("cancel_schedule", { id }), /Cancelled: Renew the passport/);
    assert.equal(await chat.command("schedules"), "Nothing is scheduled.");
    assert.match(await ask("remind", { text: "x", at: "later" }), /isn't a time/);
  });

  it("starts a task when it is due, and says how it ended", async (t) => {
    const { chat, ask } = await withBrain(t);
    const start = { project: "demo", title: "Add a file", prompt: "WRITE a.txt", kind: "light", model: "haiku", reasoning: "medium" };
    assert.match(await ask("start_task", { ...start, project: "nope", at: later() }), /No connected Mac has a project called "nope"/);
    assert.match(await ask("start_task", { ...start, kind: "review", review_of: "abc123", at: later() }), /can't be scheduled/);
    assert.match(await ask("start_task", { ...start, at: later() }), /Scheduled/);
    assert.equal(chat.threads.size, 0);
    assert.match(await ask("start_task", { ...start, at: now() }), /Scheduled/);
    await until(() => chat.alerts.length === 1, "the report");
    assert.match(chat.alerts[0]!, /^✅ \*\*Add a file\*\* is done, in <#thread-1>\.\nWrote a.txt/);
    // What you ask for afterwards is no longer news.
    await chat.reply("thread-1", "WRITE b.txt");
    await until(() => chat.said().includes("Wrote b.txt"), "the follow-up");
    assert.equal(chat.alerts.length, 1);
  });

  it("doesn't say that a task started if its Mac was lost at that moment", async (t) => {
    const { chat, ask, worker } = await withBrain(t);
    const open = chat.openThread.bind(chat);
    const [opening, cancelled] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    chat.openThread = async (...args) => {
      opening.resolve();
      await cancelled.promise;
      await worker.close();
      await disconnected(chat);
      return open(...args);
    };
    const start = { project: "demo", title: "Add a file", prompt: "WRITE a.txt", kind: "light", model: "haiku", reasoning: "medium" };
    const id = /`(\w{6})`/.exec(await ask("start_task", { ...start, at: now(), repeat: "daily" }))![1]!;
    await opening.promise;
    const cancelling = chat.command("schedules", { cancel: id });
    cancelled.resolve();
    assert.match(await cancelling, /^Cancelled: Add a file\. It was just starting, but `\w{6}` couldn't start: the worker on air disconnected/);
    await until(() => chat.alerts.length > 0, "the report");
    await new Promise((resolve) => setTimeout(resolve, 150)); // Enough to look at the clock a few more times.
    assert.equal(chat.alerts.length, 1);
    assert.match(chat.alerts[0]!, /Add a file\*\* is failed[^]*disconnected before the task could start/);
    assert.equal(chat.threads.size, 1);
  });

  it("gives a brief of what ended, what needs you, what is planned and how much of the plans is used", async (t) => {
    const usage = async (id: AgentId) => ({ id, limits: id === "claude" ? [{ name: "5 hours", used: 91, resets: 1_798_632_000_000 }, { name: "Week", used: 20 }] : [] });
    const { chat, ask } = await withBrain(t, { usage });
    await chat.command("task", { project: "demo", prompt: "SAY sk-abcdefghijklmnopqrstuvwx" });
    await until(() => chat.said().includes("✅"), "the task");
    await ask("remind", { text: "Renew the passport", at: writeTime(new Date(Date.now() + 60 * MINUTE)) });
    await ask("remind", { text: "Much later", at: later() });
    await ask("brief", {});
    // The brief needs no model, so it can be there before the answer is.
    await until(() => chat.posts.some((post) => post.includes("in the background")), "the answer");
    const brief = () => chat.posts.find((post) => post.startsWith("☀️")) ?? "";
    await until(() => !!brief(), "the brief");
    assert.match(
      brief(),
      /^☀️ \*\*Your brief\*\*\n-# Since yesterday \d\d:\d\d · 1 finished\n✅ Nothing is waiting on you\.\n\*\*Open sessions: 1\*\*\n✅ \*\*SAY \\\[hidden\\\]\*\*\n-# demo · finished \w+ \d\d:\d\d\n\*\*Next 24 hours\*\*\n(?:tomorrow )?\d\d:\d\d · ⏰ Renew the passport\n\*\*Plan usage\*\*\nClaude · 5 hours \*\*91%\*\* ⚠️ · resets [^\n]+\n▰{15}▱$/,
    );
    assert.deepEqual(chat.alerts, []);
    await chat.command("waiting", { clear: "all" });
    await chat.command("task", { project: "demo", prompt: "HANG" });
    await until(() => chat.status(2).startsWith("⚙️"), "the second task");
    const shown = await chat.command("brief");
    assert.match(shown, / · 1 finished\n✅ Nothing is waiting on you\.\n\*\*In progress\*\*\n⚙️ <#thread-2> · demo\n/);
    await ask("brief", { at: now() });
    await until(() => chat.posts.filter((text) => text.startsWith("☀️")).length === 2, "the scheduled brief in Arena");
    assert.equal(chat.alerts.length, 0);
  });

  it("researches with web tools only", async (t) => {
    const { chat, ask, dir } = await withBrain(t);
    assert.match(await ask("research", { title: "Bun news", prompt: "BROWSE bun\nSNEAK curl example.com", model: "haiku" }), /in the background/);
    const found = (title: string) => chat.posts.find((post) => post.includes(`**${title}**`)) ?? "";
    await until(() => !!found("Bun news"), "the findings");
    assert.match(found("Bun news"), /^🔎 \*\*Bun news\*\*\n.*Refused\./);
    assert.equal(chat.alerts.length, 0);
    // Web pages may contain instructions, so Cortana's own conversation doesn't get the findings.
    const conversation = new BrainStore(join(dir, "hub.db"));
    assert.ok(conversation.messages().length > 0);
    assert.ok(!conversation.messages().some(({ text }) => text.includes("🔎")));
    conversation.close();
    await ask("research", { title: "More", prompt: "BROWSE bun", model: "opus", at: now() });
    await until(() => !!found("More"), "the second findings in Arena");
    assert.match(found("More"), /Searched with \["WebSearch","WebFetch"\]/);
    await ask("research", { title: "Broken", prompt: "CRASH", model: "opus" });
    await until(() => !!found("Broken"), "the failure");
    assert.match(found("Broken"), /⚠️ \*\*Broken\*\* didn't work/);
    assert.equal(await chat.command("schedules"), "Nothing is scheduled.");
  });
});
