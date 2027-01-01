import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { REST } from "discord.js";
import type { ButtonPress, Chat, Command, Message } from "../src/hub/chat.ts";
import { DiscordBoard } from "../src/hub/discord-board.ts";
import { Hub } from "../src/hub/hub.ts";
import { Keeper, type Times } from "../src/hub/keeper.ts";
import { Lease, type Board, type Note } from "../src/hub/lease.ts";
import { hashKey } from "../src/hub/worker-link.ts";
import { HubStore } from "../src/store/hub-store.ts";
import { Worker } from "../src/worker/worker.ts";
import { cable, FAKE_AGENTS, FakeChat, nextPort, OWNER, setUp, until, wordsOf } from "./helpers.ts";

/** The real times, about 200 times faster. */
const TIMES: Times = { renewMs: 80, lookMs: 40, giveUpMs: 500, takeOverMs: 1200, releasedMs: 400, settleMs: 20, steadyMs: 150, pauseMs: 1500 };
const MOVING = /just moving to another Mac/;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One Discord server that several hubs are signed in to, each over its own connection. */
class Discord {
  readonly room = new FakeChat();
  readonly notes: Note[] = [];
  readonly cut = new Set<string>();
  readonly online = new Map<Chat, { host: string; command?: (c: Command) => Promise<string>; message?: (m: Message) => Promise<void> }>();
  #ids = 0;

  #reach(host: string): void {
    if (this.cut.has(host)) throw new Error("offline");
  }

  board(host: string): Board {
    const over = async <T>(work: () => T): Promise<T> => {
      await wait(1);
      this.#reach(host);
      const result = work();
      await wait(1);
      return result;
    };
    return {
      read: () => over(() => this.notes.map((note) => ({ ...note }))),
      post: (text) => over(() => (this.notes.push({ id: String(++this.#ids), text, at: Date.now() }), String(this.#ids))),
      edit: (id, text) => over(() => { const note = this.notes.find((each) => each.id === id); if (note) note.text = text; return !!note; }),
      remove: (id) => over(() => { const n = this.notes.findIndex((note) => note.id === id); if (n >= 0) this.notes.splice(n, 1); }),
    };
  }

  chat(host: string): Chat {
    const { room, online } = this;
    const reach = () => this.#reach(host);
    const handlers: { host: string; command?: (c: Command) => Promise<string>; message?: (m: Message) => Promise<void> } = { host };
    const chat: Chat = {
      findVoice: async () => ({ problem: "not here" }),
      onArrival: () => {},
      joinVoice: async () => ({ problem: "not here" }),
      onCommand: (handler) => void (handlers.command = async (command) => wordsOf(await handler(command))),
      onMessage: (handler) => void (handlers.message = handler),
      onButton: (_: (press: ButtonPress) => Promise<string>) => {},
      onPick: () => {},
      start: async () => (reach(), void online.set(chat, handlers)),
      stop: async () => void online.delete(chat),
      openThread: async (...args) => (reach(), room.openThread(...args)),
      editStatus: async (...args) => (reach(), room.editStatus(...args)),
      send: async (...args) => (reach(), room.send(...args)),
      history: async (thread) => (reach(), room.history(thread)),
      post: async (...args) => (reach(), room.post(...args)),
      alert: async (text, notify) => (reach(), room.alert(text, notify)),
      archive: async (thread) => (reach(), room.archive(thread)),
      deleteThread: async (...args) => (reach(), room.deleteThread(...args)),
      deletePost: async (id) => (reach(), room.deletePost(id)),
      typing: async () => {},
      sendCard: async (...args) => (reach(), room.sendCard(...args)),
      postList: async (card) => (reach(), room.postList(card)),
      editList: async (id, card) => (reach(), room.editList(id, card)),
      closeCard: async (...args) => (reach(), room.closeCard(...args)),
    };
    return chat;
  }

  #listening = () => [...this.online.values()].filter(({ host }) => !this.cut.has(host));

  /** Who answers a command, and what. */
  async command(name: string, options: Command["options"] = {}): Promise<{ host: string; answer: string }[]> {
    const answers = await Promise.all(
      this.#listening().map(async ({ host, command }) => ({ host, answer: (await command?.({ name, options, userId: "owner", guildId: "guild", channelId: "main" })) ?? "" })),
    );
    return answers.filter(({ answer }) => answer && !MOVING.test(answer));
  }

  say(text: string): void {
    for (const { message } of this.#listening()) void message?.({ text, userId: "owner", guildId: "guild", channelId: "main", files: [] });
  }
}

interface Mac {
  name: string;
  dir: string;
  keeper: Keeper;
  log: string[];
  start(): Promise<void>;
  /** Everything ends at once, without a word to anyone. */
  crash(): Promise<void>;
}

/** The Air runs the hub, and the mini has joined as a worker. Its own hub runs too, but may not stand in yet. */
async function twoMacs(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cortana-two-")));
  const discord = new Discord();
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  for (const [name, value] of [["user.name", "T"], ["user.email", "t@example.invalid"], ["commit.gpgsign", "false"]]) execFileSync("git", ["config", name!, value!], { cwd: repo });
  writeFileSync(join(repo, "a"), "a");
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "chore: start"], { cwd: repo });

  const workers: Worker[] = [];
  const airPort = nextPort();
  const mac = async (name: string, port: number, seenAt: string | undefined, joined?: string): Promise<Mac> => {
    const dir = join(root, name);
    mkdirSync(dir);
    const key = name.padEnd(64, "0");
    const log: string[] = [];
    const [database, memory] = [join(dir, "hub.db"), join(dir, "memory.md")];
    if (!joined) {
      const store = new HubStore(database);
      store.addHost("mini", hashKey("mini".padEnd(64, "0")));
      store.close();
    }
    const self: Mac = {
      name,
      dir,
      log,
      keeper: undefined as unknown as Keeper,
      start: async () => {
        self.keeper = await Keeper.start({
          board: discord.board(name),
          host: name,
          key,
          port,
          address: () => seenAt ?? "127.0.0.1",
          joined,
          database,
          memory,
          times: TIMES,
          log: (line) => void log.push(line),
          startHub: (controls) =>
            Hub.start({
              chat: discord.chat(name), owner: OWNER, port, local: { name, key }, address: () => "127.0.0.1", secrets: [], database, memory,
              brain: { dir: join(dir, "brain"), socket: join(dir, "b.sock"), agents: FAKE_AGENTS }, statusEveryMs: 10, copyEveryMs: 30, ...controls,
            }),
        });
      },
      crash: async () => {
        discord.cut.add(name);
        await self.keeper.close();
      },
    };
    await self.start();
    workers.push(
      new Worker({
        config: { name, maxTasks: 2, workOnBattery: false, taskMinutes: 1, quietMinutes: 10, opencodeModel: "free/model", projects: { [name]: { path: repo } } },
        hubUrl: `ws://127.0.0.1:${airPort}`, key, agents: FAKE_AGENTS, retryMs: 30, database: join(dir, "worker.db"), worktrees: join(dir, "trees"), personal: join(dir, "personal"), attachments: join(dir, "files"),
        power: async () => ({ portable: false, onBattery: false }), check: async (id) => ({ id, ready: true, detail: "signed in" }),
      }),
    );
    return self;
  };
  // What the mini sees of the Air goes over a cable that can be cut.
  const wire = await cable(airPort);
  const air = await mac("air", airPort, wire.url.slice(5));
  const mini = await mac("mini", nextPort(), undefined, wire.url.slice(5));

  // All the while, no two hubs may answer.
  let going = true;
  const doubles: string[] = [];
  const watching = (async () => {
    while (going) {
      const answers = await discord.command("memory");
      if (answers.length > 1) doubles.push(answers.map(({ host }) => host).join(" and "));
      await wait(10);
    }
  })();
  t.after(async () => {
    going = false;
    await watching;
    await Promise.all([...workers.map((worker) => worker.close()), air.keeper.close(), mini.keeper.close()]);
    wire.close();
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(doubles, []);
  });

  const runsOn = (name: string) =>
    until(() => (name === "air" ? air : mini).keeper.active && !(name === "air" ? mini : air).keeper.active, () => `the hub on ${name}. Air: ${air.log.join(" | ")}. Mini: ${mini.log.join(" | ")}`);
  const bothWork = async () => {
    for (const deadline = Date.now() + 8000; ; await wait(20)) {
      const [first] = await discord.command("status");
      if (["air", "mini"].every((name) => first?.answer.includes(`🟢 **${name}**`))) return;
      if (Date.now() > deadline) throw new Error(`workers missing: ${first?.answer}`);
    }
  };
  const command = async (name: string, options?: Command["options"]) => (await discord.command(name, options))[0]!.answer;
  return { discord, room: discord.room, air, mini, wire, runsOn, bothWork, command };
}

describe("the hub on two Macs", () => {
  it("moves to the main Mac with its memory and running tasks, and only when allowed", async (t) => {
    const { discord, room, air, mini, runsOn, bothWork, command } = await twoMacs(t);
    await until(() => mini.log.some((line) => line.includes("/hub add mini")), "the mini to wait");
    await bothWork();
    assert.match(await command("hub"), /runs on \*\*air\*\* only/);
    assert.equal(discord.notes.length, 0); // One Mac alone needs no claims.
    writeFileSync(join(air.dir, "memory.md"), "- likes tea\n");
    await command("task", { project: "air", prompt: "PAUSE" });
    await until(() => room.status().includes("**Now** · waiting"), "the task");

    assert.match(await command("hub", { action: "move", host: "mini" }), /main Mac now/);
    await runsOn("mini");
    await until(() => room.posts.some((post) => post.includes("I now run on **mini**")), "the announcement");
    assert.match(await command("memory"), /likes tea/);
    await bothWork();
    assert.match(await command("hub"), /\*\*mini\*\* 🟢 runs Cortana now · main/);

    // The task on the Air goes on, and reports to the mini.
    for (const { message } of discord.online.values()) await message!({ text: "hello there", userId: "owner", guildId: "guild", channelId: "thread-1", files: [] });
    await until(() => room.said().includes("Heard: hello there"), () => room.said());
    assert.equal(room.said().match(/✅/g)?.length, 1);
    discord.say("SAY who answers");
    await until(() => room.posts.includes("who answers"), "Cortana");
    assert.equal(room.posts.filter((post) => post === "who answers").length, 1);
  });

  it("takes over when the main Mac dies, and gives the hub back between two answers", async (t) => {
    const { discord, room, air, mini, runsOn, bothWork, command } = await twoMacs(t);
    await command("hub", { action: "move", host: "mini" });
    await runsOn("mini");
    await until(() => air.log.some((line) => line.includes("standing by")), "the Air's copy");
    writeFileSync(join(mini.dir, "memory.md"), "- learned on the mini\n");
    await until(() => { try { return readFileSync(join(air.dir, "memory.md"), "utf8").includes("learned on the mini"); } catch { return false; } }, "the copy of the memory");

    const died = Date.now();
    await mini.crash();
    await runsOn("air");
    assert.ok(Date.now() - died > TIMES.takeOverMs * 0.8, "it didn't wait long enough");
    await until(() => room.posts.some((post) => post.includes("taken over on **air**, because **mini** stopped")), "the announcement");
    assert.match(await command("memory"), /learned on the mini/);
    await bothWork();
    await command("task", { project: "air", prompt: "SAY done on the air" });
    await until(() => room.said().includes("done on the air"), "a task without the mini");

    // The mini returns while Cortana is busy with an answer.
    discord.say("SLEEP 1.5\nSAY finished first");
    discord.cut.clear();
    await mini.start();
    await runsOn("mini");
    assert.equal(room.posts.filter((post) => post === "finished first").length, 1);
    await until(() => room.posts.at(-1)!.includes("now run on **mini**"), "the announcement, after the answer");
    await bothWork();
    assert.match(await command("status"), /✅ [^\n]* · air/);
  });

  it("stops by itself when only its Discord connection is lost", async (t) => {
    const { discord, room, air, mini, runsOn, bothWork, command } = await twoMacs(t);
    await command("hub", { action: "move", host: "mini" });
    await runsOn("mini");
    await until(() => air.log.some((line) => line.includes("standing by")), "the Air's copy");
    discord.cut.add("mini");
    await until(() => !mini.keeper.active, "the mini to stop");
    assert.equal(air.keeper.active, false); // It had stopped well before anyone took over.
    await runsOn("air");
    await bothWork();
    await command("task", { project: "mini", prompt: "SAY still works" });
    await until(() => room.said().includes("still works"), () => `the mini's worker to find the Air. ${room.said()}`);
    discord.cut.clear();
    await runsOn("mini");
  });

  it("stays put when only the link between the Macs is lost", async (t) => {
    const { air, mini, wire, runsOn, command } = await twoMacs(t);
    await command("hub", { action: "add", host: "mini" });
    await until(() => mini.log.some((line) => line.includes("standing by")), "the mini's copy");
    wire.cut();
    await wait(TIMES.takeOverMs * 1.5);
    await runsOn("air");
    assert.match(await command("hub"), /\*\*mini\*\* ⚪ can't take over right now/);
    wire.mend();
    for (const deadline = Date.now() + 5000; !/mini\*\* 🔵/.test(await command("hub")); await wait(30)) assert.ok(Date.now() < deadline, "it never came back");
    assert.equal(air.keeper.active, true);
  });

  it("no longer uses a Mac that you removed, and comes back after a restart", async (t) => {
    const { air, mini, runsOn, command } = await twoMacs(t);
    await command("hub", { action: "move", host: "mini" });
    await runsOn("mini");
    await until(() => air.log.some((line) => line.includes("standing by")), "the Air's copy");
    assert.match(await command("hub", { action: "remove", host: "mini" }), /Move it to another one first/);
    assert.match(await command("hub", { action: "remove", host: "air" }), /no longer runs the hub/);
    await until(() => air.log.some((line) => line.includes("/hub add air")), "the refusal");
    await mini.keeper.close();
    await wait(TIMES.takeOverMs * 1.5);
    assert.equal(air.keeper.active, false);
    await mini.start();
    await runsOn("mini");
  });
});

describe("the claim on the hub", () => {
  const lease = (discord: Discord, host: string) => new Lease({ board: discord.board(host), host, address: () => "127.0.0.1:1", settleMs: 15 });

  it("goes to exactly one, however many ask at once", async () => {
    for (let round = 0; round < 20; round++) {
      const discord = new Discord();
      const all = ["a", "b", "c"].map((host) => lease(discord, host));
      const won = await Promise.all(all.map((each) => each.claim(round)));
      assert.equal(won.filter(Boolean).length, 1);
      const winner = all[won.findIndex(Boolean)]!;
      assert.equal(await winner.renew(), true);
      assert.equal(discord.notes.length, 1);
    }
  });

  it("is lost to a higher term, but not to a deleted message", async () => {
    const discord = new Discord();
    const [a, b] = [lease(discord, "a"), lease(discord, "b")];
    assert.equal(await a.claim(4), 5);
    discord.notes.length = 0;
    assert.equal(await a.renew(), true);
    assert.equal((await b.look())?.host, "a");
    assert.equal(await b.claim(0), 6);
    assert.equal(await a.renew(), false);
    assert.equal(a.held, false);
    await b.release("a");
    const quiet = (await a.look())!;
    const backing = a.claim(0, { ...quiet, beat: quiet.beat - 1 }); // It moved since it was last seen.
    assert.equal(await backing, undefined);
    const claim = await a.look();
    assert.deepEqual([claim?.released, claim?.next, claim?.host], [true, "a", "b"]);
  });

  it("is kept in one Discord thread, and only the bot's own words count", async () => {
    const threads: object[] = [];
    const messages: { id: string; content: string; author: { id: string } }[] = [];
    let ids = 1_000_000_000_000_000_000n;
    const rest = {
      setToken() { return rest; },
      get: async (route: string) => route === "/users/@me" ? { id: "bot" } : route.includes("/threads/active") ? { threads } : [...messages].reverse(),
      post: async (route: string, { body }: { body: { name?: string; content: string } }) => {
        const id = String(++ids);
        if (body.name) threads.push({ id, name: body.name, parent_id: "main", owner_id: "bot" });
        else messages.push({ id, content: body.content, author: { id: "bot" } });
        return { id };
      },
      patch: async (route: string, { body }: { body: { content: string } }) => void (messages.find(({ id }) => route.endsWith(id))!.content = body.content),
      delete: async () => {},
    };
    threads.push({ id: "5", name: "cortana-hub", parent_id: "main", owner_id: "stranger" });
    const board = new DiscordBoard("token", OWNER, rest as unknown as REST);
    assert.deepEqual(await board.read(), []);
    const id = await board.post("one");
    messages.push({ id: String(++ids), content: "fake", author: { id: "stranger" } });
    await board.post("two");
    await board.edit(id, "first");
    assert.deepEqual((await board.read()).map(({ text }) => text), ["first", "two"]);
    assert.equal(threads.length, 2);
  });
});

it("catches up on what went to a hub that was lost", async (t) => {
  const env = await setUp(t);
  const { chat, dir } = env;
  const database = join(dir, "hub.db");
  /** Puts back an older state, as another Mac's copy would be. */
  const goBack = async () => {
    const { port } = env.hub;
    await env.hub.close();
    for (const end of ["-wal", "-shm"]) rmSync(database + end, { force: true });
    copyFileSync(`${database}.old`, database);
    env.hub = await env.startHub(port);
  };
  const keep = () => {
    rmSync(`${database}.old`, { force: true });
    execFileSync("sqlite3", [database, `VACUUM INTO '${database}.old'`]);
  };
  await chat.command("task", { project: "demo", prompt: "PAUSE" });
  await until(() => chat.working(), "the task to run");
  keep();
  await chat.reply("thread-1", "go");
  await until(() => chat.said().includes("Heard: go"), "the end");
  await wait(100);
  await goBack();
  await until(() => chat.said().includes("This is done. Its report went"), () => chat.said());
  assert.match(chat.status(), /^✅/);

  keep();
  await chat.command("task", { project: "demo", prompt: "SLEEP 300" });
  await until(() => chat.working(2), "the second task");
  await goBack();
  await until(() => chat.posts.some((post) => /is working on `\w{6}` in demo, on the branch/.test(post)), "the note about it");
});
