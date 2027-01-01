import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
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
      config: { name: "air", maxTasks: 1, workOnBattery: false, taskMinutes: 1, opencodeModel: "free/model", projects: { demo: { path: env.repo, screenshots: false } } },
    });
    await connected(env.chat);
    await env.chat.command("task", { project: "demo", prompt: "WRITE page.css" });
    await until(() => env.chat.said().includes("✅"), "the answer");
    assert.equal(asked(env.dir), 0);
  });
});
