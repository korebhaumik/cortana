import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkerOptions } from "../src/worker/worker.ts";
import { connected, disconnected, setUp } from "./helpers.ts";

export const PR_URL = "https://github.com/me/demo/pull/1";
/** Stands in for gh. It answers from gh.json and writes down what it was asked. */
const GH = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const at = (name) => path.join(__dirname, name);
const args = process.argv.slice(2);
fs.appendFileSync(at("gh.log"), JSON.stringify(args) + "\\n");
const state = JSON.parse(fs.readFileSync(at("gh.json"), "utf8"));
const what = args.slice(0, 2).join(" ");
if (state.down && what === "pr view") process.exit(1);
const did = (name) => fs.existsSync(at(name));
const head = () => did("head") ? require("node:child_process").execFileSync("git", ["rev-parse", fs.readFileSync(at("head"), "utf8")], { cwd: at("github.git"), encoding: "utf8" }).trim() : "";
if (what === "repo view") console.log(JSON.stringify({ defaultBranchRef: { name: "main" }, viewerPermission: state.permission, squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: true, viewerDefaultMergeMethod: "MERGE", ...state.repo }));
else if (what === "api graphql") {
  const { checks = [], threads = [], reviews = [], comments = [], ...pull } = state.follow ?? {};
  console.log(JSON.stringify({ data: { viewer: { login: "me" }, repository: { defaultBranchRef: { name: "main" }, pullRequest: {
    state: did("merged") ? "MERGED" : state.pr, baseRefName: "main", headRefOid: head(), mergeable: "MERGEABLE",
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: checks } } } }] },
    reviewThreads: { nodes: threads }, reviews: { nodes: reviews }, comments: { nodes: comments }, ...pull,
  } } } }));
}
else if (what === "pr ready") fs.writeFileSync(at("ready"), "");
else if (what === "pr merge") {
  if (state.refuses) { console.error(state.refuses); process.exit(1); }
  if (args[args.indexOf("--match-head-commit") + 1] !== head()) process.exit(1);
  if (!state.queue) fs.writeFileSync(at("merged"), "");
}
else if (what === "pr view" && args[4].includes("headRefOid")) console.log(JSON.stringify({ title: "feat(demo): add a file", state: did("merged") ? "MERGED" : state.pr, isDraft: !did("ready"), baseRefName: "main", headRefOid: head(), mergeable: "MERGEABLE", statusCheckRollup: [], reviewDecision: "", ...state.pull }));
else if (what === "pr view") console.log(JSON.stringify({ state: did("merged") ? "MERGED" : state.pr, closedAt: state.pr === "OPEN" ? null : (state.closedAt ?? new Date().toISOString()), body: state.body ?? (fs.existsSync(at("body")) ? fs.readFileSync(at("body"), "utf8").replace(/\\n/g, "\\r\\n") : "") }));
else if (what === "release view") {
  if (!state.release) { console.error(state.down ? "error connecting to api.github.com" : "release not found"); process.exit(1); }
  console.log(JSON.stringify(state.release));
}
else if (what === "pr list") console.log("[]");
else if (what === "pr create" || what === "pr edit") {
  fs.writeFileSync(at("body"), args[args.indexOf("--body") + 1]);
  if (args[1] === "create") fs.writeFileSync(at("head"), args[args.indexOf("--head") + 1]);
  console.log("${PR_URL}");
}
else process.exit(1);
`.replaceAll("\\\\", "\\");

/** A project whose GitHub is a folder on this Mac, so nothing is ever published. */
export async function onGitHub(t: Parameters<typeof setUp>[0], project: { pullRequests?: boolean; follow?: boolean; reviewers?: string[] } = {}, options?: Parameters<typeof setUp>[2], hub?: Parameters<typeof setUp>[3], more: Partial<WorkerOptions> = {}) {
  const env = await setUp(t, {}, options, hub);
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
    ...more,
    config: { name: "air", maxTasks: 1, workOnBattery: false, taskMinutes: 1, quietMinutes: 10, opencodeModel: "free/model", projects: { demo: { path: repo, ...project } } },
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
  const edited = () => calls().filter((args) => args[1] === "edit");
  const created = () => calls().filter((args) => args[1] === "create");
  const branches = () => remote("branch", "--format=%(refname:short)").split("\n");
  const task = async (prompt: string, model?: string) => {
    const answer = await env.chat.command("task", { project: "demo", prompt, ...(model ? { model } : {}) });
    assert.match(answer, /^(Started|Queued)/);
  };
  const changed = () => calls().filter((args) => args[1] === "ready" || args[1] === "merge").map((args) => args.slice(1));
  return { ...env, set, remote, changed, created, edited, branches, task };
}
