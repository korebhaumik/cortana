import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createReviewTree, moveReviewTree } from "../src/worker/git.ts";
import { connected, disconnected, setUp, until } from "./helpers.ts";

/** The project's remote, and a colleague who pushes to it. */
async function withRemote(t: Parameters<typeof setUp>[0], project: { base?: string } = {}) {
  const env = await setUp(t);
  const { dir, git, repo } = env;
  const remote = join(dir, "remote.git");
  const colleague = join(dir, "colleague");
  execFileSync("git", ["clone", "-q", "--bare", repo, remote]);
  git("remote", "add", "origin", remote);
  execFileSync("git", ["clone", "-q", remote, colleague]);
  const theirs = (...args: string[]) => execFileSync("git", args, { cwd: colleague, encoding: "utf8" }).trim();
  const push = (file: string, branch = "main") => {
    theirs("checkout", "-q", "-B", branch);
    writeFileSync(join(colleague, file), "theirs\n");
    theirs("add", "-A");
    theirs("-c", "user.name=C", "-c", "user.email=c@example.invalid", "-c", "commit.gpgsign=false", "commit", "-q", "-m", `feat: ${file}`);
    theirs("push", "-q", "origin", branch);
  };
  if (project.base) {
    await env.worker.close();
    await disconnected(env.chat);
    env.worker = env.startWorker({ config: { name: "air", maxTasks: 1, workOnBattery: false, taskMinutes: 1, quietMinutes: 10, opencodeModel: "free/model", projects: { demo: { path: repo, ...project } } } });
    await connected(env.chat);
  }
  /** What is on the branch of the nth task. */
  const files = (n = 1) => git("ls-tree", "--name-only", /`((?:feat|fix|docs|chore|test)\/[^`]+)`/.exec(env.chat.status(n))![1]!).split("\n");
  const task = async (prompt: string, n = 1) => {
    await env.chat.command("task", { project: "demo", prompt });
    await until(() => /✅|❌/.test(env.chat.said(n)), () => `task ${n}: ${env.chat.said(n)}`);
  };
  return { ...env, remote, push, files, task };
}

describe("starting from the latest code", { concurrency: 4 }, () => {
  it("fetches first, and leaves your own branch and files alone", async (t) => {
    const { chat, git, repo, push, files, task } = await withRemote(t);
    const before = git("rev-parse", "main");
    push("new.txt");
    await task("WRITE a.txt");
    assert.deepEqual(files(), ["README.md", "a.txt", "new.txt"]);
    assert.match(chat.said(), /1 commit · 1 file changed/); // Not counting what was fetched.
    assert.equal(git("rev-parse", "main"), before);
    assert.equal(existsSync(join(repo, "new.txt")), false);
    // It also follows the branch that the remote calls its main one.
    git("remote", "set-head", "origin", "main");
    push("newer.txt");
    await task("WRITE b.txt", 2);
    assert.ok(files(2).includes("newer.txt"));
  });

  it("keeps commits that are only on your own branch", async (t) => {
    const { git, repo, push, files, task } = await withRemote(t);
    writeFileSync(join(repo, "mine.txt"), "mine\n");
    git("add", "-A");
    git("commit", "-q", "-m", "chore: mine");
    push("new.txt");
    await task("WRITE a.txt");
    assert.deepEqual(files(), ["README.md", "a.txt", "mine.txt"]);
  });

  it("uses a base branch that so far is only on the remote", async (t) => {
    const { push, files, task } = await withRemote(t, { base: "dev" });
    push("dev.txt", "dev");
    await task("WRITE a.txt");
    assert.ok(files().includes("dev.txt"));
  });

  it("goes on with what it has, and says so, when the remote can't be reached", async (t) => {
    const { chat, git, files, task } = await withRemote(t);
    git("remote", "set-url", "origin", "/nowhere");
    await task("WRITE a.txt");
    assert.match(chat.said(), /couldn't fetch the latest code[^]*✅ Wrote a\.txt/);
    assert.ok(files().includes("a.txt"));
  });

  it("reviews the newest version of a branch that isn't from a task", async (t) => {
    const { dir, git, repo, push } = await withRemote(t);
    push("one.txt", "theirs");
    git("fetch", "-q", "origin");
    git("branch", "theirs", "origin/theirs");
    push("two.txt", "theirs");
    const path = join(dir, "review");
    const reviewed = { branch: "theirs", own: false };
    const { base, stale } = await createReviewTree(repo, path, reviewed);
    assert.deepEqual([base, stale, existsSync(join(path, "two.txt"))], [git("rev-parse", "main"), false, true]);
    push("three.txt", "theirs");
    const { from, to } = await moveReviewTree(path, reviewed);
    assert.notEqual(from, to);
    assert.ok(existsSync(join(path, "three.txt")));
    await assert.rejects(createReviewTree(repo, join(dir, "none"), { branch: "gone", own: false }), /no branch called "gone" on this Mac or its remote/);
  });

  it("says nothing about a project without a remote, or a branch that was never pushed", async (t) => {
    const { chat, git, task } = await withRemote(t, { base: "local" });
    git("branch", "local");
    await task("WRITE a.txt");
    git("remote", "remove", "origin");
    await task("WRITE b.txt", 2);
    assert.doesNotMatch(chat.said() + chat.said(2), /couldn't fetch/);
  });
});
