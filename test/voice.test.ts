import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { Build } from "../src/compiled.ts";
import type { HubOptions } from "../src/hub/hub.ts";
import { isRecording, transcriber, type Transcribe } from "../src/hub/voice.ts";
import { FAKE_AGENTS, setUp, until, type FakeChat } from "./helpers.ts";

const link = (name: string) => ({ name, url: `https://cdn.discordapp.com/attachments/${name}` });
const voice = { voice: true, files: [link("voice-message.ogg")] };
const says = (text: string): Transcribe => async () => text;

function folder(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cortana-voice-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A hub with Cortana's session. */
async function withBrain(t: TestContext, transcribe: Transcribe) {
  const options: Partial<HubOptions> = { transcribe };
  const env = await setUp(t, {}, undefined, options);
  const { port } = env.hub;
  await env.hub.close();
  options.brain = { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS, fetch: async () => new Response("no", { status: 404 }) };
  env.hub = await env.startHub(port);
  return env;
}

const posted = (chat: FakeChat, text: string) => until(() => chat.posts.some((post) => post.includes(text)), () => `${text} in ${JSON.stringify(chat.posts)}`);

describe("voice messages", { concurrency: 4 }, () => {
  it("count as what you said, and show what was heard", async (t) => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const { chat } = await withBrain(t, says(`SAY good morning ${secret}`));
    await chat.reply("main", "", voice);
    await until(() => chat.posts.length === 2, () => `the answer: ${JSON.stringify(chat.posts)}`);
    assert.match(chat.posts[0]!, /^🎙️ I heard: SAY good morning \\\[hidden\\\]$/);
    assert.match(chat.posts[1]!, /^good morning/);
  });

  it("give the words in an attached recording to Cortana, next to what you wrote", async (t) => {
    const { chat } = await withBrain(t, async ({ name }) => {
      if (name === "broken.mp3") throw new Error("unreadable");
      return "SAY from the recording";
    });
    await chat.reply("main", "LOOK", { files: [link("memo.m4a"), link("broken.mp3")] });
    await posted(chat, "Saw:");
    const answer = chat.posts.join("\n");
    assert.match(answer, /from the recording/);
    assert.match(answer, /You can't see what is in: broken\.mp3 \(file \w{4}\)\]/);
    assert.doesNotMatch(answer, /I heard/);
  });

  it("are still acted on if what was heard can't be shown", async (t) => {
    const { chat } = await withBrain(t, says("SAY good morning"));
    const post = chat.post.bind(chat);
    chat.post = async (text) => {
      if (text.includes("I heard")) throw new Error("Discord is busy");
      await post(text);
    };
    await chat.reply("main", "", voice);
    await posted(chat, "good morning");
    assert.equal(chat.posts.length, 1);
  });

  it("say so if they can't be understood", async (t) => {
    const { chat } = await withBrain(t, async () => {
      throw new Error("there are no words in it");
    });
    await chat.reply("main", "", voice);
    assert.equal(chat.posts.length, 1);
    assert.match(chat.posts[0]!, /couldn't make out that voice message: there are no words in it/);
  });

  it("reach the agent in a thread, before anything you write after them", async (t) => {
    const slow: Transcribe = async () => (await new Promise((resolve) => setTimeout(resolve, 300)), "first");
    const { chat } = await setUp(t, {}, undefined, { transcribe: slow });
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.status().includes("Now:"), "the agent to listen");
    await Promise.all([chat.reply("thread-1", "", voice), chat.reply("thread-1", "second")]);
    await until(() => chat.said().includes("Heard:"), "the message");
    assert.match(chat.said(), /🎙️ I heard: first[^]*Heard: first/);
  });

  it("are left alone if they come from someone else, or from another channel", async (t) => {
    let listened = 0;
    const { chat } = await withBrain(t, async () => (listened++, "SAY hi"));
    await chat.reply("main", "", { ...voice, userId: "stranger" });
    await chat.reply("elsewhere", "", voice);
    assert.equal(listened, 0);
    assert.deepEqual(chat.posts, []);
  });
});

describe("the transcriber", () => {
  /** A stand-in for the compiled program. */
  function program(t: TestContext, script: string) {
    const file = join(folder(t), "program");
    writeFileSync(file, `#!/bin/sh\n${script}\n`);
    chmodSync(file, 0o755);
    return async () => file;
  }
  const get = async () => new Response("Yes.");

  it("hands over the recording and cleans up", async (t) => {
    const dir = folder(t);
    const run = (script: string, fetch: () => Promise<Response> = get) => transcriber(program(t, script), fetch)(link("a.ogg"));
    assert.equal(await run(`echo "$1" > "${dir}/path"; cat "$1"`), "Yes"); // So that it matches an agent's option.
    const path = readFileSync(join(dir, "path"), "utf8").trim();
    assert.match(path, /recording\.ogg$/);
    assert.equal(existsSync(path), false);
    assert.equal(await run("echo 'Fix it. Then stop.'"), "Fix it. Then stop.");
    await assert.rejects(run("echo ''"), /no words/);
    await assert.rejects(run("echo 'macOS says no' >&2; exit 1"), /^Error: macOS says no$/);
    await assert.rejects(run("echo hi", async () => new Response("no", { status: 404 })), /couldn't be downloaded \(HTTP 404\)/);
  });

  it("knows recordings by their name", () => {
    assert.ok(["voice-message.ogg", "a.MP3", "b.m4a", "c.wav"].every((name) => isRecording(link(name))));
    assert.ok(!["a.png", "ogg", "a.mp3.txt", "clip.mp4"].some((name) => isRecording(link(name))));
  });

  it("is compiled once, and again after its source changed", async (t) => {
    const root = folder(t);
    const dir = join(root, "build");
    const source = (text: string) => writeFileSync(join(root, "src/hub/transcribe.swift"), text);
    const make = () => new Build({ dir, root }).transcriber();
    mkdirSync(join(root, "src/hub"), { recursive: true });
    source('@main struct A { static func main() { print("one") } }');
    const build = new Build({ dir, root });
    const [first, same] = await Promise.all([build.transcriber(), build.transcriber()]);
    assert.equal(first, same);
    assert.equal(await make(), first);
    source('@main struct A { static func main() { print("two") } }');
    const second = await make();
    assert.notEqual(second, first);
    assert.deepEqual(readdirSync(dir).map((name) => join(dir, name)), [second]);
    source("not swift");
    await assert.rejects(make(), /couldn't be compiled/);
  });

  it("compiles for real, and refuses what isn't a recording", async (t) => {
    const build = new Build({ dir: join(folder(t), "build") });
    await assert.rejects(transcriber(() => build.transcriber(), get)(link("a.ogg")), /can't read this kind of recording/);
  });
});
