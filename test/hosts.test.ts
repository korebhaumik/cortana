import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Enrolment } from "../src/hub/enrolment.ts";
import { hubUrl, tailscaleAddress } from "../src/network.ts";
import { join } from "../src/worker/join.ts";
import { setUp, until, type FakeChat } from "./helpers.ts";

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
    await until(() => (void list(chat).then((text) => (shown = text)), /⚪ \*\*air\*\* offline[\s\S]*🟢 \*\*mini\*\*/.test(shown)), "both hosts");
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
    await until(() => chat.status().includes("Now: sleep"), "the task");
    assert.match(await chat.command("hosts", { action: "remove", host: "Mini" }), /Removed mini/);
    await until(() => lines.some((line) => line.includes("doesn't accept this Mac")), "the refusal");
    assert.match(chat.said(), /⚠️ mini was removed\. I told it to stop/);
    assert.doesNotMatch(await list(chat), /mini/);
    assert.match(await chat.command("hosts", { action: "remove", host: "air" }), /can't be removed/);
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
