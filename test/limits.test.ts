import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resetOf, usedUp } from "../src/agents/limits.ts";
import type { HubOptions } from "../src/hub/hub.ts";
import type { WorkerOptions } from "../src/worker/worker.ts";
import { connected, disconnected, FAKE_AGENTS, setUp, until } from "./helpers.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const QUICK: Partial<WorkerOptions> = { limits: { everyMs: 50, marginMs: 0 } };
const start = (t: Parameters<typeof setUp>[0], config = {}, more: Partial<WorkerOptions> = {}, hub: Partial<HubOptions> = {}) =>
  setUp(t, config, undefined, hub, { ...QUICK, ...more });

it("tells a used-up plan from other errors, and finds out when it resets", () => {
  assert.deepEqual(usedUp({ code: -32003, data: { resetsAt: "2026-12-31T03:10:00Z" } }), { resets: Date.UTC(2026, 11, 31, 3, 10) });
  for (const data of [undefined, null, {}, "text", { resetsAt: "soon" }]) assert.deepEqual(usedUp({ code: -32003, data }), {});
  assert.equal(usedUp({ code: -32603, data: { errorKind: "rate_limit" } }), undefined);
  assert.equal(usedUp(new Error("claude exited (3)")), undefined);
  assert.equal(resetOf({ limits: [{ name: "5 hours", used: 100, resets: 5 }, { name: "Week", used: 100, resets: 9 }, { name: "Other", used: 99, resets: 20 }] }), 9);
  assert.equal(resetOf({ limits: [{ name: "Week", used: 100 }] }), undefined);
});

describe("plan limits", { concurrency: 4 }, () => {
  it("waits for the reset, lets other work go first, and goes on with what was cut off", async (t) => {
    const { chat, git } = await start(t);
    await chat.command("task", { project: "demo", prompt: "WRITE one.txt\nLIMIT 4" });
    await until(() => chat.said().includes("⏸️ Claude's plan limit is used up, so this waits until <t:"), () => chat.said());
    await until(() => /⏸️[^]*Waiting for a plan limit[^]*goes on <t:\d+:f>/.test(chat.status()), () => chat.status());
    assert.match(await chat.command("hosts", { action: "list" }), /\*\*Running\*\* · 0 of 1 · 1 waiting for a plan limit/);
    assert.match(await chat.command("archive", {}, { channelId: "thread-1" }), /is still waiting/);
    await chat.reply("thread-1", "SAY also this");
    await until(() => chat.said().includes("Added. The agent gets it when this task goes on."), "the note");
    // Its place is free.
    assert.match(await chat.command("task", { project: "demo", prompt: "SAY quick" }), /^Started/);
    await until(() => chat.said(2).includes("✅ quick"), "the other task");
    assert.doesNotMatch(chat.said(), /✅/);

    await until(() => chat.said().includes("✅"), "the end");
    assert.match(chat.said(), /▶️ The limit should have reset/);
    assert.match(chat.said(), /Told: Your plan's usage limit cut you off[^]*WRITE one\.txt[^]*also this/);
    assert.match(chat.said(), /2 commits · 1 file changed/);
    assert.equal(git("branch", "--list", "feat/*").split("\n").length, 2);
    assert.deepEqual(chat.cards[0]!.buttons, []);
  });

  it("keeps waiting through a restart, and tries at once if you ask", async (t) => {
    const env = await start(t);
    const { chat } = env;
    await chat.command("task", { project: "demo", prompt: "LIMIT 3600" });
    await until(() => chat.cards.length === 1, "the buttons");
    await env.worker.close();
    await disconnected(chat);
    assert.match(await chat.choose(1, "Try now"), /isn't connected/);
    env.worker = env.startWorker();
    await connected(chat);
    await wait(300);
    assert.match(chat.status(), /Waiting for a plan limit/);
    assert.equal(await chat.choose(2, "Try now"), "Trying again.");
    await until(() => chat.said().includes("✅"), "the end");
  });

  it("can be stopped while it waits", async (t) => {
    const { chat } = await start(t);
    await chat.command("task", { project: "demo", prompt: "LIMIT 3600" });
    assert.match(await chat.choose(1, "Stop"), /^Stopping/);
    await until(() => chat.said().includes("⏹️ Stopped while it waited"), "the stop");
    // What you ask for next has nothing to do with the work you stopped.
    await chat.reply("thread-1", "LIMIT 1 1");
    await until(() => chat.said().includes("✅"), "the reply");
    assert.match(chat.said(), /Told: LIMIT 1 1\n/);
  });

  it("stops if the wait is too long or unknown, and can be resumed", async (t) => {
    const { chat } = await start(t, {}, { usage: async (id) => ({ id, limits: [{ name: "Week", used: 80, resets: Date.now() }] }) });
    await chat.command("task", { project: "demo", prompt: `LIMIT ${13 * 3600}` });
    await until(() => /❌ The plan limit of claude is used up\. It resets <t:\d+:f>\./.test(chat.said()), () => chat.said());
    assert.equal(await chat.choose(1, "Resume"), "Trying again.");
    await until(() => chat.said().includes("✅ Told: Your plan's usage limit cut you off"), "the end");
    await chat.command("task", { project: "demo", prompt: "LIMIT ?" });
    await until(() => chat.said(2).includes("I can't tell when it resets."), () => chat.said(2));
    await chat.reply("thread-2", "SAY go on");
    await until(() => /✅ Told: Your plan's[^]*LIMIT \?[^]*go on/.test(chat.said(2)), () => chat.said(2));
  });

  it("looks up the reset if the agent doesn't say", async (t) => {
    const { chat } = await start(t, {}, { usage: async (id) => ({ id, limits: [{ name: "5 hours", used: 100, resets: Date.now() + 1000 }] }) });
    await chat.command("task", { project: "demo", prompt: "LIMIT ?", model: "sol" });
    await until(() => chat.said().includes("⏸️ Codex's plan limit is used up"), () => chat.said());
    await until(() => chat.said().includes("✅"), "the end");
  });

  it("gives up after three waits in a row, without piling up notes", async (t) => {
    const { chat } = await start(t);
    await chat.command("task", { project: "demo", prompt: "LIMIT 0.2 4" });
    await until(() => chat.said().includes("❌"), "the last failure");
    assert.equal(chat.said().match(/⏸️/g)!.length, 3);
    assert.match(chat.said(), /I already waited 3 times in a row, so I stopped trying\./);
    await chat.choose(4, "Resume");
    await until(() => chat.said().includes("✅"), "the end");
    assert.equal(chat.said().match(/usage limit cut you off/g)!.length, 1);
  });

  it("hands the work over to another model, and back", async (t) => {
    const { chat, git } = await start(t);
    await chat.command("task", { project: "demo", prompt: "SAY one\nLIMIT 3600 2" });
    await until(() => chat.cards.length === 1, "the buttons");
    await chat.reply("thread-1", "SAY also this");
    assert.equal(await chat.choose(1, "Use Sol instead"), "Handing it over.");
    // Sol runs into its own limit, and Opus can take the work back.
    await until(() => chat.cards.length === 2, "the second buttons");
    assert.match(chat.said(), /🔁 sol takes over from opus, with the work so far\.[^]*⏸️ Codex's plan limit/);
    assert.match(chat.status(), /\*\*Model\*\* · Sol, medium/);
    await chat.choose(2, "Use Opus instead");
    await until(() => chat.said().includes("✅"), "the end");
    const told = /Told: [^\n]*/.exec(chat.said())![0];
    assert.match(told, /^Told: Another agent \(sol\) began this work.*git log -p \w{40}\.\.HEAD.*asked for: \/ {2}\/ SAY one.*also this.*on the branch feat\//);
    assert.equal(told.match(/Another agent/g)!.length, 1);
    assert.equal(told.match(/working unattended/g)!.length, 1);
    assert.equal(told.match(/SAY one/g)!.length, 1);
    assert.equal(git("branch", "--list", "feat/*").split("\n").length, 1);
    assert.match(chat.status(), /^✅ [^]*opus, medium/);
  });

  it("only offers a model that is ready, and includes the first request after a later message", async (t) => {
    const ready = { codex: false };
    const env = await start(t, {}, { check: async (id) => ({ id, ready: id !== "codex" || ready.codex, detail: "x" }) });
    const { chat } = env;
    await chat.command("task", { project: "demo", prompt: "WRITE one.txt" });
    await until(() => chat.said().includes("✅"), "the first result");
    await chat.reply("thread-1", `LIMIT ${13 * 3600}`);
    const offered = () => chat.cards.flatMap(({ buttons }) => buttons.map(({ label }) => label)).filter((label) => label !== "Review");
    await until(() => offered().length > 0, "the button");
    assert.deepEqual(offered(), ["Resume"]);
    ready.codex = true;
    await env.worker.close();
    await disconnected(chat);
    env.worker = env.startWorker();
    await connected(chat);
    let agents = "";
    await until(() => (void chat.command("agents").then((text) => (agents = text)), agents.includes("✅ **Codex**")), "codex");
    await chat.reply("thread-1", `LIMIT ${13 * 3600} 2`);
    await until(() => offered().includes("Use Sol instead"), () => JSON.stringify(chat.cards));
    await chat.choose(chat.cards.findIndex(({ buttons }) => buttons.some(({ label }) => label === "Use Sol instead")) + 1, "Use Sol instead");
    await until(() => /Told: Another agent \(opus\)[^\n]*WRITE one\.txt[^\n]*latest message was:[^\n]*LIMIT/.test(chat.said()), () => chat.said());
  });

  it("goes on with a review that was cut off", async (t) => {
    const { chat } = await start(t);
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt\nLIMIT 0.2" });
    const reviewing = () => chat.cards.findIndex(({ buttons }) => buttons.some(({ label }) => label === "Review")) + 1;
    await until(() => reviewing() > 0, "the Review button");
    assert.match(await chat.choose(reviewing(), "Review"), /^Started/);
    await until(() => chat.said().includes("Codex's plan limit is used up, so the review waits"), () => chat.said());
    await until(() => chat.cards.some(({ buttons }) => buttons.some(({ label }) => label === "Send to author")), "the findings");
    assert.match(chat.said(), /codex carried on/);
    assert.match(chat.status(), /^✅/);
  });

  it("says in the alerts channel that a scheduled task waits", async (t) => {
    const options: Partial<HubOptions> = { scheduleEveryMs: 30 };
    const env = await start(t, {}, {}, options);
    const { port } = env.hub;
    await env.hub.close();
    options.brain = { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS };
    env.hub = await env.startHub(port);
    await connected(env.chat);
    const at = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    const task = { project: "demo", title: "Night work", prompt: "LIMIT 1", kind: "light", model: "haiku", reasoning: "medium", at };
    await env.chat.reply("main", `TOOL start_task ${JSON.stringify(task)}`);
    await until(() => env.chat.alerts.length === 2, () => JSON.stringify([env.chat.alerts, env.chat.posts]));
    assert.match(env.chat.alerts[0]!, /^⏸️ \*\*Night work\*\* waits until <t:\d+:f>, because Claude's plan limit is used up\. It is in <#thread-1>\./);
    assert.match(env.chat.alerts[1]!, /^✅ \*\*Night work\*\* is done/);
  });

  it("offers the buttons again when the news went to a hub that was lost", async (t) => {
    const env = await start(t);
    const { chat, dir } = env;
    const database = join(dir, "hub.db");
    await chat.command("task", { project: "demo", prompt: "PAUSE\nLIMIT 3600" });
    await until(() => chat.working(), "the task to run");
    execFileSync("sqlite3", [database, `VACUUM INTO '${database}.old'`]);
    await chat.reply("thread-1", "go");
    await until(() => chat.cards.length === 1, "the buttons");
    await wait(100);
    const { port } = env.hub;
    await env.hub.close();
    for (const end of ["-wal", "-shm"]) rmSync(database + end, { force: true });
    copyFileSync(`${database}.old`, database);
    env.hub = await env.startHub(port);
    await until(() => chat.cards.length === 2, "the buttons again");
    assert.match(chat.status(), /Waiting for a plan limit/);
    assert.match(chat.cards[1]!.text, /once the limit resets/);
    assert.match(await chat.choose(2, "Stop"), /^Stopping/);
    await until(() => chat.said().includes("Stopped while it waited"), "the stop");
  });
});
