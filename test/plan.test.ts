import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { connected, disconnected, setUp, until, type FakeChat } from "./helpers.ts";
import { onGitHub } from "./github.ts";

const idOf = (chat: FakeChat, n = 1) => /`(\w{6})`/.exec(chat.status(n))![1]!;
const plan = (chat: FakeChat, prompt: string, more: Record<string, string> = {}) => chat.command("task", { project: "demo", prompt, plan: "true", ...more });
const ready = (chat: FakeChat, n = 1) => until(() => chat.cards.filter((card) => card.buttons.some(({ label }) => label === "Build it")).length === n && chat.status().includes("Plan ready"), () => chat.said());

describe("planning first", { concurrency: 4 }, () => {
  it("changes nothing until the go-ahead, however long you talk about the plan", async (t) => {
    const { chat, dir, git, created } = await onGitHub(t);
    assert.match(await plan(chat, "WRITE a.txt"), /^Started/);
    await chat.choose(1, "Build it");
    await until(() => chat.said().includes("Wrote a.txt"), () => chat.said());
    assert.match(chat.said(), /📝 Plan 1: WRITE a\.txt/);
    assert.ok(chat.said().indexOf("Plan 1") < chat.said().indexOf("Wrote"));
    await until(() => created().length === 1, "the pull request");
    assert.equal(existsSync(join(dir, "worktrees/demo", idOf(chat), "planned.txt")), false);
    assert.match(git("log", "--format=%s", "feat/write-txt"), /add a\.txt/);
  });

  for (const model of ["opus", "sol"]) {
    it(`goes back and forth with ${model}, and starts when you say so`, async (t) => {
      const { chat, dir, git, created } = await onGitHub(t);
      await plan(chat, "WRITE a.txt", { model });
      await ready(chat);
      assert.match(chat.status(), /📝 .*WRITE[^]*\*\*Plan ready\*\* · waiting for your go-ahead/);
      assert.match(await chat.command("waiting"), /Waiting on you: 1\*\*\n📝 \*\*Plans that need your go-ahead/);
      assert.ok(chat.cards[0]!.notify);
      assert.doesNotMatch(chat.said(), /commits? ·/);
      assert.equal(created().length, 0);
      const tree = join(dir, "worktrees/demo", idOf(chat));
      // Still planning, so it can't change anything now either.
      await chat.reply("thread-1", "SAY Plan 2: use b instead\nSNEAK touch sneaky.txt");
      await until(() => chat.cards.length === 2, "the second plan");
      assert.deepEqual(readdirSync(tree).sort(), [".git", "README.md"]);
      assert.equal(git("rev-list", "--count", "main..feat/write-txt"), "0");
      await chat.reply("thread-1", "Looks good, go ahead!");
      await until(() => created().length === 1 && chat.status().startsWith("✅"), () => chat.said());
      assert.doesNotMatch(chat.status(), /plan/i);
      assert.ok(existsSync(join(tree, "a.txt")));
      await chat.reply("thread-1", "WRITE b.txt"); // An ordinary reply from now on.
      await until(() => chat.said().includes("Wrote b.txt"), () => chat.said());
    });
  }

  it("leaves a message that only starts like a go-ahead to the agent", async (t) => {
    const { chat } = await setUp(t);
    await plan(chat, "WRITE a.txt");
    await ready(chat);
    await chat.reply("thread-1", "go ahead and explain it\nSAY explained");
    await until(() => chat.said().includes("explained"), "the answer");
    await ready(chat, 1);
    assert.doesNotMatch(chat.said(), /Wrote/);
  });

  it("runs the setup command only once it builds, even after a restart", async (t) => {
    const env = await setUp(t);
    const { chat, dir, repo } = env;
    const config = { name: "air", maxTasks: 1, workOnBattery: false, taskMinutes: 1, quietMinutes: 10, opencodeModel: "free/model", projects: { demo: { path: repo, setup: 'echo ran >> "$PWD.setup"' } } };
    const restart = async () => {
      await env.worker.close();
      await disconnected(chat);
      env.worker = env.startWorker({ config });
      await connected(chat);
    };
    await restart();
    await plan(chat, "WRITE a.txt");
    await ready(chat);
    const file = join(dir, "worktrees/demo", `${idOf(chat)}.setup`);
    assert.equal(existsSync(file), false);
    await restart();
    await chat.choose(1, "Build it");
    await until(() => chat.status().startsWith("✅"), () => chat.status());
    assert.equal(readFileSync(file, "utf8"), "ran\n");
  });

  it("only plans with models that can be kept from building, and has nothing to review yet", async (t) => {
    const { chat } = await setUp(t);
    assert.match(await plan(chat, "WRITE a.txt", { model: "helium" }), /can't plan first/);
    await plan(chat, "WRITE a.txt");
    await ready(chat);
    assert.equal(chat.cards.length, 1);
  });

  it("gives the plan to a model that takes over", async (t) => {
    const { chat, dir } = await setUp(t);
    await plan(chat, "WRITE a.txt");
    await ready(chat);
    await chat.reply("thread-1", "LIMIT 3600 1");
    await until(() => chat.cards.some(({ buttons }) => buttons.some(({ label }) => label === "Use Sol instead")), () => chat.said());
    const card = chat.cards.findIndex(({ buttons }) => buttons.some(({ label }) => label === "Use Sol instead")) + 1;
    await chat.choose(card, "Use Sol instead");
    await until(() => chat.status().includes("Plan ready"), () => chat.said());
    const told = readFileSync(join(dir, "worktrees/demo", `${idOf(chat)}.planned`), "utf8");
    assert.match(told, /^Another agent \(opus\)[^]*latest plan[^]*Plan 1: WRITE a\.txt[^]*asked for:\n\nWRITE a\.txt[^]*only the planning/);
    assert.match(chat.status(), /Plan ready[^]*sol, medium/);
  });
});

it("says what it is going to do before heavy work, and goes ahead", async (t) => {
  const { chat } = await setUp(t);
  await chat.command("task", { project: "demo", prompt: "SAY What I'll do:\\n- add a file\nWRITE a.txt" });
  await until(() => chat.said().includes("Wrote a.txt"), () => chat.said());
  assert.match(chat.said(), /📝 \*\*What I'll do\*\*\n- add a file\n[^]*Wrote a\.txt/);
  assert.equal(chat.said().match(/add a file/g)!.length, 1);
  await chat.command("task", { project: "demo", prompt: "SAY hi", model: "haiku" });
  await until(() => chat.said(2).includes("✅"), "the light task");
  assert.doesNotMatch(chat.said(2), /What I'll do/);
});
