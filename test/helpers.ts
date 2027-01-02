import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentCommand, AgentId } from "../src/agents/commands.ts";
import { NotAllowed, type BinaryFile, type Button, type ButtonPress, type Call, type CallEvents, type Chat, type Room, type Command, type Extras, type ListCard, type Menu, type MenuPick, type Message, type Reply, type Said, type StatusCard, type TextFile } from "../src/hub/chat.ts";
import { layOutList } from "../src/hub/discord.ts";
import { Hub, type HubOptions } from "../src/hub/hub.ts";
import { join as joinHub } from "../src/worker/join.ts";
import { Worker, type WorkerOptions } from "../src/worker/worker.ts";

export const KEY = "k".repeat(64);
export const OWNER = { guildId: "guild", channelId: "main", ownerId: "owner" };
const fake = (id: AgentId): AgentCommand => ({
  id,
  command: process.execPath,
  args: [fileURLToPath(new URL("./fake-agent.ts", import.meta.url)), id],
});
export const FAKE_AGENTS = {
  claude: fake("claude"),
  codex: fake("codex"),
  antigravity: fake("antigravity"),
  opencode: fake("opencode"),
};

/**
 * A block of 100 ports for this test file alone, so that a hub can restart on its port while other
 * files run. Holding the first port reserves the block. macOS hands out higher ones by itself.
 */
async function reservePorts(): Promise<number> {
  for (let first = 20_000; first < 45_000; first += 100) {
    const holder = createServer().unref();
    const free = await new Promise<boolean>((resolve) => {
      holder.once("error", () => resolve(false));
      holder.listen(first, "127.0.0.1", () => resolve(true));
    });
    if (free) return first + 1;
  }
  throw new Error("no free ports");
}
let port = await reservePorts();
export const nextPort = () => port++;

const PLUGGED_IN = async () => ({ portable: false, onBattery: false });

export class FakeChat implements Chat {
  threads = new Map<string, string[]>();
  /** The same with what you wrote there. */
  readonly #talk = new Map<string, Said[]>();
  statuses = new Map<string, StatusCard>();
  cards: { text: string; buttons: { id: string; label: string }[]; links?: Button[]; thread?: string | undefined; notify?: boolean | undefined; menu?: Menu | undefined }[] = [];
  /** The buttons on the list that was shown last. */
  listButtons: Button[] = [];
  #button!: (press: ButtonPress) => Promise<string>;
  #command!: (command: Command) => Promise<string>;
  #message!: (message: Message) => Promise<void>;

  onCommand(handler: (command: Command) => Promise<Reply>) {
    this.#command = async (command) => this.#read(await handler(command));
  }
  onMessage(handler: (message: Message) => Promise<void>) {
    this.#message = handler;
  }
  onButton(handler: (press: ButtonPress) => Promise<Reply>) {
    this.#button = async (press) => this.#read(await handler(press));
  }
  #pick!: (pick: MenuPick) => Promise<string>;
  onPick(handler: (pick: MenuPick) => Promise<string>) {
    this.#pick = handler;
  }
  /** Picks these in the menu on the nth card, by their labels and in place of what was picked. */
  pick(n: number, labels: string[], from: Partial<MenuPick> = {}) {
    const values = this.cards[n - 1]!.menu!.options.filter(({ label }) => labels.includes(label)).map(({ value }) => value);
    return this.#pick({ messageId: `card-${n}`, userId: "owner", guildId: "guild", values, ...from });
  }
  #read(reply: Reply): string {
    if (typeof reply !== "string") this.listButtons = [...reply.parts.flatMap((part) => (part !== "line" && part.button) || []), ...(reply.buttons ?? [])];
    return wordsOf(reply);
  }
  /** Presses a button of a list, which only you can see. */
  pressListed(button: Button, from: Partial<ButtonPress> = {}) {
    if (!("id" in button)) throw new Error(`${button.label} is a link`);
    return this.#button({ id: button.id, messageId: "list", userId: "owner", guildId: "guild", ...from });
  }
  async sendCard(text: string, buttons: { id: string; label: string }[], thread?: string, notify?: boolean) {
    return `card-${this.cards.push({ text, buttons, thread, notify })}`;
  }
  async closeCard(messageId: string, text: string, thread?: string, links: Button[] = []) {
    this.cards[Number(messageId.slice(5)) - 1] = { text, buttons: [], links, thread };
  }
  /** A list that can change also counts as a card. */
  channelCards = new Map<string, { channel: string; card: ListCard }>();
  async postList(card: ListCard, channel?: string) {
    if (channel) {
      const id = `list-${this.channelCards.size + 1}`;
      this.channelCards.set(id, { channel, card });
      return id;
    }
    return `card-${this.cards.push(this.#listed(card))}`;
  }
  async editList(messageId: string, card: ListCard, channel?: string) {
    if (channel) {
      assert.equal(this.channelCards.get(messageId)?.channel, channel);
      this.channelCards.set(messageId, { channel, card });
      return;
    }
    this.cards[Number(messageId.slice(5)) - 1] = this.#listed(card);
  }
  #listed(card: ListCard) {
    return { text: wordsOf(card), buttons: card.buttons?.filter((button) => "id" in button) ?? [], menu: card.menu };
  }
  /** Cards that were deleted, by number. */
  dismissed: number[] = [];
  async deletePost(messageId: string) {
    this.dismissed.push(Number(messageId.slice(5)));
  }
  /** Presses a button on the nth card, as it looked when it was posted. */
  press(n: number, id: string, from: Partial<ButtonPress> = {}) {
    return this.#button({ id, messageId: `card-${n}`, userId: "owner", guildId: "guild", ...from });
  }
  /** Waits for the nth card and presses the button with that label. */
  async choose(n: number, label: string, from: Partial<ButtonPress> = {}) {
    const button = () => this.cards[n - 1]?.buttons.find((b) => b.label === label);
    await until(() => !!button(), () => `the button ${label} on card ${n}. Cards: ${JSON.stringify(this.cards)}`);
    await new Promise((resolve) => setTimeout(resolve, 150)); // It is saved just after it is posted.
    return this.press(n, button()!.id, from);
  }
  async start() {}
  async stop() {}
  /** The channel of each post a thread hangs from, by its ID, as last used. */
  parents = new Map<string, string>();
  async openThread(_title: string, card: StatusCard, channelId = "main") {
    const n = this.threads.size + 1;
    this.parents.set(`status-${n}`, channelId);
    this.threads.set(`thread-${n}`, []);
    this.statuses.set(`status-${n}`, card);
    return { threadId: `thread-${n}`, messageId: `status-${n}` };
  }
  async editStatus(messageId: string, card: StatusCard, channelId = "main") {
    this.parents.set(messageId, channelId);
    this.statuses.set(messageId, card);
  }
  archived: string[] = [];
  async archive(threadId: string) {
    if (!this.threads.has(threadId)) return false;
    this.archived.push(threadId);
    return true;
  }
  /** Threads that were deleted, with the post they hung from. */
  deleted: string[] = [];
  mayDelete = true;
  async deleteThread(threadId: string, messageId: string, channelId = "main") {
    if (!this.mayDelete) throw new NotAllowed();
    this.parents.set(messageId, channelId);
    this.deleted.push(`${threadId} ${messageId}`);
    return this.threads.delete(threadId);
  }
  async findVoice(channel: string | undefined): Promise<Room | { problem: string }> {
    return channel === "nowhere" ? { problem: 'There\'s no voice channel called "nowhere".' } : { id: channel ?? "General", name: channel ?? "General" };
  }
  /** You enter a voice channel. */
  arrive: (room: Room) => void = () => {};
  /** The one you are in when the hub starts. */
  inRoom: Room | undefined;
  onArrival(handler: (room: Room) => void) {
    this.arrive = handler;
    if (this.inRoom) handler(this.inRoom);
  }
  /** The voice channel Cortana is in, with what a call reports. */
  call: (CallEvents & { channel: string }) | undefined;
  async joinVoice(channel: string | undefined, events: CallEvents): Promise<Call | { problem: string }> {
    if (channel === "nowhere") return { problem: 'There\'s no voice channel called "nowhere".' };
    const call = { ...events, channel: channel ?? "General" };
    this.call = call;
    const leave = () => {
      if (this.call !== call) return;
      this.call = undefined;
      events.ended();
    };
    return { channel: call.channel, leave };
  }
  refusesFiles = false;
  /** What Cortana said in its channels. */
  posts: string[] = [];
  /** Where it said each of them. */
  postedIn: string[] = [];
  async post(message: Reply, channelId = "main") {
    this.postedIn.push(channelId);
    this.posts.push(wordsOf(message));
  }
  /** What went to the alerts channel, with a ping marked by a bell. */
  alerts: string[] = [];
  refusesAlerts = false;
  async alert(message: Reply, notify = false) {
    if (this.refusesAlerts) throw new Error("Discord is down");
    this.alerts.push(`${notify ? "🔔 " : ""}${wordsOf(message)}`);
  }
  /** Where Cortana showed that it is writing, each time it did. */
  typed: string[] = [];
  async typing(threadId = "main") {
    this.typed.push(threadId);
  }
  files: TextFile[] = [];
  /** Pictures and other files that aren't text. */
  pictures: BinaryFile[] = [];
  /** Messages that arrived without a notification. */
  silent: string[] = [];
  /** One with buttons also counts as a card. */
  async send(threadId: string, text: string, { files = [], buttons = [], notify, silent }: Extras = {}) {
    if (this.refusesFiles && files.length) throw new Error("Missing Permissions");
    for (const file of files) "bytes" in file ? this.pictures.push(file) : this.files.push(file);
    const links = buttons.filter((button) => "url" in button);
    this.threads.get(threadId)!.push([text, ...links.map(({ label, url }) => `[${label}](${url})`)].join("\n"));
    this.#note(threadId, { by: "agent", text });
    if (silent) this.silent.push(text);
    const pressable = buttons.filter((button) => "id" in button);
    return pressable.length ? `card-${this.cards.push({ text, buttons: pressable, links, thread: threadId, notify })}` : "message";
  }
  async history(threadId: string) {
    if (!this.threads.has(threadId)) throw new Error("the task's thread is gone");
    return [...(this.#talk.get(threadId) ?? [])];
  }
  #note(threadId: string, said: Said) {
    this.#talk.set(threadId, [...(this.#talk.get(threadId) ?? []), said]);
  }

  command(name: string, options: Command["options"] = {}, from: Partial<Command> = {}) {
    return this.#command({ name, options, userId: "owner", guildId: "guild", channelId: "main", ...from });
  }
  reply(channelId: string, text: string, from: Partial<Message> = {}) {
    this.#note(channelId, { by: "user", text });
    return this.#message({ text, userId: "owner", guildId: "guild", channelId, files: [], ...from });
  }
  said = (n = 1) => this.threads.get(`thread-${n}`)?.join("\n") ?? "";
  /** The words on the nth task's post. */
  status = (n = 1) => {
    const card = this.statuses.get(`status-${n}`);
    return card ? `${card.head}\n${card.body}\n${card.foot}` : "";
  };
  /** Whether it says what the agent is doing. */
  working = (n = 1) => /\*\*Now\*\* · (?!Getting started)/.test(this.status(n));
  /** The labels of its buttons. */
  statusButtons = (n = 1) => this.statuses.get(`status-${n}`)?.buttons.map(({ label }) => label) ?? [];
  /** Presses one of them. */
  pressStatus(n: number, label: string, from: Partial<ButtonPress> = {}) {
    const button = this.statuses.get(`status-${n}`)?.buttons.find((b) => b.label === label);
    if (!button || !("id" in button)) throw new Error(`no button ${label} on ${this.status(n)}`);
    return this.#button({ id: button.id, messageId: `status-${n}`, userId: "owner", guildId: "guild", ...from });
  }
}

/** Every part of a card counts, also those inside others. */
const partsIn = (json: object): number =>
  1 + Object.entries(json).reduce((sum, [key, value]) => sum + (key === "components" ? (value as object[]).reduce((all, each) => all + partsIn(each), 0) : key === "accessory" ? partsIn(value as object) : 0), 0);

/** Checks that Discord takes this card. */
export function fits(card: ListCard): void {
  assert.ok(partsIn(layOutList(card, "1").toJSON()) <= 40, "too many parts for Discord");
  assert.ok(wordsOf(card).length <= 4000, `too long for Discord: ${wordsOf(card).length}`);
}

/** What an answer says, without its layout. */
export const wordsOf = (reply: Reply) => (typeof reply === "string" ? reply : reply.parts.flatMap((part) => (part === "line" ? [] : [part.text])).join("\n"));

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
  options: Partial<WorkerOptions> = { agents: FAKE_AGENTS, power: PLUGGED_IN, check: async (id) => ({ id, ready: true, detail: "signed in" }) },
  hubOptions: Partial<HubOptions> = {},
  extra: Partial<WorkerOptions> = {},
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
  const startHub = (port = nextPort()) =>
    Hub.start({ chat, owner: OWNER, port, local: { name: "air", key: KEY }, address: () => "127.0.0.1", secrets: [KEY], database: join(dir, "hub.db"), memory: join(dir, "memory.md"), statusEveryMs: 10, ...hubOptions });
  const env = { chat, dir, repo, git, hub: await startHub(), startHub, worker: undefined as unknown as Worker, startWorker, secondMac };
  const others: Worker[] = [];
  /** A second Mac: its own folder, repository copy and key. It has not joined yet. */
  function secondMac(name = "mini") {
    const home = join(dir, name);
    const copy = join(home, "repo");
    execFileSync("git", ["clone", "-q", repo, copy]);
    for (const [key, value] of [["user.name", name], ["user.email", "test@example.invalid"], ["commit.gpgsign", "false"]]) {
      execFileSync("git", ["config", key!, value!], { cwd: copy });
    }
    const key = randomBytes(32).toString("hex");
    const request = { hubUrl: `ws://127.0.0.1:${env.hub.port}`, key, name, projects: ["demo"], agents: [] };
    const start = (more: Partial<WorkerOptions> = {}, config: Partial<WorkerOptions["config"]> = {}) => {
      const worker = startWorker({
        key,
        config: { name, maxTasks: 1, workOnBattery: false, taskMinutes: 1, quietMinutes: 10, opencodeModel: "free/model", projects: { demo: { path: copy } }, ...config },
        database: join(home, "worker.db"),
        worktrees: join(home, "worktrees"),
        personal: join(home, "personal"),
        attachments: join(home, "attachments"),
        ...more,
      });
      others.push(worker);
      return worker;
    };
    /** Joins the way you would, and starts it. */
    const add = async (more: Partial<WorkerOptions> = {}, config: Partial<WorkerOptions["config"]> = {}) => {
      const code = /[A-Z2-9]{4}-[A-Z2-9]{4}/.exec(await chat.command("hosts", { action: "add" }))![0];
      const card = chat.cards.length;
      const joining = joinHub({ ...request, code });
      await until(() => chat.cards.length > card, "the question");
      await chat.press(card + 1, chat.cards[card]!.buttons[0]!.id);
      await joining;
      let ready = () => {};
      const connected = new Promise<void>((resolve) => (ready = resolve));
      const worker = start({ log: (line) => line === "connected to the hub" && ready(), ...more }, config);
      await connected;
      return worker;
    };
    return { copy, key, request, start, add };
  }
  function startWorker(more: Partial<WorkerOptions> = {}) {
    return new Worker({
      config: { name: "air", maxTasks: 1, workOnBattery: false, taskMinutes: 1, quietMinutes: 10, opencodeModel: "free/model", projects: { demo: { path: repo } }, ...worker },
      hubUrl: `ws://127.0.0.1:${env.hub.port}`,
      key: KEY,
      database: join(dir, "worker.db"),
      worktrees: join(dir, "worktrees"),
      personal: join(dir, "personal"),
      attachments: join(dir, "attachments"),
      retryMs: 50,
      ...options,
      ...extra,
      ...more,
    });
  }
  env.worker = startWorker();
  t.after(async () => {
    await Promise.all([env.worker, ...others].map((each) => each.close()));
    await env.hub.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await connected(chat);
  return env;
}

export const connected = (chat: FakeChat) => workerLine(chat, (status) => status.includes("🟢 **air**"));
export const disconnected = (chat: FakeChat) => workerLine(chat, (status) => !status.includes("🟢"));

async function workerLine(chat: FakeChat, expected: (status: string) => boolean): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!expected(await chat.command("status"))) {
    if (Date.now() > deadline) throw new Error("the status never showed the right Macs");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A connection you can cut, standing in for the network between two Macs. */
export async function cable(port: number) {
  const open = new Set<Socket>();
  let cut = false;
  const server = createServer((near) => {
    if (cut) return near.destroy();
    const far = connect(port, "127.0.0.1");
    for (const [from, to] of [[near, far], [far, near]] as const) {
      open.add(from);
      from.on("error", () => {});
      from.on("close", () => (open.delete(from), to.destroy()));
      from.pipe(to);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cut() {
      cut = true;
      for (const socket of open) socket.destroy();
    },
    mend: () => (cut = false),
    close: () => server.close(),
  };
}
