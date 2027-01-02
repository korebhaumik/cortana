import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { WebSocket } from "ws";
import { nextPort } from "./helpers.ts";
import { readPicture } from "../src/hub/images.ts";
import { WorkerLink } from "../src/hub/worker-link.ts";
import { agentEnv, AGENTS } from "../src/agents/commands.ts";
import { newest } from "../src/agents/profiles.ts";
import { daysLeft } from "../src/agents/readiness.ts";
import { branchName } from "../src/branch-name.ts";
import { discordFrom, Home } from "../src/config.ts";
import type { BinaryFile, Chat, Extras, TextFile } from "../src/hub/chat.ts";
import { Memory } from "../src/hub/memory.ts";
import { Relay } from "../src/hub/relay.ts";
import { closed, forDiscord, redactor, split, withoutLocalLinks } from "../src/hub/text.ts";
import { taskStart, type TaskEvent } from "../src/protocol.ts";
import { withBun } from "../src/runtime.ts";
import type { HubTask } from "../src/store/hub-store.ts";

it("names branches by the kind of change", () => {
  assert.equal(branchName("Fix the login redirect bug"), "fix/login-redirect-bug");
  assert.equal(branchName("Add dark mode to settings"), "feat/add-dark-mode-settings");
  assert.equal(branchName("Update the README"), "docs/update-readme");
  assert.equal(branchName("🚀🚀"), "feat/task");
  assert.equal(branchName("Add a file add.mjs that exports add, and tests"), "feat/add-file-add-mjs-exports");
  assert.equal(branchName("Add tests for the parser"), "test/add-tests-parser");
  for (const text of ["../../etc", "--force", "a b\nc; rm -rf ~", "é".repeat(80), "x".repeat(300)]) {
    assert.ok(taskStart.shape.branch.safeParse(branchName(text)).success, text);
  }
});

it("never gives agents Cortana's secrets or provider keys", () => {
  const env = agentEnv({
    PATH: "/bin",
    HOME: "/home",
    DISCORD_TOKEN: "x",
    ANTHROPIC_API_KEY: "x",
    CLAUDE_CODE_OAUTH_TOKEN: "x",
    OPENAI_API_KEY: "x",
    NVIDIA_API_KEY: "x",
  });
  assert.deepEqual(env, { PATH: "/bin", HOME: "/home" });
});

it("starts its programs without the project's Bun settings", (t) => {
  const project = mkdtempSync(join(tmpdir(), "cortana-bun-"));
  t.after(() => rmSync(project, { recursive: true }));
  writeFileSync(join(project, ".env"), "FROM_PROJECT=yes\n");
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  writeFileSync(join(project, "preload.ts"), 'console.log("preloaded");\n');
  writeFileSync(join(project, "program.ts"), "console.log(process.env.FROM_PROJECT ?? 'nothing');\n");
  const { command, args } = withBun(join(project, "program.ts"));
  assert.equal(execFileSync(command, args, { cwd: project, encoding: "utf8" }), "nothing\n");

  for (const { command, args } of [AGENTS.claude, AGENTS.codex]) {
    assert.deepEqual({ command, args }, withBun(args.at(-1)!));
    assert.ok(existsSync(args.at(-1)!), args.at(-1));
  }
  assert.ok(existsSync(AGENTS.codex.env!.CODEX_PATH!), "Codex's own program");
});

it("picks the newest version by number, not by spelling", () => {
  const sol = /^gpt-([\d.]+)-sol$/;
  assert.equal(newest(["gpt-6.2-sol", "gpt-6.10-sol", "gpt-6-sol", "gpt-7-astra"], sol), "gpt-6.10-sol");
  assert.equal(newest(["gpt-6.2-sol", "gpt-7-sol"], sol), "gpt-7-sol");
  assert.equal(newest(["gemini-5-helium", "gemini-helium"], /^gemini-(?:([\d.]+)-)?helium$/), "gemini-helium");
  assert.equal(newest(["other"], sol), undefined);
});

it("counts the days until a login ends", () => {
  const ends = "2027-01-26T07:00:00Z";
  assert.equal(daysLeft(ends, Date.parse("2027-01-23T06:00:00Z")), 3);
  assert.equal(daysLeft(ends, Date.parse("2027-03-01T07:00:00Z")), 0);
  assert.equal(daysLeft("soon"), Infinity);
});

it("splits text without losing any, and keeps code blocks closed", () => {
  const code = Array.from({ length: 200 }, (_, n) => `const line${n} = ${n};`).join("\n");
  const parts = split(`Before\n\`\`\`ts\n${code}\n\`\`\`\nAfter`, 500);
  for (const part of parts) {
    assert.ok(part.length <= 500);
    assert.equal((part.match(/^```/gm) ?? []).length % 2, 0);
  }
  for (let n = 0; n < 200; n++) assert.ok(parts.some((part) => part.includes(`const line${n} = ${n};`)));
  assert.deepEqual(split(""), []);
});

it("rewrites the Markdown that Discord can't show", () => {
  assert.equal(
    forDiscord("Done.\n\n| File | Change | Why |\n|:---|:---:|---|\n| `a.ts` | new \\| old | |\n| **b.ts** | gone | unused |\n\nAfter"),
    "Done.\n\n- **`a.ts`** · Change: new | old\n- **b.ts** · Change: gone · Why: unused\n\nAfter",
  );
  assert.equal(forDiscord("Name | Size\n--- | ---\na | 1\nAfter"), "- **a** · Size: 1\nAfter");
  assert.equal(forDiscord("### Kept\n#### Small ##\n#### In C#\n##### **Bold**"), "### Kept\n**Small**\n**In C#**\n**Bold**");
  assert.equal(forDiscord("One\n\n---\n\nTwo\n***\nThree"), "One\n\nTwo\n\nThree");
  assert.equal(forDiscord("- [x] built\n  - [ ] shipped\n- [link](https://example.com)"), "- ✅ built\n  - ⬜ shipped\n- [link](https://example.com)");
  assert.equal(forDiscord("Use a | b\n--- or not"), "Use a | b\n--- or not");
  const code = "```md\n#### Raw\n| a | b |\n|---|---|\n---\n- [ ] x\n```";
  assert.equal(forDiscord(`${code}\n#### After`), `${code}\n**After**`);
});

it("ends a code block that was cut off", () => {
  assert.equal(closed("Before\n```ts\nconst a"), "Before\n```ts\nconst a\n```");
  assert.equal(closed("- Item\n  ```ts\n  const a"), "- Item\n  ```ts\n  const a\n```");
  assert.equal(closed("```\na\n```\nAfter"), "```\na\n```\nAfter");
});

it("keeps the links below a long answer out of its code", async () => {
  const sent: { text: string; files: (TextFile | BinaryFile)[] }[] = [];
  const chat = { send: async (_: string, text: string, { files = [] }: Extras = {}) => (sent.push({ text, files }), "message"), editStatus: async () => {} };
  const relay = new Relay(chat as unknown as Chat, (text) => text, () => {});
  const task = { id: "a1", project: "scratch", host: "mini", prompt: "x", model: "opus", reasoning: "medium", state: "done", thread_id: "1", status_id: "2" } as HubTask;
  const finish = async (text: string) => {
    relay.show(task, { kind: "finished", state: "done", text, branch: "feat/x", commits: 1, files: ["a"], uncommitted: 0, attached: [] } as unknown as TaskEvent);
    await relay.settle();
    return sent.splice(0);
  };
  const text = `#### Result\n\`\`\`ts\n${"const a = 1;\n".repeat(600)}\`\`\``;
  const [long] = await finish(text);
  assert.match(long!.text, /^✅ \*\*Result\*\*\n```ts\n[^`]*…\n```\n-# Shortened\. The full answer is in answer\.md\n-# feat\/x · 1 commit · 1 file changed$/);
  assert.deepEqual(long!.files, [{ name: "answer.md", text: `✅ ${text}` }]); // The file keeps the agent's own Markdown.
  const [table] = await finish("| File | Change |\n|---|---|\n| a.ts | new |");
  assert.match(table!.text, /^✅\n- \*\*a\.ts\*\* · Change: new\n-# feat\/x/);
});

it("takes Discord IDs from .env before saved ones", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortana-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, ".env");
  const [a, b, c, d] = ["1", "2", "3", "4"].map((n) => n.repeat(18)) as [string, string, string, string];
  const saved = { guildId: a, channelId: b, ownerId: c };
  assert.equal(discordFrom(undefined, file), undefined);
  assert.deepEqual(discordFrom(saved, file), saved);
  writeFileSync(file, `# where\nSERVER_ID="${d}"\nCHANNEL_ID=\n`);
  assert.deepEqual(discordFrom(saved, file), { ...saved, guildId: d });
  assert.throws(() => discordFrom(undefined, file), /not valid/); // Only one of three is known.
  writeFileSync(file, `ALERTS_CHANNEL_ID=${d}\n`);
  assert.deepEqual(discordFrom(saved, file), { ...saved, alertsChannelId: d });
  writeFileSync(file, `GENERAL_CHANNEL_ID=${d}\n`);
  assert.deepEqual(discordFrom(saved, file), { ...saved, generalChannelId: d });
  writeFileSync(file, `INBOX_CHANNEL_ID=${d}\nINSIGHTS_CHANNEL_ID=${a}\nGOALS_CHANNEL_ID=${c}\n`);
  assert.deepEqual(discordFrom(saved, file), { ...saved, inboxChannelId: d, insightsChannelId: a, goalsChannelId: c });
  assert.throws(() => discordFrom({ ...saved, generalChannelId: d }, file), /must be separate/);
  writeFileSync(file, "USER_ID=me\n");
  assert.throws(() => discordFrom(saved, file), /must be a Discord ID/);
});

it("keeps a short memory that you can edit", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortana-memory-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.md");
  const secret = "k".repeat(64);
  const memory = new Memory(file, redactor([secret]));
  assert.deepEqual(memory.facts(), []);
  assert.deepEqual(memory.add("- The board\n means tackle"), { saved: "The board means tackle" });
  assert.match(JSON.stringify(memory.add("the board means TACKLE")), /already saved/);
  assert.match(JSON.stringify(memory.add("x".repeat(201))), /too long/);
  memory.add(`The key is ${secret}`);
  assert.doesNotMatch(readFileSync(file, "utf8"), /kkkk/);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  // Your own headings survive, and hand edits count at once.
  writeFileSync(file, "# Mine\n\n- one apple\n## More\n* two apples\nthree pears\n");
  assert.deepEqual(memory.facts(), ["one apple", "two apples", "three pears"]);
  assert.match(JSON.stringify(memory.forget("apple")), /Several/);
  assert.match(JSON.stringify(memory.forget("9")), /No saved fact/);
  assert.deepEqual(memory.forget("2"), { forgot: "two apples" });
  assert.deepEqual(memory.forget("PEARS"), { forgot: "three pears" });
  assert.equal(readFileSync(file, "utf8"), "# Mine\n\n- one apple\n## More\n");

  while ("saved" in memory.add(`fact ${memory.facts().length}`));
  assert.equal(memory.facts().length, 60);
  assert.match(JSON.stringify(memory.add("one more")), /full/);
  writeFileSync(file, Array.from({ length: 80 }, (_, n) => `- ${n} ${"y".repeat(300)}`).join("\n"));
  assert.equal(memory.forPrompt().split("\n").length, 60);
  assert.ok(memory.forPrompt().length <= 60 * 203);
});

it("keeps settings private and does not overwrite them", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cortana-home-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = new Home(join(dir, "home"));
  home.init();
  const { workerKey } = home.secrets();
  home.init();
  assert.equal(home.secrets().workerKey, workerKey);
  assert.equal(statSync(home.path("secrets.json")).mode & 0o777, 0o600);
  assert.equal(statSync(home.dir).mode & 0o777, 0o700);
});

it("drops links to files on the Mac, and keeps real ones", () => {
  assert.equal(withoutLocalLinks("**[a.js:2](/private/x/a.js:2)** and [b](file:///x/b)"), "**a.js:2** and b");
  assert.equal(withoutLocalLinks("[docs](https://example.com/a) and [c](src/c.ts)"), "[docs](https://example.com/a) and [c](src/c.ts)");
  assert.equal(withoutLocalLinks("![Window](</x/My Shot/a (1).jpg>)\n[Open it](</x/My Shot/a (1).jpg>)"), "Window\nOpen it");
  assert.equal(withoutLocalLinks("![](shots/a.png) ![logo](https://example.com/a.png)"), "a.png ![logo](https://example.com/a.png)");
});

it("closes the hub's port while workers keep connecting", async () => {
  let going = true;
  const port = nextPort();
  const knock = async () => {
    while (going) {
      const socket = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { authorization: "Bearer x" } });
      socket.on("error", () => {});
      await new Promise((resolve) => socket.once("close", resolve));
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const knocking = [knock(), knock(), knock(), knock()];
  const nothing = () => {};
  for (let n = 0; n < 150; n++) {
    const link = new WorkerLink({ port, hostFor: () => "air", joinOpen: () => false, onJoin: nothing, onHello: nothing, onReady: nothing, onLost: nothing, onEvent: () => true, about: () => ({ term: 0, hubs: [] }) });
    await link.start();
    await new Promise((resolve) => setTimeout(resolve, n % 8));
    await link.close();
  }
  going = false;
  await Promise.all(knocking);
});

it("shows pictures by what they contain, and scales down large ones", async () => {
  const answer = (body: Buffer | string, status = 200) => async () => new Response(body as BodyInit, { status });
  const look = (name: string, body: Buffer | string, status?: number) => readPicture({ name, url: "https://cdn.discordapp.com/x" }, answer(body, status));
  /** An uncompressed bitmap that is really there, so the converter has something to do. */
  const bitmap = Buffer.alloc(54 + 2400 * 1200 * 3, 0x7f);
  bitmap.write("BM");
  bitmap.writeUInt32LE(bitmap.length, 2);
  bitmap.writeUInt32LE(0, 6);
  for (const [at, value] of [[10, 54], [14, 40], [18, 2400], [22, 1200], [26, 1 | (24 << 16)], [30, 0], [34, 0], [38, 2835], [42, 2835], [46, 0], [50, 0]] as const) bitmap.writeUInt32LE(value, at);
  const large = await look("large.png", bitmap);
  assert.equal(large?.mimeType, "image/jpeg");
  assert.ok(large!.data.length < 3_000_000);
  assert.equal((await look("a.png", Buffer.from("\xff\xd8\xff....", "latin1")))?.mimeType, "image/jpeg");
  assert.equal(await look("a.png", "just text"), undefined);
  assert.equal(await look("a.txt", "just text"), undefined);
  assert.equal(await look("a.png", "gone", 404), undefined);
});
