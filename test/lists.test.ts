import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { writeBrief } from "../src/hub/brief.ts";
import { layOutList } from "../src/hub/discord.ts";
import { agentsCard, bar, fromNow, hostsCard, schedulesCard, statusCard, usageCard } from "../src/hub/lists.ts";
import { Waiting } from "../src/hub/waiting.ts";
import { HubStore } from "../src/store/hub-store.ts";
import { wordsOf } from "./helpers.ts";

/** Every part of a card counts, also those inside others. */
const partsIn = (json: object): number =>
  1 + Object.entries(json).reduce((sum, [key, value]) => sum + (key === "components" ? (value as object[]).reduce((all, each) => all + partsIn(each), 0) : key === "accessory" ? partsIn(value as object) : 0), 0);

function fits(card: Parameters<typeof layOutList>[0]): void {
  assert.ok(partsIn(layOutList(card, "1").toJSON()) <= 40, "too many parts for Discord");
  assert.ok(wordsOf(card).length <= 4000, `too long for Discord: ${wordsOf(card).length}`);
}

function store(t: { after(clean: () => void): void }): HubStore {
  const dir = mkdtempSync(join(tmpdir(), "cortana-lists-"));
  const made = new HubStore(join(dir, "hub.db"));
  t.after(() => {
    made.close();
    rmSync(dir, { recursive: true });
  });
  return made;
}

const add = (to: HubStore, id: string, more = {}) =>
  to.add({ id, project: "demo", host: "air", prompt: id, title: id, model: "haiku", reasoning: "medium", kind: "light", review_of: null, thread_id: id, status_id: id, ...more });

describe("lists", () => {
  it("draw a bar that is only empty or full when the plan is", () => {
    assert.deepEqual([0, 1, 47, 88, 99, 100, 130].map((used) => bar(used).split("▰").length - 1), [0, 1, 8, 14, 15, 16, 16]);
  });

  it("say when a limit resets", () => {
    const minutes = (n: number) => fromNow(n * 60_000, 0);
    assert.deepEqual([-5, 0, 1, 59, 60, 170, 1439, 1440, 5760].map(minutes), ["any moment now", "any moment now", "in 1 minute", "in 59 minutes", "in 1 hour", "in 3 hours", "in 24 hours", "in 1 day", "in 4 days"]);
  });

  it("show how much of each plan is used", () => {
    const limits = [{ name: "Week", used: 88 }, { name: "5 hours", used: 62, resets: Date.now() + 2 * 3_600_000 }];
    const one = usageCard([{ host: "mini", agents: [{ name: "Claude", plan: "max", limits }, { name: "Codex", limits: [], problem: "not signed in" }] }]);
    assert.equal(wordsOf(one), "📊 **Plan usage on mini**\n**Claude** · max\n5 hours · **62%** · resets in 2 hours\n▰▰▰▰▰▰▰▰▰▰▱▱▱▱▱▱\nWeek · **88%** ⚠️\n▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱\n**Codex** · not signed in");
    fits(one);
    fits(usageCard(Array.from({ length: 6 }, (_, n) => ({ host: `mac-${n}`, agents: ["Claude", "Codex", "Antigravity"].map((name) => ({ name, limits })) }))));
  });

  it("show what each Mac does, and tasks by how they stand", (t) => {
    const tasks = store(t);
    for (const id of ["asks", "runs", "done", "fails"]) add(tasks, id);
    for (const id of ["asks", "runs"]) tasks.setState(id, "running");
    tasks.setQuestion("asks", "q");
    tasks.setState("done", "done");
    tasks.setState("fails", "failed");
    const hosts = [
      { name: "air", online: true, paused: false, running: 2, places: 3 },
      { name: "mini", online: true, paused: false, running: 0, places: 1 },
      { name: "old", online: false, paused: true, running: 0, places: 1 },
    ];
    const card = statusCard(hosts, tasks.active(), tasks.ended(8));
    assert.equal(
      wordsOf(card),
      "🟢 **air** 2 of 3 running\n🟢 **mini** free\n⚪ **old** offline\n**In progress**\n❓ <#asks> · demo · `asks`\n⚙️ <#runs> · demo · `runs`\n**Recent**\n❌ <#fails> · demo · `fails`\n✅ <#done> · demo · `done`",
    );
    fits(card);
    assert.match(wordsOf(statusCard([], [], [])), /No tasks yet/);
  });

  it("show what is planned, with a button for each", () => {
    const now = new Date(2026, 11, 31, 9).getTime();
    const plan = (id: string, more: object = {}) => ({ id, title: "Call", work: { kind: "reminder" as const, text: "x" }, first: "", repeat: null, due: now + 7_200_000, last: null, result: null, running: false, ...more });
    const after = (id: string, title = "Notes") => ({ id, after: "aaaaaa", title, afterTitle: "Login", work: { kind: "research" as const, prompt: "", model: "haiku" as const, postTo: "alerts" as const } });
    const card = schedulesCard([plan("one"), plan("two", { repeat: "weekdays", due: now + 82_800_000 }), plan("three", { running: true })], [after("four")], "", now);
    assert.equal(
      wordsOf(card),
      "📅 **Planned: 4**\n⏰ **Call**\n-# Today 11:00 · one\n⏰ **Call**\n-# Weekdays · next tomorrow 08:00 · two\n⏰ **Call**\n-# Running now · three\n**After other work**\n🔎 **Notes**\n-# After Login · four",
    );
    const long = "*".repeat(100);
    const full = schedulesCard(Array.from({ length: 50 }, (_, n) => plan(`a${n}`, { title: long })), Array.from({ length: 50 }, (_, n) => ({ ...after(`b${n}`, long), afterTitle: long })), long);
    const buttons = full.parts.flatMap((part) => (part !== "line" && part.button && "id" in part.button ? [part.button.id] : []));
    assert.deepEqual([buttons.length, buttons[0], buttons[4]], [8, "cancel:a0", "cancel:b0"]);
    fits(full);
  });

  it("show each Mac, and what stops it from working", (t) => {
    const tasks = store(t);
    for (const id of ["runs", "queued", "waits"]) add(tasks, id);
    tasks.setState("runs", "running");
    const [runs, queued, waits] = ["runs", "queued", "waits"].map((id) => tasks.get(id)!);
    const well = ["claude", "codex"].map((id) => ({ id, ready: true, detail: "signed in" }));
    const mac = (name: string, more: object = {}) => ({ name, online: true, paused: false, savingPower: false, tasks: [], places: 2, projects: ["scratch", "catan"], agents: well, ...more });
    const calm = hostsCard([mac("air")]);
    assert.equal(calm.tone, "green");
    assert.equal(wordsOf(calm), "🖥️ **Your Macs**\n-# Connected · nothing running\n🟢 **air**\n**Running** · 0 of 2\n**Projects** · scratch, catan\n**Agents** · all 2 ready");
    const card = hostsCard([
      mac("air", { tasks: [runs, queued], savingPower: true }),
      mac("mini", { paused: true, projects: [], agents: [...well, { id: "opencode", ready: false, detail: "didn't answer its check" }, { id: "antigravity", ready: false, detail: "not installed" }] }),
      mac("old", { online: false, tasks: [waits], agents: undefined }),
    ]);
    assert.equal(card.tone, "yellow");
    assert.equal(
      wordsOf(card),
      "🖥️ **Your Macs**\n-# 2 of 3 connected · 1 task running\n🟢 **air**\n**On battery** · only used if you name it\n**Running** · 1 of 2 · 1 queued\n⚙️ <#runs>\n**Projects** · scratch, catan\n**Agents** · all 2 ready\n⏸️ **mini**\n**Paused** · gets no new tasks\n**Projects** · none yet\n**Agents** · ❌ OpenCode needs you\n⚪ **old**\n**Offline** · 1 task waits for it",
    );
    assert.deepEqual(card.parts.flatMap((part) => (part !== "line" && part.button && "id" in part.button ? [part.button.id] : [])), ["pause:air", "unpause:mini"]);
    const busy = Array.from({ length: 5 }, () => ({ ...runs!, thread_id: "1234567890123456789" }));
    fits(hostsCard(Array.from({ length: 20 }, (_, n) => mac(`${"m".repeat(60)}${n}`, { tasks: busy, paused: true, savingPower: true, projects: Array(30).fill("my_project_") }))));
  });

  it("show which agents are ready, and first what needs you", () => {
    const now = Date.parse("2026-12-31T12:00:00Z");
    const claude = { id: "claude", ready: true, detail: "signed in", expires: "2027-01-26T12:00:00Z" };
    const signedOut = { id: "codex", ready: false, detail: "not signed in. On that Mac, run: codex login" };
    const others = [{ id: "antigravity", ready: false, detail: "not installed" }, { id: "opencode", ready: true, detail: "installed; provider sign-ins aren't checked" }];
    const one = agentsCard([{ host: "air", agents: [claude, signedOut, ...others] }], now);
    assert.equal(one.tone, "red");
    assert.equal(
      wordsOf(one),
      "🤖 **Agents**\n-# 1 needs you · 2 ready · air\n❌ **Codex** · not signed in\n-# Run this on that Mac:\n`codex login`\n✅ **Claude** · signed in until 26 January\n⚪ **Antigravity** · not installed\n✅ **OpenCode** · installed\n-# Its providers' sign-ins aren't checked",
    );
    const two = agentsCard([{ host: "air", agents: [claude] }, { host: "mini", agents: [{ ...claude, expires: "2027-01-03T12:00:00Z" }] }], now);
    assert.equal(two.tone, "green");
    assert.equal(wordsOf(two), "🤖 **Agents**\n-# All ready on 2 Macs\n**air**\n✅ **Claude** · signed in until 26 January\n**mini**\n⚠️ **Claude** · signed in until 3 January");
    assert.match(wordsOf(agentsCard([{ host: "air", agents: undefined }])), /Still checking on air\nStill checking\. Try again/);
    const broken = Array.from({ length: 4 }, () => ({ id: "x", ready: false, detail: "_".repeat(400) }));
    fits(agentsCard(Array.from({ length: 12 }, () => ({ host: "m".repeat(60), agents: [...broken, claude] }))));
  });

  it("fit in one card however much waits on you", async (t) => {
    const tasks = store(t);
    const url = `https://github.com/${"o".repeat(39)}/${"r".repeat(60)}/pull/12345`;
    for (let n = 0; n < 60; n++) {
      const id = `t${String(n).padStart(5, "0")}`;
      const place = `1234567890123${id.slice(1)}`;
      add(tasks, id, { title: "*".repeat(90), project: "_".repeat(60), thread_id: place, status_id: place });
      if (n % 5 === 0) {
        tasks.setState(id, "running");
        tasks.setQuestion(id, "q");
      } else tasks.setState(id, n % 5 === 1 ? "failed" : "done");
      if (n % 5 === 2) tasks.setPullRequest(id, url);
      if (n % 5 === 3) tasks.setPlanning(id, true);
    }
    const list = new Waiting({ store: tasks, pulls: async () => undefined, alert: async () => {}, redact: (text) => text, mayAct: () => true, act: (work) => work(), log: () => {} });
    const card = await list.card();
    assert.match(wordsOf(card), /Waiting on you: 60/);
    assert.equal(card.parts.filter((part) => part !== "line" && part.button).length, 7);
    fits(card);

    const now = Date.now();
    const limits = [{ name: "5 hours", used: 40 }, { name: "Week", used: 90, resets: now + 60_000 }];
    const brief = writeBrief({
      since: now - 86_400_000,
      ended: [],
      active: tasks.active().map((task) => ({ ...task, question: null })),
      waiting: await list.forBrief(),
      planned: Array.from({ length: 20 }, () => ({ title: "_".repeat(100), due: now, work: { kind: "reminder" as const, text: "x" } })),
      usage: Array.from({ length: 5 }, (_, n) => ({ host: `mac-${n}`, agents: ["Claude", "Codex", "Antigravity"].map((name) => ({ name, limits })) })),
    });
    assert.equal(brief.tone, "yellow");
    assert.match(wordsOf(brief), /And 55 more in `\/waiting`/);
    assert.match(wordsOf(brief), /Claude on mac-0 · Week \*\*90%\*\* ⚠️ · resets/);
    // Questions and plans come first, even if other work has waited longer.
    assert.match(brief.parts.flatMap((part) => (part !== "line" && part.button ? [[...part.text][0]] : [])).join(""), /^(?:❓|📝){5}$/u);
    fits(brief);
  });
});
