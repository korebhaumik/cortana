import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Home, type WorkerConfig } from "../src/config.ts";
import { setUp, until, type FakeChat } from "./helpers.ts";

const run = promisify(execFile);

async function offers(chat: FakeChat, projects: string): Promise<void> {
  for (const end = Date.now() + 10_000; !(await chat.command("hosts", { action: "list" })).includes(`**Projects** · ${projects}\n`); ) {
    if (Date.now() > end) throw new Error(`the host never offered ${projects}: ${await chat.command("hosts", { action: "list" })}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("projects", { concurrency: 4 }, () => {
  it("come and go while the worker runs", async (t) => {
    let read = (): WorkerConfig["projects"] => ({});
    const log: string[] = [];
    const { chat, repo } = await setUp(t, {}, undefined, {}, { projects: () => read(), log: (line) => log.push(line) });
    await offers(chat, "personal");
    assert.match(await chat.command("task", { project: "demo", prompt: "WRITE a.txt" }), /no project called "demo"/);

    read = () => ({ catan: { path: repo } });
    await offers(chat, "catan, personal");
    await chat.command("task", { project: "catan", prompt: "WRITE a.txt" });
    await until(() => chat.said().includes("Wrote a.txt"), () => chat.said());

    read = () => {
      throw new Error("not valid");
    };
    await until(() => log.some((line) => line.includes("stay as they were: not valid")), () => log.join("\n"));
    await offers(chat, "catan, personal");
  });

  it("are added and removed on the command line", async (t) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cortana-test-")));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    execFileSync("git", ["init", "-q", join(dir, "catan")]);
    const home = new Home(join(dir, "home"));
    home.init();
    const cortana = (...args: string[]) => run(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), ...args], { env: { ...process.env, CORTANA_HOME: home.dir } });

    assert.match((await cortana("project", "catan", join(dir, "catan"))).stdout, /Added catan: .*notices within a few seconds/);
    assert.deepEqual(home.config().worker.projects, { catan: { path: join(dir, "catan"), pullRequests: true, screenshots: true } });
    // Adding it again changes only what you name.
    const more = { pullRequests: false, screenshots: false, follow: true, reviewers: ["helper"] };
    const config = home.config();
    home.saveConfig({ ...config, worker: { ...config.worker, projects: { catan: { path: join(dir, "catan"), ...more } } } });
    await cortana("project", "catan", join(dir, "catan"), "--setup", "make");
    assert.deepEqual(home.config().worker.projects, { catan: { path: join(dir, "catan"), ...more, setup: "make" } });
    await cortana("project", "catan", join(dir, "catan"), "--base", "dev");
    await cortana("project", "catan", join(dir, "catan"), "--setup", "make all");
    assert.deepEqual(home.config().worker.projects, { catan: { path: join(dir, "catan"), ...more, base: "dev", setup: "make all" } });
    await cortana("project", "catan", join(dir, "catan"), "--base", "");
    assert.deepEqual(home.config().worker.projects, { catan: { path: join(dir, "catan"), ...more, setup: "make all" } });
    assert.match((await cortana("project", "catan", "--remove")).stdout, /Removed catan/);
    assert.deepEqual(home.config().worker.projects, {});
    await assert.rejects(cortana("project", "catan", "--remove"), /There is no project called "catan"/);
  });
});
