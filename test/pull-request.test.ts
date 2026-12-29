import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { parse } from "../src/worker/pull-request.ts";
import { connected, disconnected, setUp, until } from "./helpers.ts";

const URL_1 = "https://github.com/me/demo/pull/1";
/** Stands in for gh. It answers from gh.json and writes down what it was asked. */
const GH = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const at = (name) => path.join(__dirname, name);
const args = process.argv.slice(2);
fs.appendFileSync(at("gh.log"), JSON.stringify(args) + "\\n");
const state = JSON.parse(fs.readFileSync(at("gh.json"), "utf8"));
const what = args.slice(0, 2).join(" ");
if (what === "repo view") console.log(JSON.stringify({ defaultBranchRef: { name: "main" }, viewerPermission: state.permission }));
else if (what === "pr view") console.log(JSON.stringify({ state: state.pr }));
else if (what === "pr list") console.log("[]");
else if (what === "pr create") console.log("${URL_1}");
else process.exit(1);
`.replaceAll("\\\\", "\\");

async function onGitHub(t: Parameters<typeof setUp>[0], project: { pullRequests?: boolean } = {}) {
  const env = await setUp(t);
  const { dir, repo, git } = env;
  const gh = join(dir, "gh");
  writeFileSync(gh, GH);
  chmodSync(gh, 0o755);
  const set = (state: object) => writeFileSync(join(dir, "gh.json"), JSON.stringify({ permission: "ADMIN", pr: "OPEN", ...state }));
  set({});
  const github = join(dir, "github.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", github]);
  git("remote", "add", "origin", "https://github.com/me/demo.git");
  git("config", `url.${github}.insteadOf`, "https://github.com/me/demo.git");
  git("push", "-q", "origin", "main");
  await env.worker.close();
  await disconnected(env.chat);
  env.worker = env.startWorker({
    gh,
    config: { name: "air", maxTasks: 1, workOnBattery: false, taskMinutes: 1, opencodeModel: "free/model", projects: { demo: { path: repo, ...project } } },
  });
  await connected(env.chat);
  const remote = (...args: string[]) => execFileSync("git", args, { cwd: github, encoding: "utf8" }).trim();
  const calls = (): string[][] => {
    try {
      return readFileSync(join(dir, "gh.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    } catch {
      return [];
    }
  };
  const created = () => calls().filter((args) => args[1] === "create");
  const branches = () => remote("branch", "--format=%(refname:short)").split("\n");
  const task = async (prompt: string, model?: string) => {
    const answer = await env.chat.command("task", { project: "demo", prompt, ...(model ? { model } : {}) });
    assert.match(answer, /^(Started|Queued)/);
  };
  return { ...env, set, remote, created, branches, task };
}

describe("draft pull requests", { concurrency: 4 }, () => {
  it("opens one draft, then updates it, and never touches main", async (t) => {
    const { chat, remote, created, branches, task, set } = await onGitHub(t);
    const main = remote("rev-parse", "main");
    await task("WRITE a.txt");
    await until(() => chat.said().includes(`Draft pull request: <${URL_1}>`), "the link");
    assert.match(chat.status(), /pull\/1/);
    assert.match(chat.said(), /Wrote a.txt/); // The summary, not the description.
    assert.doesNotMatch(chat.said(), /## What/);
    const [args] = created();
    const value = (name: string) => args![args!.indexOf(name) + 1];
    assert.ok(args!.includes("--draft"));
    assert.deepEqual([value("--repo"), value("--base"), value("--title"), value("--body")], ["me/demo", "main", "feat(demo): add a file", "## What\nAdds a file."]);
    const branch = value("--head")!;
    assert.deepEqual(branches().sort(), [branch, "main"].sort());

    await chat.reply("thread-1", "WRITE b.txt");
    await until(() => chat.said().includes("Wrote b.txt"), "the second change");
    assert.equal(remote("rev-list", "--count", `main..${branch}`), "2");
    assert.equal(created().length, 1);

    set({ pr: "MERGED" });
    await chat.reply("thread-1", "WRITE c.txt");
    await until(() => chat.said().includes("already merged"), "the explanation");
    assert.equal(remote("rev-list", "--count", `main..${branch}`), "2");
    assert.equal(remote("rev-parse", "main"), main);
  });

  it("names it after the first commit when the agent only chats", async (t) => {
    const { chat, created, task } = await onGitHub(t);
    await task("WRITE a.txt", "sol");
    await until(() => chat.said().includes(URL_1), "the link");
    assert.ok(created()[0]!.includes("feat: add a.txt"));
  });

  it("keeps the branch here when it can't or shouldn't publish", async (t) => {
    const { chat, git, repo, branches, created, task, set } = await onGitHub(t);
    set({ permission: "READ" });
    await task("WRITE a.txt");
    await until(() => chat.said().includes("can't push to me/demo"), "no access");
    set({});
    await task(`WRITE ghp_${"a1B2".repeat(9)}.txt`);
    await until(() => chat.said(2).includes("seem to contain a key"), "the key");
    writeFileSync(join(repo, "private.txt"), "mine\n");
    git("add", "-A");
    git("commit", "-q", "-m", "chore: not published");
    await task("WRITE c.txt");
    await until(() => chat.said(3).includes("commits that aren't on GitHub"), "the local commit");
    assert.deepEqual(branches(), ["main"]);
    assert.equal(created().length, 0);
  });

  it("does nothing without commits, or when turned off", async (t) => {
    const { chat, branches, task } = await onGitHub(t, { pullRequests: false });
    await task("WRITE a.txt");
    await until(() => chat.said().includes("Wrote a.txt"), "the task");
    assert.doesNotMatch(chat.said(), /pull request/i);
    assert.deepEqual(branches(), ["main"]);
  });

  it("says so when the project isn't on GitHub", async (t) => {
    const { chat } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt" });
    await until(() => chat.said().includes("No pull request: the project has no GitHub remote."), "the reason");
  });
});

it("reads titles, and takes out attribution", () => {
  assert.deepEqual(parse("```\n# fix: a bug\n\nBody\n```"), { title: "fix: a bug", body: "Body" });
  assert.deepEqual(parse("**Title:** `feat(x): y`\n\nText\nGenerated with Codex"), { title: "feat(x): y", body: "Text" });
  assert.equal(parse("Here you go!\n\nfix: a bug"), undefined);
  assert.equal(parse(""), undefined);
});
