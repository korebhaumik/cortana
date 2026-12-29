import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentCommand, AgentId } from "../src/agents/commands.ts";
import type { Chat, Command, Message } from "../src/hub/chat.ts";
import { Hub } from "../src/hub/hub.ts";
import { Worker, type WorkerOptions } from "../src/worker/worker.ts";

export const KEY = "k".repeat(64);
export const OWNER = { guildId: "guild", channelId: "main", ownerId: "owner" };
const fake = (id: AgentId): AgentCommand => ({
  id,
  command: process.execPath,
  args: [fileURLToPath(new URL("./fake-agent.ts", import.meta.url)), id],
});
const FAKE_AGENTS = {
  claude: fake("claude"),
  codex: fake("codex"),
  antigravity: fake("antigravity"),
  opencode: fake("opencode"),
};

export class FakeChat implements Chat {
  threads = new Map<string, string[]>();
  statuses = new Map<string, string>();
  #command!: (command: Command) => Promise<string>;
  #message!: (message: Message) => Promise<void>;

  onCommand(handler: (command: Command) => Promise<string>) {
    this.#command = handler;
  }
  onMessage(handler: (message: Message) => Promise<void>) {
    this.#message = handler;
  }
  async start() {}
  async stop() {}
  async openThread(_title: string, text: string) {
    const n = this.threads.size + 1;
    this.threads.set(`thread-${n}`, []);
    this.statuses.set(`status-${n}`, text);
    return { threadId: `thread-${n}`, messageId: `status-${n}` };
  }
  async editStatus(messageId: string, text: string) {
    this.statuses.set(messageId, text);
  }
  async send(threadId: string, text: string) {
    this.threads.get(threadId)!.push(text);
  }

  command(name: string, options: Command["options"] = {}, from: Partial<Command> = {}) {
    return this.#command({ name, options, userId: "owner", guildId: "guild", channelId: "main", ...from });
  }
  reply(channelId: string, text: string, from: Partial<Message> = {}) {
    return this.#message({ text, userId: "owner", guildId: "guild", channelId, hasAttachments: false, ...from });
  }
  said = (n = 1) => this.threads.get(`thread-${n}`)?.join("\n") ?? "";
  status = (n = 1) => this.statuses.get(`status-${n}`) ?? "";
}

export async function until(check: () => boolean, what: string | (() => string), ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${typeof what === "string" ? what : what()}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A real hub, worker and git repository. Only Discord and the agent's model are fake. */
export async function setUp(
  t: { after(clean: () => Promise<void>): void },
  worker: Partial<WorkerOptions["config"]> = {},
  options: Partial<WorkerOptions> = { agents: FAKE_AGENTS, check: async (id) => ({ id, ready: true, detail: "signed in" }) },
) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cortana-test-")));
  const repo = join(dir, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "README.md"), "hello\n");
  git("add", "-A");
  git("commit", "-q", "-m", "chore: start");

  const chat = new FakeChat();
  const startHub = (port = 0) =>
    Hub.start({ chat, owner: OWNER, port, key: KEY, secrets: [KEY], database: join(dir, "hub.db"), statusEveryMs: 10 });
  const env = { chat, dir, repo, git, hub: await startHub(), startHub, worker: undefined as unknown as Worker, startWorker };
  function startWorker(more: Partial<WorkerOptions> = {}) {
    return new Worker({
      config: { name: "air", maxTasks: 1, taskMinutes: 1, opencodeModel: "free/model", projects: { demo: { path: repo } }, ...worker },
      hubUrl: `ws://127.0.0.1:${env.hub.port}`,
      key: KEY,
      database: join(dir, "worker.db"),
      worktrees: join(dir, "worktrees"),
      retryMs: 50,
      ...options,
      ...more,
    });
  }
  env.worker = startWorker();
  t.after(async () => {
    await env.worker.close();
    await env.hub.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await connected(chat);
  return env;
}

export const connected = (chat: FakeChat) => workerLine(chat, "air");
export const disconnected = (chat: FakeChat) => workerLine(chat, "none connected");

async function workerLine(chat: FakeChat, expected: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!(await chat.command("status")).startsWith(`**Worker:** ${expected}`)) {
    if (Date.now() > deadline) throw new Error(`the status never showed: ${expected}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
