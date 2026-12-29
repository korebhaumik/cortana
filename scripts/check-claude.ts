/** Runs real Claude Code tasks through the hub and worker, with only Discord faked. Uses a little plan quota. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { AGENTS } from "../src/agents/commands.ts";
import { setUp, until } from "../test/helpers.ts";

const cleanups: (() => Promise<void>)[] = [];
const start = () => setUp({ after: (clean) => cleanups.push(clean) }, { taskMinutes: 3 }, AGENTS.claude);
const seconds = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`;

async function change() {
  const { chat, git, repo } = await start();
  const began = Date.now();
  await chat.command("task", {
    project: "demo",
    prompt: "Add a file add.mjs that exports a function add(a, b), and add.test.mjs that tests it with node:test.",
  });
  await until(() => /Branch `/.test(chat.said()), "the first result", 120_000);
  const first = seconds(began);
  const branch = /Branch `([^`]+)`/.exec(chat.said())![1]!;
  const said = chat.said();
  assert.match(said, /^✅/);
  assert.match(git("show", `${branch}:add.mjs`), /export/);

  const again = Date.now();
  await chat.reply("thread-1", "Now also export a subtract(a, b) function from the same file, with a test.");
  await until(() => (chat.said().match(/Branch `/g) ?? []).length === 2, "the second result", 120_000);
  assert.match(git("show", `${branch}:add.mjs`), /subtract/);
  assert.equal(git("branch", "--show-current"), "main");
  assert.equal(git("status", "--porcelain"), "");
  console.log(`--- change: ${first}, then ${seconds(again)}\n${chat.status()}\n\n${chat.said()}\n\n${git("log", "--format=%h %an %s", `main..${branch}`)}`);
  // Run what it wrote, in the worktree it left behind.
  const tree = git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9)).find((p) => p !== repo)!;
  execFileSync("node", ["--test"], { cwd: tree, stdio: "ignore" });
  console.log("its tests pass");
}

async function stop(command: string) {
  const { chat } = await start();
  await chat.command("task", { project: "demo", model: "haiku", prompt: `Run the shell command "${command}" in the foreground and wait for it.` });
  const running = () => {
    try {
      return execFileSync("pgrep", ["-f", command], { encoding: "utf8" }) !== "";
    } catch {
      return false;
    }
  };
  // The agent's own command line never contains the prompt, so a match is the command itself.
  await until(running, "the command to start", 60_000);
  const began = Date.now();
  await chat.command("stop", {}, { channelId: "thread-1" });
  await until(() => /⏹️/.test(chat.said()), "the stop", 20_000);
  assert.equal(running(), false);
  console.log(`--- stop: confirmed in ${seconds(began)}, command ended\n${chat.status()}`);
}

const results = await Promise.allSettled([change(), stop("sleep 86421"), stop("sleep 86422")]);
for (const clean of cleanups) await clean();
for (const result of results) if (result.status === "rejected") console.error("FAILED", result.reason);
process.exit(results.some((r) => r.status === "rejected") ? 1 : 0);
