import assert from "node:assert/strict";
import { join } from "node:path";
import { it } from "node:test";
import type { HubOptions } from "../src/hub/hub.ts";
import { Attention } from "../src/hub/attention.ts";
import { Channels } from "../src/hub/channels.ts";
import { threadOn } from "../src/hub/discord.ts";
import { Habits } from "../src/hub/habits.ts";
import { Memory } from "../src/hub/memory.ts";
import { Notebook } from "../src/hub/notebook.ts";
import { HubStore } from "../src/store/hub-store.ts";
import { writeTime } from "../src/hub/times.ts";
import { onGitHub } from "./github.ts";
import { connected, disconnected, FAKE_AGENTS, FakeChat, OWNER, setUp, until, wordsOf } from "./helpers.ts";

const owner = { ...OWNER, inboxChannelId: "inbox", goalsChannelId: "goals", insightsChannelId: "insights", alertsChannelId: "alerts" };
const options = { owner, channelSyncMs: 25, scheduleEveryMs: 30 };
const ask = `ASK ${JSON.stringify({ question_0: { type: "string", title: "Color", oneOf: [{ const: "Red", title: "Red" }] } })}`;

it("shares one conversation across owner channels, keeps coding in Arena and routes briefs by time", async (t) => {
  const config: Partial<HubOptions> = { ...options };
  const env = await setUp(t, {}, undefined, config, { usage: async (id) => ({ id, limits: [] }) });
  const { chat } = env;
  const port = env.hub.port;
  await env.hub.close();
  config.brain = { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS };
  env.hub = await env.startHub(port);
  await connected(chat);
  await chat.reply("alerts", "SAY ignored", { userId: "stranger" });
  await chat.reply("goals", "SAY ignored", { guildId: "wrong" });
  await chat.reply("elsewhere", "SAY ignored");
  for (const id of ["inbox", "goals", "insights", "alerts", "main"]) {
    await chat.reply(id, "SAY hello-" + id);
    await until(() => chat.posts.includes("hello-" + id), id);
    assert.equal(chat.postedIn.at(-1), id);
  }
  assert.ok(!chat.posts.includes("ignored"));
  await chat.reply("inbox", 'TOOL start_task {"project":"demo","kind":"light","title":"Test","model":"haiku","reasoning":"medium","prompt":"SAY success"}');
  await until(() => chat.said().includes("success"), "the coding task");
  assert.equal(chat.parents.get("status-1"), "main");
  await chat.reply("main", "TOOL brief {}");
  const locations = () => chat.postedIn.filter((_, i) => chat.posts[i]!.startsWith("☀️"));
  await until(() => locations().length === 1, "immediate brief");
  await chat.reply("main", `TOOL brief ${JSON.stringify({ at: writeTime(new Date()), repeat: "daily" })}`);
  await until(() => locations().length === 2, "scheduled brief");
  assert.deepEqual(locations(), ["main", "insights"]);
  await chat.reply("main", `TOOL remind ${JSON.stringify({ at: writeTime(new Date()), text: "Call" })}`);
  await until(() => chat.alerts.some((line) => line.includes("Call")), "reminder");
});

it("reuses goal threads after restart and reflects changes made in Arena", async (t) => {
  const env = await setUp(t, {}, undefined, options);
  const { chat } = env;
  const id = (await chat.command("track", { action: "add", kind: "goal", text: "Launch" })).slice(0, 8);
  await until(() => chat.status().includes("Launch"), "goal");
  assert.equal(chat.parents.get("status-1"), "goals");
  assert.match(await chat.command("goals", {}, { channelId: "thread-1" }), /Launch/);
  const port = env.hub.port;
  await env.hub.close();
  env.hub = await env.startHub(port);
  await chat.command("track", { action: "update", id, milestone: "Schema ready", next: "Deploy" });
  await until(() => chat.status().includes("Deploy"), "updated next step");
  assert.match(chat.status(), /✓ Schema ready/);
  await chat.command("track", { action: "pause", id });
  await until(() => chat.status().includes("paused"), "pause");
  assert.equal(chat.threads.size, 1);
});

it("mirrors questions in Inbox and retires them when answered through Arena", async (t) => {
  const { chat } = await setUp(t, {}, undefined, options);
  await chat.command("task", { project: "demo", prompt: ask });
  const first = () => chat.channelCards.get("list-1")!;
  await until(() => !!first()?.card.buttons?.some((button) => button.label === "Red"), "choices in Inbox");
  assert.equal(first().channel, "inbox");
  assert.match(await chat.command("inbox"), /Color/);
  const red = chat.listButtons.find((button) => button.label === "Red")!;
  assert.match(await chat.pressListed(red, { userId: "wrong" }), /someone else/);
  assert.match(await chat.pressListed(red), /Got it/);
  await until(() => wordsOf(first().card).includes("No longer pending"), "resolved card");
  assert.match(await chat.pressListed(red), /changed/);
  assert.equal(first().card.buttons, undefined);
});

it("falls back to Arena for missing channels and shares learned priorities", async (t) => {
  const { chat } = await setUp(t, {}, undefined, { ...options, owner: OWNER });
  await chat.command("track", { action: "add", kind: "commitment", text: "Check build" });
  await until(() => chat.channelCards.size === 1, "commitment");
  assert.equal(chat.channelCards.get("list-1")!.channel, "main");
  await chat.command("inbox");
  await chat.pressListed(chat.listButtons.find((button) => button.label === "Useful")!);
  assert.match(chat.posts.at(-1)!, /commitment \+1/);
  assert.equal(chat.postedIn.at(-1), "main");
  await chat.command("track", { action: "add", kind: "goal", text: "Launch" });
  await until(() => chat.parents.get("status-1") === "main", "goal in Arena");
});

it("keeps plan approval single-use and requires the GitHub preview from Arena", async (t) => {
  const { chat, changed } = await onGitHub(t, {}, undefined, options);
  await chat.command("task", { project: "demo", plan: "true", prompt: "WRITE a.txt" });
  const posted = (label: string) => [...chat.channelCards.values()].some(({ card }) => card.buttons?.some((button) => button.label === label));
  await until(() => posted("Build it"), "plan approval in Inbox");
  await chat.command("inbox");
  const build = chat.listButtons.find((button) => button.label === "Build it")!;
  assert.match(await chat.pressListed(build), /Building it/);
  assert.match(await chat.pressListed(build), /changed|closed/);
  await until(() => posted("Merge") && !posted("Build it"), "pull request replaces the plan");
  await chat.command("inbox");
  const merge = chat.listButtons.find((button) => button.label === "Merge")!;
  assert.match(await chat.pressListed(merge), /Merge this into `main`/);
  assert.deepEqual(changed(), []);
  assert.match(await chat.pressListed(chat.listButtons[0]!), /Merged into `main`/);
  await until(() => !posted("Merge"), "approval closed in Inbox");
  assert.match(await chat.pressListed(merge), /changed/);
  assert.equal(changed().length, 2);
});

function views(t: Parameters<typeof setUp>[0]) {
  const store = new HubStore(":memory:");
  t.after(async () => store.close());
  const chat = new FakeChat();
  const notebook = new Notebook(store, (text) => text);
  const attention = new Attention({ store, notebook, habits: new Habits(store, new Memory("/nonexistent/memory.md", (text) => text)), redact: (text) => text, dependencies: () => [], mayAct: () => true, alert: async () => {} });
  const open = (place: HubOptions["owner"]) => new Channels({ chat, owner: place, store, notebook, attention, mayAct: () => true });
  return { chat, notebook, open };
}

it("leaves no post behind when a goal's thread can't be opened, and waits before it tries again", async (t) => {
  let deleted = 0;
  const post = { startThread: async () => { throw new Error("Missing Permissions"); }, delete: async () => void deleted++ };
  await assert.rejects(threadOn(post, "Launch"), /Missing Permissions/);
  assert.equal(deleted, 1);

  const { chat, notebook, open } = views(t);
  notebook.apply({ action: "add", kind: "goal", text: "Launch" });
  const channels = open(owner);
  const openThread = chat.openThread.bind(chat);
  let tries = 0;
  chat.openThread = async () => { tries++; throw new Error("Missing Permissions"); };
  const now = Date.now();
  for (let n = 0; n < 20; n++) await channels.sync(now + n * 3000);
  assert.equal(tries, 1);
  chat.openThread = openThread;
  await channels.sync(now + 6 * 60_000);
  assert.equal(chat.threads.size, 1);
});

it("closes old posts when a channel changes, and still listens in the goal's old thread", async (t) => {
  const { chat, notebook, open } = views(t);
  notebook.apply({ action: "add", kind: "goal", text: "Launch" });
  notebook.apply({ action: "add", kind: "commitment", text: "Call Ben" });
  await open(OWNER).sync();
  const edits: string[] = [];
  chat.editStatus = async (id, card, channel) => void edits.push(`${id} in ${channel}: ${card.body}`);
  const moved = open(owner);
  for (let n = 0; n < 3; n++) await moved.sync();
  assert.deepEqual(edits, ["status-1 in main: Moved to <#thread-2>."]);
  assert.equal(wordsOf(chat.channelCards.get("list-1")!.card), "Moved to <#inbox>.");
  assert.equal(chat.channelCards.get("list-2")!.channel, "inbox");
  assert.equal(chat.channelCards.size, 2);
  const again = open(owner); // After a restart.
  assert.ok(again.accepts("thread-1") && again.accepts("thread-2"));
  assert.match(again.reference("thread-1")!, /Launch/);
});

it("takes a pull request merged on GitHub out of the inbox", async (t) => {
  const slow = { everyMs: 3_600_000, questionMs: 3_600_000, restMs: 3_600_000 };
  for (const everyMs of [slow.everyMs, 50]) {
    const { chat, set, task } = await onGitHub(t, {}, undefined, { ...options, nudges: { ...slow, everyMs } });
    const shown = () => [...chat.channelCards.values()].map(({ card }) => wordsOf(card)).join("\n");
    await task("WRITE a.txt");
    await until(() => shown().includes("Review the pull request"), "the pull request in Inbox");
    set({ pr: "MERGED" });
    if (everyMs === slow.everyMs) assert.match(await chat.command("inbox"), /clear/);
    await until(() => shown().includes("No longer pending"), "the closed card");
  }
});

it("says where to start a failed review again", async (t) => {
  const env = await setUp(t, {}, undefined, options);
  const { chat } = env;
  await chat.command("task", { project: "demo", prompt: "WRITE a.txt\nREVIEW PAUSE" });
  await until(() => chat.cards.some(({ buttons }) => buttons.some(({ label }) => label === "Review")), "the Review button");
  await chat.choose(1, "Review");
  await until(() => chat.said().includes("is reviewing this"), "the review");
  await env.worker.close();
  await disconnected(chat);
  env.worker = env.startWorker();
  await until(() => chat.alerts.some((line) => line.includes("The review of")), "the alert");
  const alert = chat.alerts.find((line) => line.includes("The review of"))!;
  assert.match(alert, /failed in <#thread-1>\. You can start it again there/);
  assert.doesNotMatch(alert, /inbox/);
});
