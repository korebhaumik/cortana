import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ownFiles } from "../src/worker/git.ts";
import { connected, disconnected, setUp, until } from "./helpers.ts";

/** How often the agent of the only task was asked for a picture. */
function asked(dir: string): number {
  const folder = join(dir, "worktrees", "demo");
  const note = readdirSync(folder).find((name) => name.endsWith(".pictures"));
  return note ? readFileSync(join(folder, note), "utf8").trim().split("\n").length : 0;
}
const answers = (said: string) => said.split("✅").length - 1;

describe("pictures of what changed", { concurrency: 4 }, () => {
  it("are asked for once when the look changed, and come with the answer", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "WRITE page.css" });
    await until(() => chat.said().includes("✅"), "the answer");
    const [picture] = chat.pictures.length ? chat.pictures : chat.files.filter(({ name }) => name.endsWith(".png"));
    assert.match(picture!.name, /^after-\w+\.png$/);
    t.after(() => rmSync(join(tmpdir(), picture!.name), { force: true }));
    assert.match(chat.said(), /1 commit · 1 file changed/); // The picture isn't part of it.
    assert.equal(asked(dir), 1);

    // Nothing that you can see changes here, although the branch has such a change.
    await chat.reply("thread-1", "WRITE server.ts");
    await until(() => answers(chat.said()) === 2, "the second answer");
    assert.equal(asked(dir), 1);
  });

  it("aren't asked for when nothing visible changed", async (t) => {
    const { chat, dir } = await setUp(t);
    await chat.command("task", { project: "demo", prompt: "WRITE page.test.tsx\nWRITE notes.txt" });
    await until(() => chat.said().includes("✅"), "the answer");
    assert.equal(asked(dir), 0);
  });

  it("aren't asked for when the project has this turned off", async (t) => {
    const env = await setUp(t);
    await env.worker.close();
    await disconnected(env.chat);
    env.worker = env.startWorker({
      config: { name: "air", maxTasks: 1, workOnBattery: false, taskMinutes: 1, quietMinutes: 10, opencodeModel: "free/model", projects: { demo: { path: env.repo, screenshots: false } } },
    });
    await connected(env.chat);
    await env.chat.command("task", { project: "demo", prompt: "WRITE page.css" });
    await until(() => env.chat.said().includes("✅"), "the answer");
    assert.equal(asked(env.dir), 0);
  });
});

it("counts only what a branch itself added or changed", async (t) => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "cortana-test-")));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: path, encoding: "utf8" }).trim();
  const commit = (file: string) => {
    writeFileSync(join(path, file), "new\n");
    git("add", "-A");
    git("commit", "-q", "-m", `feat: ${file}`);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "feat/below");
  const since = commit("start.css");
  git("branch", "feat/x");
  commit("below.css");
  git("checkout", "-q", "feat/x");
  git("merge", "-q", "--ff-only", "feat/below"); // Leaves no merge commit.
  const own = () => ownFiles({ path, branch: "feat/x", base: since }, since, "feat/below");
  assert.deepEqual(await own(), []);
  git("update-ref", "refs/remotes/origin/main", commit("main.css"));
  assert.deepEqual(await own(), []);
  commit("own.css");
  git("rm", "-q", "start.css");
  git("commit", "-q", "-m", "refactor: remove a file");
  assert.deepEqual(await own(), ["own.css"]);
});
