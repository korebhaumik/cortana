import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { Awake, type Hold } from "../src/awake.ts";
import { isLocked, lock } from "../src/lock.ts";
import { plist, searchPath, trimLog } from "../src/service.ts";
import { setUp, until } from "./helpers.ts";

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "cortana-svc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("running in the background", () => {
  it("writes settings that launchd can read, whatever the paths contain", (t) => {
    const file = join(folder(t), "test.plist");
    const command = ["/a b/bun", "/x & <y>/cli.ts", "hub"];
    writeFileSync(file, plist({ label: "com.example", command, env: { PATH: "/bin" }, log: "/tmp/log", throttle: 100 }));
    const read = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
    assert.deepEqual(read.ProgramArguments, command);
    assert.deepEqual([read.RunAtLoad, read.KeepAlive, read.ThrottleInterval, read.EnvironmentVariables.PATH], [true, true, 100, "/bin"]);
  });

  it("keeps your search path, without what bun run adds", () => {
    const path = searchPath("/private/tmp/bun-node-502-9749a871a:/repo/node_modules/.bin:/me/bin:relative:/me/bin:/usr/bin");
    assert.match(path, /^\/me\/bin:\/usr\/bin:\/opt\/homebrew\/bin:/);
    assert.doesNotMatch(path, /node_modules|relative|bun-node/);
  });

  it("runs only once, and starts again after a crash", async (t) => {
    const path = join(folder(t), "hub.lock");
    const unlock = await lock(path);
    await assert.rejects(lock(path), /already running/);
    await unlock();
    assert.equal(await isLocked(path), false);
    writeFileSync(path, ""); // What a crash leaves behind.
    await (await lock(path))();
  });

  it("keeps one earlier part of a long log", (t) => {
    const log = join(folder(t), "hub.log");
    writeFileSync(log, "long text");
    trimLog(log, 100);
    assert.equal(readFileSync(log, "utf8"), "long text");
    trimLog(log, 5);
    assert.equal(readFileSync(log, "utf8"), "");
    assert.equal(readFileSync(`${log}.old`, "utf8"), "long text");
  });
});

describe("staying awake", () => {
  it("holds the Mac awake, and lets go", async (t) => {
    const dir = folder(t);
    const command = join(dir, "caffeinate");
    writeFileSync(command, `#!/bin/sh\necho "start $1" >> ${dir}/log\ntrap 'echo end >> ${dir}/log; exit' TERM\nwhile :; do sleep 0.05; done\n`);
    chmodSync(command, 0o755);
    const read = () => { try { return readFileSync(join(dir, "log"), "utf8"); } catch { return ""; } };
    const awake = new Awake(command);
    awake.hold("always");
    awake.hold("always");
    await until(() => read() === "start -i\n", "the first hold");
    awake.hold(undefined);
    await until(() => read() === "start -i\nend\n", "the end");
  });

  it("does so only while there is work, and on battery not while waiting for you", async (t) => {
    const holds: (Hold | undefined)[] = [];
    const { chat } = await setUp(t, {}, undefined, {}, { awake: { hold: (wanted) => void (holds.at(-1) !== wanted && holds.push(wanted)) } });
    await chat.command("task", { project: "demo", prompt: `ASK ${JSON.stringify({ c: { type: "string", title: "Colour" } })}` });
    await until(() => chat.cards.length === 1, "the question");
    assert.deepEqual(holds, ["always", "plugged in"]);
    await chat.reply("thread-1", "blue");
    await until(() => holds.length === 4, () => `the end: ${holds}`);
    assert.deepEqual(holds.slice(2), ["always", undefined]);
  });
});

it("resumes an interrupted task with a button", async (t) => {
  const env = await setUp(t);
  await env.chat.command("task", { project: "demo", prompt: "SLEEP 300" });
  await until(() => env.chat.status().includes("Now:"), "the command to run");
  await env.worker.close();
  await until(() => env.chat.said().includes("shut down while this was running"), "the interruption");
  assert.match(await env.chat.choose(1, "Resume"), /isn't connected/);
  env.worker = env.startWorker();
  await until(() => env.chat.cards.length === 2, "the button again");
  let answer = "";
  for (let n = 0; n < 50 && !answer.includes("Resuming"); n++) {
    answer = await env.chat.choose(env.chat.cards.length, "Resume");
    if (!answer.includes("Resuming")) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await until(() => env.chat.said().includes("✅"), () => env.chat.said());
  assert.deepEqual(env.chat.cards.at(-1)!.buttons, []); // Used up.
});
