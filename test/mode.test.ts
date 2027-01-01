import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { modeIn } from "../src/hub/hub.ts";
import { connected, disconnected, setUp, until, type FakeChat } from "./helpers.ts";

const idOf = (chat: FakeChat, n = 1) => /`(\w{6})`/.exec(chat.status(n))![1]!;
const says = (chat: FakeChat, text: string, n = 1) => until(() => chat.said(n).includes(text), () => chat.said(n));
const planReady = (chat: FakeChat) => until(() => chat.status().includes("Plan ready"), () => chat.said());

/** With a setup command that leaves a line each time it runs. */
async function withSetup(t: Parameters<typeof setUp>[0]) {
  const env = await setUp(t);
  const { chat, dir, repo } = env;
  await env.worker.close();
  await disconnected(chat);
  const config = { name: "air", maxTasks: 1, workOnBattery: false, taskMinutes: 1, quietMinutes: 10, opencodeModel: "free/model", projects: { demo: { path: repo, setup: 'echo ran >> "$PWD.setup"' } } };
  env.worker = env.startWorker({ config });
  await connected(chat);
  await chat.command("task", { project: "demo", prompt: "SAY hello" });
  await until(() => chat.said().includes("✅ hello"), () => chat.said());
  const tree = join(dir, "worktrees/demo", idOf(chat));
  return { ...env, tree, setups: () => readFileSync(`${tree}.setup`, "utf8") };
}

describe("switching a task's mode", { concurrency: 4 }, () => {
  it("recognizes a request for nothing else", () => {
    for (const [text, mode, model] of [
      ["Could you set the session to plan mode?", "plan"],
      ["plan mode please", "plan"],
      ["switch sol to plan mode", "plan", "sol"],
      ["For this session use plan-mode", "plan"],
      ["set the mode to plan", "plan"],
      ["turn on plan mode", "plan"],
      ["turn plan mode off", "agent"],
      ["exit plan mode", "agent"],
      ["ok, switch back to agent mode", "agent"],
    ] as const) {
      assert.deepEqual(modeIn(text), { mode, ...(model ? { model } : {}) }, text);
    }
    for (const text of ["are you in plan mode?", "switch to plan mode and look at the login page", "add a plan mode", "don't use plan mode", "set the app to dark mode", "plan the login page"]) {
      assert.equal(modeIn(text), undefined, text);
    }
  });

  it("plans the next step of finished work, builds it on your go-ahead, and sets up only once", async (t) => {
    const { chat, tree, setups } = await withSetup(t);
    await chat.reply("thread-1", "WRITE a.txt");
    await says(chat, "Wrote a.txt");
    await until(() => chat.status().startsWith("✅"), "the first work");
    await chat.reply("thread-1", "Could you set the session to plan mode?");
    await says(chat, "Plan mode is on. From your next message on");
    await chat.reply("thread-1", "WRITE b.txt");
    await planReady(chat);
    assert.match(chat.said(), /Plan 1: WRITE b\.txt/);
    assert.ok(existsSync(join(tree, "a.txt")));
    assert.equal(existsSync(join(tree, "b.txt")) || existsSync(join(tree, "planned.txt")), false);
    await chat.reply("thread-1", "go ahead");
    await says(chat, "Wrote b.txt");
    await until(() => chat.status().startsWith("✅"), "the build");
    assert.match(chat.said(), /2 commits/);
    assert.equal(setups(), "ran\n");
  });

  it("ends the planning without building the plan", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt", plan: "true", model: "sol" });
    await planReady(chat);
    await chat.reply("thread-1", "plan mode");
    await says(chat, "already in plan mode");
    await chat.command("mode", { plan: "false" }, { channelId: "thread-1" });
    await says(chat, "Agent mode is on. From your next message on");
    await chat.reply("thread-1", "WRITE c.txt");
    await says(chat, "Wrote c.txt");
    await until(() => chat.status().startsWith("✅"), "the work");
    const tree = join(dir, "worktrees/demo", idOf(chat));
    assert.ok(existsSync(join(tree, "c.txt")));
    assert.equal(existsSync(join(tree, "a.txt")), false);
  });

  it("lets a running agent finish first", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "PAUSE\nWRITE a.txt" });
    await until(() => chat.status().includes("**Now** · waiting"), "the agent to work");
    await chat.command("mode", { plan: "true", reasoning: "high" }, { channelId: "thread-1" });
    await says(chat, "Until then it can still change files");
    assert.match(chat.said(), /Reasoning is set to high/);
    await chat.reply("thread-1", "go on");
    await says(chat, "Wrote a.txt");
    await until(() => chat.status().startsWith("✅"), "the work");
    await chat.reply("thread-1", "WRITE b.txt");
    await planReady(chat);
    assert.match(chat.status(), /opus, high/);
    assert.equal(existsSync(join(dir, "worktrees/demo", idOf(chat), "b.txt")), false);
  });

  it("applies to a queued task, and can be taken back", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.status().includes("**Now** · waiting"), "the first task");
    for (const n of [2, 3]) {
      await chat.command("task", { project: "demo", prompt: `WRITE ${n}.txt` });
      await says(chat, "ahead", n);
      await chat.reply(`thread-${n}`, "switch to plan mode");
      await says(chat, "When this task starts, the agent only plans", n);
    }
    await chat.reply("thread-3", "switch back to agent mode");
    await says(chat, "as before", 3);
    await chat.reply("thread-1", "go on");
    await says(chat, "Plan 1: WRITE 2.txt", 2);
    await says(chat, "Wrote 3.txt", 3);
  });

  it("says so if the model has no plan mode", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "SAY one", model: "opencode" });
    await says(chat, "✅ one");
    await chat.reply("thread-1", "switch to plan mode");
    await says(chat, "opencode can't be kept from changing files");
  });
});
