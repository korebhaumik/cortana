/**
 * Gives real agents the same task through the hub and worker, with only Discord faked. Uses some quota.
 * Usage: bun run check:agents [--compiled] [MODEL...]    MODEL is a /task model name.
 * With --compiled, Claude's adapter is compiled first, as `cortana install` does.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Build } from "../src/compiled.ts";
import { setUp, until, type FakeChat } from "../test/helpers.ts";

const only = process.argv.slice(2).filter((arg) => arg !== "--compiled");
const build = process.argv.includes("--compiled") ? new Build({ dir: mkdtempSync(join(tmpdir(), "cortana-build-")) }) : undefined;
await build?.make();
const models = only.length ? only : ["haiku", "sol", "helium", "opencode"];
const cleanups: (() => Promise<void>)[] = [];
const start = () =>
  setUp({ after: (clean) => cleanups.push(clean) }, { taskMinutes: 3, opencodeModel: "opencode/deepseek-v4.1-flash-free" }, build ? { agents: build.agents() } : {});
const seconds = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`;

/** Waits for the nth result, and stops early if the task failed. */
async function result(chat: FakeChat, n: number): Promise<void> {
  const results = () => chat.said().match(/^(✅|❌)/gm) ?? [];
  await until(() => results().length >= n, () => `result ${n}. So far:\n${chat.status()}\n${chat.said()}`, 150_000);
  assert.equal(results()[n - 1], "✅", chat.said());
}

/** Writes and commits a change, then continues it from a reply. */
async function change(model: string): Promise<string> {
  const { chat, git, repo } = await start();
  const began = Date.now();
  await chat.command("task", {
    project: "demo",
    model,
    prompt: "Add a file add.mjs that exports a function add(a, b), and add.test.mjs that tests it with bun:test.",
  });
  await result(chat, 1);
  const first = seconds(began);
  const branch = /Branch `([^`]+)`/.exec(chat.said())![1]!;
  assert.match(git("show", `${branch}:add.mjs`), /export/);

  const again = Date.now();
  await chat.reply("thread-1", "Now also export a subtract(a, b) function from the same file, with a test.");
  await result(chat, 2);
  assert.match(git("show", `${branch}:add.mjs`), /subtract/);
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(git("status", "--porcelain"), "");
  assert.doesNotMatch(chat.said(), /uncommitted/);

  // Run what it wrote, in the worktree it left behind.
  const trees = git("worktree", "list", "--porcelain").matchAll(/^worktree (.+)$/gm);
  const tree = [...trees].map((match) => match[1]!).find((path) => path !== repo)!;
  execFileSync(process.execPath, ["test"], { cwd: tree, stdio: "ignore" });
  const used = chat.status().split("\n")[1]!.split(" · ")[2];
  return `${used}: ${first}, then ${seconds(again)}\n${git("log", "--format=    %h %s", `main..${branch}`)}`;
}

/** Stops it while a command is running, and checks that the command has ended. */
async function stop(model: string, n: number): Promise<string> {
  const { chat } = await start();
  const command = `sleep 300.${process.pid}${n}`; // Unique, so nothing else can match.
  await chat.command("task", { project: "demo", model, prompt: `Run the shell command "${command}" in the foreground and wait for it.` });
  const running = () => {
    try {
      return execFileSync("pgrep", ["-f", `^${command}`], { encoding: "utf8" }) !== "";
    } catch {
      return false;
    }
  };
  await until(() => running() || /^(✅|❌)/m.test(chat.said()), () => `the command to start. So far:\n${chat.status()}`, 90_000);
  assert.ok(running(), `it never ran the command: ${chat.said()}`);
  const began = Date.now();
  await chat.command("stop", {}, { channelId: "thread-1" });
  await until(() => chat.said().includes("⏹️"), "the stop", 20_000);
  assert.equal(running(), false);
  return `stopped in ${seconds(began)}, command ended`;
}

let failed = false;
async function report(name: string, work: Promise<string>): Promise<void> {
  try {
    console.log(`✅ ${name}: ${await work}`);
  } catch (error) {
    failed = true;
    console.log(`❌ ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
// Changes first, then stops, so no more than one session per agent runs at a time.
await Promise.all(models.map((model) => report(`${model} change`, change(model))));
await Promise.all(models.map((model, n) => report(`${model} stop`, stop(model, n))));
for (const clean of cleanups) await clean();
build?.remove();
process.exit(failed ? 1 : 0);
