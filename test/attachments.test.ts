import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Fetch } from "../src/hub/images.ts";
import { toWorker } from "../src/protocol.ts";
import { filesIn, saveFiles } from "../src/worker/files.ts";
import { setUp, until } from "./helpers.ts";

const link = (name: string, path = name) => ({ name, url: `https://cdn.discordapp.com/attachments/${path}` });
/** Answers with the last part of the address, and refuses anything called missing. */
const discord: Fetch = async (url) => (url.includes("missing") ? new Response("no", { status: 404 }) : new Response(`<${url.split("/").at(-1)}>`));
const withFiles = (t: Parameters<typeof setUp>[0]) => setUp(t, {}, undefined, {}, { fetch: discord });

/** The start of a JPEG, which isn't valid text. */
const PICTURE = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

describe("attachments", { concurrency: 4 }, () => {
  it("gives the agent files from the thread, outside the project", async (t) => {
    const { chat, dir } = await withFiles(t);
    await chat.command("task", { project: "demo", prompt: "SAY ready" });
    await until(() => chat.said().includes("ready"), "the task");
    await chat.reply("thread-1", "OPEN", { files: [link("a.txt"), link("missing.txt")] });
    await until(() => chat.said().includes("Opened: <a.txt>"), "the file");
    assert.match(chat.said(), /couldn't fetch missing.txt/);
    const [task] = readdirSync(join(dir, "attachments"));
    assert.deepEqual(readdirSync(join(dir, "attachments", task!)), ["a.txt"]);
    assert.doesNotMatch(chat.said(), /uncommitted/);
    // A file without any words is still a message.
    await chat.reply("thread-1", "", { files: [link("b.txt")] });
    await until(() => readdirSync(join(dir, "attachments", task!)).length === 2, "the second file");
  });

  it("keeps messages in order while a file arrives", async (t) => {
    const slow: Fetch = async (url, init) => (await new Promise((resolve) => setTimeout(resolve, 300)), discord(url, init));
    const { chat } = await setUp(t, {}, undefined, {}, { fetch: slow });
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.working(), "the agent to listen");
    await chat.reply("thread-1", "first", { files: [link("a.txt")] });
    await chat.reply("thread-1", "second");
    await until(() => chat.said().includes("Heard:"), "the message");
    assert.match(chat.said(), /Heard: first/);
  });

  it("sends back the diff, and long answers as a file", async (t) => {
    const { chat } = await withFiles(t);
    await chat.command("task", { project: "demo", prompt: `WRITE a.txt\nSAY ${"word ".repeat(1500)}` });
    await until(() => chat.files.length === 2, "the files");
    const [answer, diff] = chat.files;
    assert.equal(answer!.name, "answer.md");
    assert.ok(answer!.text.length > 7000);
    assert.match(chat.said(), /The full answer is in answer\.md/);
    assert.ok(chat.said().length < 3000);
    assert.equal(diff!.name, "changes.diff");
    assert.match(diff!.text, /\+\+\+ b\/a.txt\n[^]*\+new/);
  });

  it("still answers when it may not attach files", async (t) => {
    const { chat } = await withFiles(t);
    chat.refusesFiles = true;
    await chat.command("task", { project: "demo", prompt: "WRITE a.txt" });
    await until(() => chat.said().includes("Attach Files permission"), "the explanation");
    assert.match(chat.said(), /Wrote a.txt[^]*1 commit/);
  });

  it("sends the picture that an answer shows", async (t) => {
    const { chat, dir } = await withFiles(t);
    const path = join(dir, "personal", "My Shot", "Calculator.jpg");
    mkdirSync(join(dir, "personal", "My Shot"), { recursive: true });
    writeFileSync(path, PICTURE);
    await chat.command("task", { project: "personal", prompt: `SAY Here it is.\\n\\n![Calculator window](<${path}>)\\n\\n[Open the screenshot](<${path}>)` });
    await until(() => chat.said().includes("✅"), "the answer");
    assert.deepEqual(chat.pictures, [{ name: "Calculator.jpg", bytes: PICTURE }]);
    assert.match(chat.said(), /Here it is\.\n\nCalculator window\n\nOpen the screenshot/);
    assert.ok(!chat.said().includes(dir));
  });

  it("hides secrets in a text file it sends", async (t) => {
    const { chat, dir } = await withFiles(t);
    mkdirSync(join(dir, "personal"), { recursive: true });
    writeFileSync(join(dir, "personal", "notes.md"), `key: ghp_${"a1B2".repeat(9)}`);
    await chat.command("task", { project: "personal", prompt: `SAY [notes](${join(dir, "personal", "notes.md")})` });
    await until(() => chat.files.length === 1, "the file");
    assert.deepEqual(chat.files, [{ name: "notes.md", text: "key: [hidden]" }]);
  });

  it("says which files are too large to send", async (t) => {
    const { chat, dir } = await withFiles(t);
    mkdirSync(join(dir, "personal"), { recursive: true });
    writeFileSync(join(dir, "personal", "big.png"), Buffer.alloc(9 * 1024 * 1024, 255));
    await chat.command("task", { project: "personal", prompt: `SAY ![big](${join(dir, "personal", "big.png")})` });
    await until(() => chat.said().includes("✅"), "the answer");
    assert.match(chat.said(), /couldn't attach big\.png/);
    assert.deepEqual(chat.pictures, []);
  });

  it("hides secrets in the diff", async (t) => {
    const { chat } = await withFiles(t);
    const secret = `ghp_${"a1B2".repeat(9)}`;
    await chat.command("task", { project: "demo", prompt: `WRITE ${secret}.txt` });
    await until(() => chat.files.length === 1, "the diff");
    assert.doesNotMatch(chat.files[0]!.text + chat.said() + chat.status(), /ghp_/);
  });
});

it("saves files under safe names, and nothing too large", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortana-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { paths } = await saveFiles(dir, [link("../../evil.sh"), link(".zshrc"), link("a.txt"), link("a.txt")], discord);
  assert.deepEqual(paths.map((path) => path.slice(dir.length + 1)), ["_.._evil.sh", "zshrc", "a.txt", "2-a.txt"]);
  assert.equal(statSync(paths[0]!).mode & 0o777, 0o600);
  const huge: Fetch = async () => new Response(new Uint8Array(26 * 1024 * 1024));
  assert.deepEqual(await saveFiles(join(dir, "big"), [link("big.bin")], huge), { paths: [], failed: ["big.bin"] });
  assert.deepEqual(readdirSync(join(dir, "big")), []);
});

it("keeps files with the same name apart when they arrive at once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortana-files-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let arrived = 0;
  const both = Promise.withResolvers<void>();
  const together: Fetch = async (url) => {
    if (++arrived === 2) both.resolve();
    await both.promise;
    return new Response(url.split("/").at(-1));
  };
  const saved = await Promise.all(["one", "two"].map((path) => saveFiles(dir, [link("a.txt", path)], together)));
  assert.deepEqual(saved.flatMap(({ failed }) => failed), []);
  assert.deepEqual(saved.map(({ paths }) => readFileSync(paths[0]!, "utf8")), ["one", "two"]);
  assert.deepEqual(readdirSync(dir).sort(), ["2-a.txt", "a.txt"]);
});

it("only reads files that an agent may send", async (t) => {
  // Not in the temporary folder, from which pictures may be sent.
  const root = mkdtempSync(join(import.meta.dirname, "files-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "own");
  mkdirSync(join(dir, "a b"), { recursive: true });
  for (const path of ["own/a b/shot.png", "own/code.ts", "outside.png", "outside.txt"]) writeFileSync(join(root, path), "x");
  symlinkSync(join(root, "outside.png"), join(dir, "sneaky.png"));
  const names = async (text: string, any = false) => (await filesIn(text, dir, any)).files.map(({ name }) => name);
  assert.deepEqual(await names(`![a](<${dir}/a b/shot.png>) [b](file://${dir}/a%20b/shot.png) ![c](<a b/shot.png>)`), ["shot.png"]);
  assert.deepEqual(await names(`[code](${dir}/code.ts)`), []);
  assert.deepEqual(await names(`[code](${dir}/code.ts) [folder](${dir}/a)`, true), ["code.ts"]);
  assert.deepEqual(await names(`![a](${root}/outside.png) ![b](../outside.png) ![c](${dir}/sneaky.png) [d](${root}/outside.txt) ![e](gone.png)`, true), []);
  const temporary = mkdtempSync(join(tmpdir(), "cortana-files-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  writeFileSync(join(temporary, "shot.png"), "x");
  writeFileSync(join(temporary, "notes.txt"), "x");
  assert.deepEqual(await names(`![a](${temporary}/shot.png) [b](${temporary}/notes.txt)`, true), ["shot.png"]);
});

it("takes attachments from Discord only", () => {
  const message = (url: string) => toWorker.safeParse({ type: "message", taskId: "x", text: "", files: [{ name: "a", url }] }).success;
  assert.ok(message("https://cdn.discordapp.com/attachments/1/2/a.png?ex=1"));
  for (const url of ["http://cdn.discordapp.com/a", "https://cdn.discordapp.com.evil.test/a", "https://evil.test/cdn.discordapp.com/", "file:///etc/passwd"]) {
    assert.ok(!message(url), url);
  }
});
