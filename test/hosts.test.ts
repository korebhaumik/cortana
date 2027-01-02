import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WebSocket } from "ws";
import { Enrolment } from "../src/hub/enrolment.ts";
import { hubUrl, tailscaleAddress } from "../src/network.ts";
import { join } from "../src/worker/join.ts";
import { chooseHost, type HostView } from "../src/hub/choose-host.ts";
import { parsePower } from "../src/worker/power.ts";
import { cable, disconnected, setUp, until, type FakeChat } from "./helpers.ts";

const codeFrom = (text: string) => /[A-Z2-9]{4}-[A-Z2-9]{4}/.exec(text)![0];
const button = (chat: FakeChat, label: string, card = 1) => chat.cards[card - 1]!.buttons.find((b) => b.label === label)!.id;
const list = (chat: FakeChat) => chat.command("hosts", { action: "list" });

describe("adding and removing hosts", { concurrency: 4 }, () => {
  it("adds a second Mac only after you confirm it, then runs tasks there", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    const mini = env.secondMac();
    const code = codeFrom(await chat.command("hosts", { action: "add" }));
    const joining = join({ ...mini.request, code });
    await until(() => chat.cards.length === 1, "the question");
    assert.match(chat.cards[0]!.text, /\*\*mini\*\* wants to join/);
    assert.doesNotMatch(await list(chat), /mini/);

    const id = button(chat, "Confirm");
    assert.match(await chat.press(1, id, { userId: "stranger" }), /belongs to someone else/);
    assert.match(await chat.press(2, id), /already closed/); // The right button on the wrong message.
    assert.match(await chat.press(1, "made-up"), /already closed/);
    assert.doesNotMatch(await list(chat), /mini/);
    assert.match(await chat.press(1, id), /got it/);
    assert.equal(await joining, "mini");
    assert.match(await chat.press(1, id), /already closed/);

    await env.worker.close();
    mini.start();
    let shown = "";
    await until(() => (void list(chat).then((text) => (shown = text)), /⚪ \*\*air\*\*\n\*\*Offline\*\*[\s\S]*🟢 \*\*mini\*\*/.test(shown)), "both hosts");
    await chat.command("task", { project: "demo", prompt: "WRITE there.txt" });
    await until(() => chat.said().includes("✅"), "the task");
    assert.match(chat.status(), /demo on mini/);
    assert.equal(env.git("log", "--all", "--oneline", "--", "there.txt"), ""); // It is in the mini's copy only.
  });

  it("refuses wrong, used and uninvited codes, and a declined Mac", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    const { request } = env.secondMac();
    await assert.rejects(join({ ...request, code: "AAAA-AAAA" }), /isn't expecting a new host/);
    const code = codeFrom(await chat.command("hosts", { action: "add" }));
    await assert.rejects(join({ ...request, code: "AAAA-AAAA" }), /wrong or has expired/);
    await assert.rejects(join({ ...request, code, name: "AIR" }), /already a host called AIR/);
    const joining = join({ ...request, code });
    joining.catch(() => {});
    await until(() => chat.cards.length === 1, "the question");
    await assert.rejects(join({ ...request, code }), /isn't expecting/); // One code, one Mac.
    await chat.press(1, button(chat, "Decline"));
    await assert.rejects(joining, /You declined it/);
    assert.doesNotMatch(await list(chat), /mini/);
  });

  it("cuts off a removed host at once, and stops its task", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    const mini = env.secondMac();
    const joining = join({ ...mini.request, code: codeFrom(await chat.command("hosts", { action: "add" })) });
    await until(() => chat.cards.length === 1, "the question");
    await chat.press(1, button(chat, "Confirm"));
    await joining;
    await env.worker.close();
    const lines: string[] = [];
    mini.start({ log: (line) => lines.push(line) });
    await until(() => lines.includes("connected to the hub"), "the mini");
    await chat.command("task", { project: "demo", prompt: "SLEEP 97541" });
    await until(() => chat.status().includes("**Now** · sleep"), "the task");
    assert.match(await chat.command("hosts", { action: "remove", host: "Mini" }), /Removed mini/);
    await until(() => lines.some((line) => line.includes("doesn't accept this Mac")), "the refusal");
    assert.match(chat.said(), /⚠️ mini was removed\. I told it to stop/);
    assert.doesNotMatch(await list(chat), /mini/);
    assert.match(await chat.command("hosts", { action: "remove", host: "air" }), /can't be removed/);
  });

  it("closes the question of a Mac that is removed while it is away", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    const network = await cable(env.hub.port);
    t.after(async () => void network.close());
    await env.secondMac().add({ hubUrl: network.url });
    await env.worker.close();
    await chat.command("task", { project: "demo", prompt: `ASK {"color":{"type":"string","enum":["Red","Blue"]}}`, host: "mini" });
    const buttons = () => chat.cards.at(-1)!.buttons.map(({ label }) => label);
    await until(() => buttons().includes("Dismiss"), "the question");
    await until(() => chat.status().includes("Needs your answer"), "the status");
    network.cut();
    await disconnected(chat);
    await chat.command("hosts", { action: "remove", host: "mini" });
    await until(() => !buttons().length, "the question to close");
    const waiting = await chat.command("waiting");
    assert.match(waiting, /Failed or interrupted/);
    assert.doesNotMatch(waiting, /Questions/);
    assert.match(await chat.command("waiting", { clear: "all" }), /Took .* off the list/);
    assert.match(chat.status(), /mini was removed/);
  });

  it("limits how long and how often a code can be tried", () => {
    let now = 0;
    const codes = new Enrolment(() => now);
    const first = codes.issue();
    assert.ok(codes.check(` ${first.toLowerCase()} `));
    now = Enrolment.LIFETIME_MS;
    assert.equal(codes.check(first), false);
    const second = codes.issue();
    assert.equal(codes.check(first), false);
    for (let n = 0; n < 4; n++) codes.check("nope");
    assert.equal(codes.check(second), false);
  });

  it("finds the Tailscale address and builds the hub's", () => {
    const at = (address: string) => [{ address, family: "IPv4" }] as never;
    assert.equal(tailscaleAddress({ en0: at("100.70.0.1"), utun3: at("100.101.2.3") }), "100.101.2.3");
    assert.equal(tailscaleAddress({ en0: at("192.168.1.2"), utun3: at("100.200.2.3") }), undefined);
    assert.equal(hubUrl("mini", 4680), "ws://mini:4680");
    assert.equal(hubUrl("100.64.0.1:99", 4680), "ws://100.64.0.1:99");
    assert.throws(() => hubUrl("http://x/y", 1), /not a host name/);
  });
});

const host = (name: string, more: Partial<HostView> = {}): HostView => ({
  name,
  online: true,
  paused: false,
  projects: ["demo"],
  active: 0,
  maxTasks: 1,
  portable: false,
  savingPower: false,
  agents: [{ id: "claude", ready: true, detail: "" }],
  ...more,
});
const air = (more: Partial<HostView> = {}) => host("kores-macbook-air", { portable: true, ...more });
const mini = (more: Partial<HostView> = {}) => host("researchs-mac-mini", more);

describe("choosing a host", () => {
  const pick = (hosts: HostView[], more: { host?: string; usual?: string } = {}) => {
    const choice = chooseHost(hosts, { project: "demo", agent: "claude", ...more });
    return "host" in choice ? choice.host.name.split("-").at(-1) : choice.problem;
  };

  it("prefers the one you name, then the usual one, then one that stays put, then the least busy", () => {
    assert.equal(pick([air(), mini()]), "mini");
    assert.equal(pick([air(), mini({ active: 3 })]), "mini");
    assert.equal(pick([air(), mini()], { usual: "Kores-MacBook-Air" }), "air");
    assert.equal(pick([air(), mini()], { usual: "kores-macbook-air", host: "mini" }), "mini");
    assert.equal(pick([mini({ active: 1 }), host("spare")]), "spare");
    assert.equal(pick([host("full", { active: 1 }), host("half", { active: 1, maxTasks: 2 })]), "half");
  });

  it("skips a host that can't do it, and says why if none can", () => {
    const signedOut = [{ id: "claude", ready: false, detail: "not signed in" }];
    assert.equal(pick([air(), mini({ online: false })], { usual: "researchs-mac-mini" }), "air");
    assert.equal(pick([air(), mini({ paused: true })]), "air");
    assert.equal(pick([air(), mini({ projects: [] })]), "air");
    assert.equal(pick([air(), mini({ agents: signedOut })]), "air");
    assert.equal(pick([air(), mini({ agents: undefined })]), "mini"); // Still checking isn't a no.
    const none = pick([air({ savingPower: true }), mini({ online: false })])!;
    assert.match(none, /air is on battery[\s\S]*mini is offline/);
  });

  it("lets a name override battery and sign-in, but not a pause", () => {
    assert.equal(pick([air({ savingPower: true }), mini()], { host: "air" }), "air");
    assert.match(pick([air(), mini({ paused: true })], { host: "mini" })!, /mini is paused/);
    assert.match(pick([air(), mini()], { host: "a" })!, /don't know a single host/);
    assert.match(pick([air()], { host: "" })!, /air/);
  });

  it("reads the power state", () => {
    const battery = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t80%; discharging";
    assert.deepEqual(parsePower(battery), { portable: true, onBattery: true });
    assert.deepEqual(parsePower(battery.replace("Battery Power", "AC Power")), { portable: true, onBattery: false });
    assert.deepEqual(parsePower("Now drawing from 'AC Power'\n"), { portable: false, onBattery: false });
  });
});

describe("two Macs", { concurrency: 4 }, () => {
  it("runs work on both, where you or its usual host say", async (t) => {
    const env = await setUp(t);
    const { chat } = env;
    const second = env.secondMac();
    await second.add();
    assert.match(await chat.command("task", { project: "demo", prompt: "WRITE a.txt", host: "mini" }), /on mini/);
    assert.match(await chat.command("task", { project: "demo", prompt: "WRITE b.txt", host: "air" }), /on air/);
    for (const n of [1, 2]) await until(() => chat.said(n).includes("✅"), `task ${n}`);
    assert.match(env.git("log", "--all", "--oneline"), /add b\.txt/);
    assert.doesNotMatch(env.git("log", "--all", "--oneline"), /add a\.txt/);

    await chat.command("hosts", { action: "usual", project: "demo", host: "mini" });
    assert.match(await chat.command("task", { project: "demo", prompt: "SAY hi" }), /on mini/);
    assert.match(await chat.command("hosts", { action: "pause", host: "mini" }), /no new tasks/);
    assert.match(await chat.command("task", { project: "demo", prompt: "SAY hi" }), /on air/);
    await list(chat);
    const resume = chat.listButtons.find(({ label }) => label === "Resume")!;
    assert.match(await chat.pressListed(resume, { userId: "stranger" }), /someone else/);
    assert.match(await chat.pressListed(resume), /🟢 \*\*mini\*\*/);
    assert.deepEqual(chat.listButtons.map(({ label }) => label), ["Pause", "Pause"]);
    assert.match(await chat.command("task", { project: "demo", prompt: "SAY hi" }), /on mini/);
  });

  it("carries on through a dropped connection, reporting once and in order", async (t) => {
    const env = await setUp(t, {}, undefined, { offlineAfterMs: 300 });
    const { chat } = env;
    const second = env.secondMac();
    const link = await cable(env.hub.port);
    t.after(() => void link.close());
    await second.add({ hubUrl: link.url });
    await chat.command("task", { project: "demo", prompt: "WRITE one.txt\nSLEEP 1\nWRITE two.txt", host: "mini" });
    await until(() => chat.status().includes("**Now** · sleep"), "the task to work");
    link.cut();
    await until(() => chat.said().includes("mini is offline"), "the notice");
    assert.match(chat.status(), /^⚙️[^]*\*\*Status\*\* · 🔌 mini is offline/);
    assert.match(await chat.command("task", { project: "demo", prompt: "x", host: "mini" }), /mini is offline/);
    await new Promise((resolve) => setTimeout(resolve, 1500)); // It finishes while cut off.
    assert.doesNotMatch(chat.said(), /✅/);
    link.mend();
    await until(() => chat.said().includes("✅"), "the stored result");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.match(chat.said(), /offline[\s\S]*is back[\s\S]*✅/);
    assert.equal(chat.said().match(/2 commits · 2 files changed/g)?.length, 1);
    assert.doesNotMatch(chat.status(), /offline/);
  });

  it("stays quiet about a short drop", async (t) => {
    const env = await setUp(t, {}, undefined, { offlineAfterMs: 2000 });
    const link = await cable(env.hub.port);
    t.after(() => void link.close());
    await env.secondMac().add({ hubUrl: link.url });
    await env.chat.command("task", { project: "demo", prompt: "SLEEP 1\nWRITE one.txt", host: "mini" });
    await until(() => env.chat.status().includes("**Now** · sleep"), "the task to work");
    link.cut();
    setTimeout(link.mend, 200);
    await until(() => env.chat.said().includes("✅"), "the result");
    assert.doesNotMatch(env.chat.said(), /offline|is back/);
  });

  it("delivers a stop once the host is back", async (t) => {
    const env = await setUp(t, {}, undefined, { offlineAfterMs: 200 });
    const { chat } = env;
    const link = await cable(env.hub.port);
    t.after(() => void link.close());
    await env.secondMac().add({ hubUrl: link.url });
    await chat.command("task", { project: "demo", prompt: "SLEEP 97542", host: "mini" });
    await until(() => chat.status().includes("**Now** · sleep"), "the task to work");
    link.cut();
    await until(() => chat.said().includes("mini is offline"), "the notice");
    assert.match(await chat.command("stop", {}, { channelId: "thread-1" }), /as soon as it's back/);
    await until(() => chat.status().includes("stop pending"), "the pending stop");
    link.mend();
    await until(() => chat.said().includes("⏹️ Stopped at your request"), "the stop");
    assert.doesNotMatch(chat.status(), /pending|offline/);
  });

  it("notices a Mac that vanishes without closing its connection", async (t) => {
    const env = await setUp(t, {}, undefined, { heartbeatMs: 100, offlineAfterMs: 100 });
    const second = env.secondMac();
    await second.add();
    const silent = new WebSocket(`ws://127.0.0.1:${env.hub.port}`, { headers: { authorization: `Bearer ${second.key}` }, autoPong: false });
    await new Promise((resolve) => silent.once("open", resolve));
    const closed = new Promise((resolve) => silent.once("close", resolve));
    await closed; // It never answered a ping, so the hub gave up on it.
  });
});
