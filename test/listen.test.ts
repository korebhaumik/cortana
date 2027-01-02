import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { Heard } from "../src/hub/brain.ts";
import { ChannelType, Events, type Client } from "discord.js";
import { Attendance, pickRoom, watchArrivals } from "../src/hub/discord-voice.ts";
import type { HubOptions } from "../src/hub/hub.ts";
import { Listener } from "../src/hub/listener.ts";
import { Notices } from "../src/hub/notices.ts";
import { oggFile, Sentences, SILENCE } from "../src/hub/speech.ts";
import { calls, comesBack, finishes, mutes, startsNotes, switchesTask } from "../src/hub/spoken.ts";
import { NoWords, transcriber, type Transcribe } from "../src/hub/voice.ts";
import { connected, FAKE_AGENTS, FakeChat, setUp, until } from "./helpers.ts";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Speech whose words are its bytes. */
const speech = (text: string) => ({ name: "speech.ogg", bytes: Buffer.from(text) });
const read: Transcribe = async (file) => ("bytes" in file ? Buffer.from(file.bytes).toString() : "a file");

function listener(transcribe: Transcribe = read) {
  const chat = new FakeChat();
  const heard: Heard[] = [];
  const told: string[] = [];
  const notices: [string, boolean][] = [];
  const state = { mayAct: true, answer: async () => {}, gone: "" };
  const each = new Listener({
    chat,
    transcribe,
    hear: async (message) => {
      heard.push(message);
      await state.answer();
    },
    tell: (id, text) => state.gone || void told.push(`${id}: ${text}`),
    post: (text) => chat.post(text),
    notice: async (text, passing) => void notices.push([text, passing]),
    redact: (text) => text.replaceAll("secret", "[hidden]"),
    mayAct: () => state.mayAct,
    log: () => {},
  });
  return { chat, heard, told, notices, state, listener: each };
}

describe("listening in a voice channel", { concurrency: 4 }, () => {
  it("joins when told to, does what you say, and leaves", async (t: TestContext) => {
    const options: Partial<HubOptions> = { transcribe: read };
    const env = await setUp(t, {}, undefined, options);
    const { port } = env.hub;
    await env.hub.close();
    options.brain = { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS };
    env.hub = await env.startHub(port);
    const { chat } = env;
    const posted = (text: string) => until(() => chat.posts.some((post) => post.includes(text)), () => `${text} in ${JSON.stringify(chat.posts)}`);
    await chat.reply("main", 'TOOL join_voice {"channel":"nowhere"}');
    await posted("no voice channel called");
    assert.equal(env.hub.busy, false);
    await chat.reply("main", 'TOOL join_voice {"channel":"Lounge"}');
    await posted("Joined Lounge");
    assert.equal(env.hub.busy, true); // So that the hub doesn't move away during a call.
    chat.call!.heard(speech("SAY good morning"), false);
    await posted("🎙️ I heard: SAY good morning");
    await until(() => chat.posts.some((post) => post.startsWith("good morning")), "the answer");
    chat.call!.heard(speech("TOOL leave_voice {}"), false);
    await posted("Left Lounge");
    assert.equal(chat.call, undefined);
    await until(() => !env.hub.busy, "the hub to be free");
  });

  it("leaves when the hub stops", async (t) => {
    const options: Partial<HubOptions> = { transcribe: read };
    const env = await setUp(t, {}, undefined, options);
    const { port } = env.hub;
    await env.hub.close();
    options.brain = { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS };
    env.hub = await env.startHub(port);
    await env.chat.reply("main", "TOOL join_voice {}");
    await until(() => !!env.chat.call, "the call");
    await env.hub.close();
    assert.equal(env.chat.call, undefined);
  });

  it("needs its name when others are there, and shows nothing of the rest", async () => {
    const { chat, heard, listener: each } = listener();
    await each.join();
    chat.call!.heard(speech("shall we get lunch"), true);
    chat.call!.heard(speech("Cortana, what is running?"), true);
    chat.call!.heard(speech("Cortanas are cars"), true);
    chat.call!.heard(speech("thanks"), false);
    await until(() => heard.length === 2, "both messages");
    assert.deepEqual(heard.map(({ text }) => text), ["Cortana, what is running?", "thanks"]);
    assert.ok(heard.every(({ spoken, live }) => spoken && live));
    assert.equal(chat.posts.length, 2);
  });

  it("passes on what you add during an answer as one message, in order", async () => {
    const slowFirst: Transcribe = async (file) => {
      const text = await read(file);
      if (text === "one") await wait(50);
      return text;
    };
    const { chat, heard, state, listener: each } = listener(slowFirst);
    let answered = () => {};
    state.answer = () => new Promise((resolve) => (answered = resolve));
    await each.join();
    for (const text of ["one", "two", "three secret"]) chat.call!.heard(speech(text), false);
    await until(() => chat.posts.length === 3, "what was heard");
    assert.deepEqual(heard.map(({ text }) => text), ["one"]);
    assert.match(chat.posts[2]!, /three \\\[hidden\\\]/);
    answered();
    await until(() => heard.length === 2, "the rest");
    assert.equal(heard[1]!.text, "two\nthree secret");
    chat.call!.ended("you left");
    assert.equal(each.busy, true); // Still answering.
    answered();
    await until(() => !each.busy, "the end");
  });

  it("ignores noise, and mentions a fault once", async () => {
    const { chat, heard, listener: each } = listener(async (file) => {
      const text = await read(file);
      if (text === "noise") throw new NoWords("there are no words in it");
      if (text === "broken") throw new Error("macOS says no");
      return text;
    });
    await each.join();
    for (const text of ["noise", "broken", "broken", "fine"]) chat.call!.heard(speech(text), false);
    await until(() => heard.length === 1, "the message");
    assert.equal(chat.posts.length, 2);
    assert.match(chat.posts[0]!, /couldn't make out what you said: macOS says no/);
  });

  it("says why a call ended, and still acts on your last sentence", async () => {
    const { chat, heard, notices, listener: each } = listener();
    await each.join("Lounge");
    const call = chat.call!;
    call.heard(speech("one last thing"), false);
    call.ended("you left");
    assert.equal(each.channel, undefined);
    assert.deepEqual(notices, [["👋 I left **Lounge**, because you left.", true]]);
    await until(() => heard.length === 1, "the last sentence");
    assert.equal(each.leave(), "I'm not in a voice channel.");
    await each.join("Lounge");
    chat.call!.ended("the connection was lost");
    assert.deepEqual(notices[1], ["👋 I left **Lounge**, because the connection was lost.", false]); // You may not have noticed.
  });

  it("isn't confused by the end of an earlier call", async () => {
    const { chat, notices, listener: each } = listener();
    await each.join("One");
    const first = chat.call!;
    await each.join("Two");
    first.ended("the connection was lost");
    assert.equal(each.channel, "Two");
    assert.deepEqual(notices, []);
  });

  it("does nothing once another hub may be active", async () => {
    const { chat, heard, state, listener: each } = listener();
    await each.join();
    state.mayAct = false;
    chat.call!.heard(speech("stop everything"), false);
    await wait(50);
    assert.deepEqual([heard, chat.posts], [[], []]);
    each.leave();
    assert.match(await each.join(), /lost at once/);
    assert.equal(chat.call, undefined);
  });
});

describe("thinking out loud", { concurrency: 4 }, () => {
  it("only takes notes until you are done, then passes them on as one", async () => {
    const { chat, heard, listener: each } = listener();
    await each.join();
    const say = (text: string) => chat.call!.heard(speech(text), false);
    ["Okay, hear my plan.", "Saved filters for tackle.", "Start with the secret board. Done."].forEach(say);
    await until(() => heard.length === 1, "the notes");
    assert.equal(heard[0]!.text, "Okay, hear my plan.\nSaved filters for tackle.\nStart with the secret board.");
    assert.equal(heard[0]!.notes, true);
    assert.match(chat.posts[1]!, /only taking notes/);
    assert.match(chat.posts[3]!, /^📝 Start with the \\\[hidden\\\] board/);
    assert.equal(each.takesNotes, false);
    say("What is running?");
    await until(() => heard.length === 2, "the next message");
    assert.equal(heard[1]!.notes, undefined);
  });

  it("needs the name only once when others are there", async () => {
    const { chat, heard, listener: each } = listener();
    await each.join();
    for (const text of ["hear my plan", "Cortana, hear my plan", "a new board", "done"]) chat.call!.heard(speech(text), true);
    await until(() => heard.length === 1, "the notes");
    assert.equal(heard[0]!.text, "Cortana, hear my plan\na new board");
  });

  it("can drop the notes, and makes something of them if you just leave", async () => {
    const { chat, heard, listener: each } = listener();
    await each.join();
    const { heard: say, ended } = chat.call!;
    for (const text of ["hear me out", "bad idea", "drop the notes", "hear me out", "good idea"]) say(speech(text), false);
    ended("you left");
    await until(() => heard.length === 1, "the notes");
    assert.equal(heard[0]!.text, "hear me out\ngood idea");
    await until(() => !each.busy, "the end");
  });

  it("keeps what you said while Cortana was still switching", async () => {
    const { chat, heard, state, listener: each } = listener();
    assert.match(each.startNotes(), /not in a voice channel/);
    await each.join();
    let answered = () => {};
    state.answer = () => new Promise((resolve) => (answered = resolve));
    chat.call!.heard(speech("be my rubber duck"), false);
    chat.call!.heard(speech("first thought"), false);
    await until(() => chat.posts.length === 2, "what was heard");
    each.startNotes(); // As its tool does.
    answered();
    chat.call!.heard(speech("second thought"), false);
    chat.call!.heard(speech("done"), false);
    await until(() => heard.length === 2, "the notes");
    assert.equal(heard[1]!.text, "first thought\nsecond thought");
    answered();
  });

  it("passes the notes on if it can't get into the next channel, and keeps them if it can", async () => {
    const { chat, heard, listener: each } = listener();
    await each.join("Lounge");
    each.startNotes();
    chat.call!.heard(speech("first idea"), false);
    assert.match(await each.join("Office"), /Joined Office/);
    assert.equal(each.takesNotes, true);
    chat.call!.heard(speech("second idea"), false);
    assert.match(await each.join("nowhere"), /no voice channel/);
    await until(() => heard.length === 1, "the notes");
    assert.equal(heard[0]!.text, "first idea\nsecond idea");
    await until(() => !each.busy, "it to be free");
  });

  it("can't start anything from notes, only look", async (t) => {
    const options: Partial<HubOptions> = { transcribe: read };
    const env = await setUp(t, {}, undefined, options);
    const { port } = env.hub;
    await env.hub.close();
    options.brain = { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS };
    env.hub = await env.startHub(port);
    const { chat } = env;
    const posted = (text: string) => until(() => chat.posts.some((post) => post.includes(text)), () => `${text} in ${JSON.stringify(chat.posts)}`);
    await chat.reply("main", "TOOL join_voice {}");
    await posted("Joined General");
    const think = (text: string) => ["hear me out", text, "done"].forEach((each) => chat.call!.heard(speech(each), false));
    think('TOOL remember {"fact":"from the notes"}');
    await posted("only notes, so nothing can be started");
    assert.doesNotMatch(await chat.command("memory"), /from the notes/);
    think("TOOL task_status {}");
    await posted("No tasks yet");
    chat.call!.heard(speech('TOOL remember {"fact":"after a yes"}'), false);
    await posted("Saved: after a yes");
  });

  it("knows how you start", () => {
    for (const text of ["Hear my plan.", "Okay Cortana, listen to my idea", "I'm thinking about saved filters", "I’m thinking about a new board", "So, I've been thinking about search", "Let me think out loud for a bit", "I've got an idea for tackle", "Can you take some notes?", "I want you to hear out my new plan", "Hear me out"]) {
      assert.ok(startsNotes(text), text);
    }
    for (const text of ["Go ahead with the plan", "What do you think about my plan?", "Did you hear about Bun?", "Tell the agent I'm thinking about it", "Plan the search first", "I have a question", "Stop the dark mode task"]) {
      assert.ok(!startsNotes(text), text);
    }
  });

  it("knows when you are done", () => {
    assert.deepEqual(finishes("Done."), { words: "", end: "done" });
    assert.deepEqual(finishes("Okay, I'm done, thanks"), { words: "", end: "done" });
    assert.deepEqual(finishes("And a search box. That's it."), { words: "And a search box.", end: "done" });
    assert.deepEqual(finishes("Okay, that’s the plan"), { words: "", end: "done" });
    assert.deepEqual(finishes("Actually, drop the notes"), { words: "", end: "drop" });
    assert.deepEqual(finishes("Drop the notes."), { words: "", end: "drop" });
    for (const text of ["Once that's done we test it", "The board should show what is done", "I'm done with the old design", "Forget the old board"]) assert.deepEqual(finishes(text), { words: text });
  });
});

describe("talking to one task", { concurrency: 4 }, () => {
  it("goes to the agent word for word, and back to Cortana at once", async () => {
    const { chat, heard, told, listener: each } = listener();
    assert.match(each.connect("aaaaaa"), /not in a voice channel/);
    await each.join();
    each.connect("aaaaaa");
    for (const text of ["use CSS variables", "I'm thinking about blue", "done", "And fix the header. Okay, back to Cortana, what's running?", "thanks"]) chat.call!.heard(speech(text), false);
    await until(() => heard.map(({ text }) => text).join("\n").includes("thanks"), "Cortana's part");
    assert.deepEqual(told, ["aaaaaa: use CSS variables", "aaaaaa: I'm thinking about blue", "aaaaaa: done", "aaaaaa: And fix the header."]);
    assert.equal(heard.map(({ text }) => text).join("\n"), "what's running?\nthanks");
    assert.match(chat.posts[0]!, /back with me/);
    assert.equal(each.takesNotes, false);
  });

  it("loses nothing you say while it connects or switches", async () => {
    const { chat, heard, told, state, listener: each } = listener();
    let answered = () => {};
    state.answer = () => new Promise((resolve) => (answered = resolve));
    await each.join();
    const say = (text: string) => chat.call!.heard(speech(text), false);
    ["Put me through to dark mode", "first", "second"].forEach(say);
    await until(() => chat.posts.length === 3, "what was heard");
    each.connect("aaaaaa"); // As its tool does.
    answered();
    say("third");
    say("Put me through to the export task");
    say("fourth");
    await until(() => heard.length === 2 && chat.posts.length === 5, "the switch");
    each.connect("bbbbbb");
    answered();
    assert.deepEqual(told, ["aaaaaa: first", "aaaaaa: second", "aaaaaa: third", "bbbbbb: fourth"]);
    assert.deepEqual(heard.map(({ text }) => text), ["Put me through to dark mode", "Put me through to the export task"]);
  });

  it("sorts out a return that was said before it was connected", async () => {
    const { chat, heard, told, state, listener: each } = listener();
    let answered = () => {};
    state.answer = () => new Promise((resolve) => (answered = resolve));
    await each.join();
    ["Put me through to dark mode", "use blue", "back to Cortana, what's running?", "and what's next?"].forEach((text) => chat.call!.heard(speech(text), false));
    await until(() => chat.posts.length === 4, "what was heard");
    assert.match(each.connect("aaaaaa"), /already back/);
    state.answer = async () => {};
    answered();
    await until(() => heard.length === 2, "the question");
    assert.deepEqual(told, ["aaaaaa: use blue"]);
    assert.equal(heard[1]!.text, "what's running?\nand what's next?");
    assert.equal(each.talksTo, undefined);
  });

  it("needs the name when others are there, but doesn't pass it on", async () => {
    const { chat, told, listener: each } = listener();
    await each.join();
    each.connect("aaaaaa");
    for (const text of ["shall we get lunch", "Cortana, use blue", "back to Cortana"]) chat.call!.heard(speech(text), true);
    await until(() => each.talksTo === undefined, "the return");
    assert.deepEqual(told, ["aaaaaa: use blue"]);
  });

  it("brings you back if the task is gone or the call ends, after your last sentence", async () => {
    const { chat, told, state, listener: each } = listener();
    await each.join();
    each.connect("aaaaaa");
    chat.call!.heard(speech("one last thing"), false);
    chat.call!.ended("you left");
    await until(() => each.talksTo === undefined, "the end");
    assert.deepEqual(told, ["aaaaaa: one last thing"]);
    await each.join();
    each.connect("aaaaaa");
    state.gone = "that task is gone.";
    chat.call!.heard(speech("hello?"), false);
    await until(() => each.talksTo === undefined, "the end");
    assert.match(chat.posts.at(-1)!, /back with me: that task is gone/);
  });

  it("reaches a real agent through the hub, like a message in the thread", async (t) => {
    const options: Partial<HubOptions> = { transcribe: read };
    const env = await setUp(t, {}, undefined, options);
    const { port } = env.hub;
    await env.hub.close();
    options.brain = { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS };
    env.hub = await env.startHub(port);
    const { chat } = env;
    await connected(chat);
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.working(), "the agent to listen");
    const id = /`([0-9a-f]{6})`/.exec(await chat.command("status"))![1]!;
    await chat.reply("main", "TOOL join_voice {}");
    await until(() => !!chat.call, "the call");
    chat.call!.heard(speech(`TOOL talk_to_task {"task":"${id}"}`), false);
    await until(() => chat.posts.some((post) => post.includes("Connected.")), () => JSON.stringify(chat.posts));
    chat.call!.heard(speech("use blue"), false);
    await until(() => chat.said().includes("Heard: use blue"), () => chat.said());
    assert.match(chat.said(), /🎙️ use blue/);
    assert.ok(!chat.posts.some((post) => post.includes("use blue")));
  });

  it("knows when you come back or switch", () => {
    assert.deepEqual(comesBack("Back to Cortana."), { before: "", after: "" });
    assert.deepEqual(comesBack("Okay, take me back to Cortana"), { before: "", after: "" });
    assert.deepEqual(comesBack("Use blue, back to Cortona. What’s next?"), { before: "Use blue", after: "What's next?" });
    for (const text of ["I'll get back to Cortana later", "Change the name back to Cortana", "Go back to the old header"]) assert.equal(comesBack(text), undefined, text);
    for (const text of ["Put me through to the export task", "Okay, can you connect me with dark mode?", "Switch me over to the other one"]) assert.ok(switchesTask(text), text);
    for (const text of ["Put the button through a review", "Connect the form to the API", "Switch to blue"]) assert.ok(!switchesTask(text), text);
  });
});

describe("joining by itself", () => {
  const room = (name: string) => ({ id: name, name });

  it("follows you into the channel you chose, also after a restart", async (t) => {
    const options: Partial<HubOptions> = { transcribe: read };
    const env = await setUp(t, {}, undefined, options);
    const { port } = env.hub;
    await env.hub.close();
    options.brain = { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS };
    env.hub = await env.startHub(port);
    const { chat } = env;
    const posted = (text: string) => until(() => chat.posts.some((post) => post.includes(text)), () => `${text} in ${JSON.stringify(chat.posts)}`);
    const there = () => chat.call?.channel;
    const joined = (n: number) => until(() => !!chat.cards[n - 1]?.text.includes("I joined **Lounge**"), () => JSON.stringify(chat.cards));
    chat.arrive(room("Lounge"));
    await chat.reply("main", 'TOOL auto_join {"on":true,"channel":"nowhere"}');
    await posted("no voice channel called");
    await chat.reply("main", 'TOOL auto_join {"on":true,"channel":"Lounge"}');
    await posted("From now on I join Lounge");
    assert.equal(there(), undefined);
    chat.arrive(room("Other"));
    chat.arrive(room("Lounge"));
    await joined(1);
    assert.equal(there(), "Lounge");
    assert.match(await chat.press(1, "dismiss", { userId: "stranger" }), /belongs to someone else/);
    assert.deepEqual(chat.dismissed, []);
    assert.equal(await chat.press(1, "dismiss"), "");
    assert.deepEqual(chat.dismissed, [1]);
    chat.arrive(room("Lounge")); // It is there already.
    await chat.reply("main", "TOOL leave_voice {}");
    await posted("Left Lounge");
    assert.equal(there(), undefined);

    await env.hub.close();
    chat.posts = [];
    chat.inRoom = room("Lounge");
    env.hub = await env.startHub(port);
    await joined(2);
    assert.equal(await chat.press(1, "dismiss"), ""); // Works after a restart, too.
    await chat.reply("main", 'TOOL auto_join {"on":false}');
    await posted("no longer join Lounge");
    await chat.reply("main", "TOOL leave_voice {}");
    await posted("Left Lounge");
    chat.arrive(room("Lounge"));
    await wait(50);
    assert.equal(there(), undefined);
  });
});

describe("notices", { concurrency: 4 }, () => {
  const notices = (passingMs: number) => {
    const chat = new FakeChat();
    const state = { mayAct: true };
    return { chat, state, notices: new Notices({ chat, mayAct: () => state.mayAct, log: () => {}, passingMs }) };
  };

  it("replaces a passing one, and keeps what you should see", async () => {
    const { chat, notices: each } = notices(60_000);
    void each.show("joined", true);
    void each.show("left", true); // Before the first one is posted.
    await each.show("connection lost", false);
    assert.deepEqual(chat.dismissed, [1, 2]);
    await each.show("joined", true);
    assert.deepEqual(chat.dismissed, [1, 2]);
    assert.deepEqual(chat.cards[2]!.buttons, [{ id: "dismiss", label: "Dismiss" }]);
    each.close();
  });

  it("removes a passing one by itself, unless the hub was replaced", async () => {
    const { chat, state, notices: each } = notices(50);
    await each.show("joined", true);
    await until(() => chat.dismissed.length === 1, "it to go");
    await each.show("lost", false);
    await each.show("joined", true);
    state.mayAct = false;
    await wait(150);
    await each.show("nothing", true);
    assert.deepEqual(chat.dismissed, [1]);
    assert.equal(chat.cards.length, 3);
  });
});

describe("muting by voice", { concurrency: 4 }, () => {
  it("ignores you until you say its name, and shows nothing of it", async () => {
    const { chat, heard, listener: each } = listener();
    assert.match(each.mute(true), /not in a voice channel/);
    await each.join();
    for (const text of ["Stop listening for a bit.", "my private call", "I asked Cortana about it", "Hey Cortana, what's running?", "thanks"]) chat.call!.heard(speech(text), false);
    await until(() => heard.map(({ text }) => text).join().includes("thanks"), "the rest");
    assert.equal(heard.map(({ text }) => text).join("\n"), "what's running?\nthanks");
    assert.match(chat.posts[0]!, /stopped listening/);
    assert.match(chat.posts[1]!, /listening again\.$/);
    assert.equal(chat.posts.length, 4);
  });

  it("wakes for the name alone, also with others there", async () => {
    const { chat, heard, listener: each } = listener();
    await each.join();
    for (const text of ["mute yourself", "Cortana, mute yourself", "Cortana?", "chatting", "Cortana, stop listening", "Cortana, what's next?"]) chat.call!.heard(speech(text), true);
    await until(() => heard.length === 1, "the question");
    assert.equal(heard[0]!.text, "what's next?");
    assert.equal(each.muted, false);
  });

  it("goes on with notes and with a task where you left off", async () => {
    const { chat, heard, told, listener: each } = listener();
    await each.join();
    const say = (...all: string[]) => all.forEach((text) => chat.call!.heard(speech(text), false));
    say("hear me out", "mute the button", "stop listening", "Cortana, stop listening", "secret", "Cortana, are you there?", "last thought", "done");
    await until(() => heard.length === 1, "the notes");
    assert.equal(heard[0]!.text, "hear me out\nmute the button\nstop listening\nlast thought");
    each.connect("aaaaaa");
    say("Cortana, take a break", "secret", "Cortana, use blue", "Cortana, stop listening", "back to Cortana, what's running?");
    await until(() => heard.length === 2, "the question");
    assert.deepEqual(told, ["aaaaaa: use blue"]);
    assert.equal(heard[1]!.text, "what's running?");
  });

  it("listens again in the next call", async () => {
    const { chat, listener: each } = listener();
    await each.join();
    each.mute(true);
    chat.call!.ended("you left");
    await until(() => !each.muted, "the end");
  });

  it("knows the words for it", () => {
    for (const text of ["Stop listening.", "Cortana, stop listening for a bit", "Okay, you can take a break now, thanks", "Could you mute yourself, please?", "Don't listen to this for a minute", "Stop listening until I say your name"]) assert.ok(mutes(text), text);
    for (const text of ["Stop listening to the event bus", "Mute the button", "Don't listen on port 80", "Stop the task"]) assert.ok(!mutes(text), text);
    assert.equal(calls("Are you there, Cortana?"), "");
    assert.equal(calls("Cortana."), "");
    assert.equal(calls("That's settled. Okay Cortana, start it"), "start it");
    assert.equal(calls("What's running, Cortana?"), "What's running");
    assert.equal(calls("Cortana's voice is fine"), undefined);
    assert.equal(calls("I told Cortana to stop"), undefined);
  });
});

describe("risky requests in a voice channel", { concurrency: 4 }, () => {
  async function inCall(t: TestContext) {
    const options: Partial<HubOptions> = { transcribe: read };
    const env = await setUp(t, {}, undefined, options);
    const { port } = env.hub;
    await env.hub.close();
    options.brain = { dir: join(env.dir, "brain"), socket: join(env.dir, "c.sock"), agents: FAKE_AGENTS };
    env.hub = await env.startHub(port);
    await connected(env.chat);
    await env.chat.reply("main", "TOOL join_voice {}");
    await until(() => !!env.chat.call, "the call");
    const posted = (text: string) => until(() => env.chat.posts.some((post) => post.includes(text)), () => `${text} in ${JSON.stringify(env.chat.posts)}`);
    return { ...env, posted, say: (text: string) => env.chat.call!.heard(speech(text), false) };
  }

  it("happen only once you press Yes", async (t) => {
    const { chat, say, posted } = await inCall(t);
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.working(), "the agent");
    const id = /`([0-9a-f]{6})`/.exec(await chat.command("status"))![1]!;
    say(`TOOL stop_task {"task":"${id}"}`);
    await posted("Not done yet");
    assert.match(chat.cards[0]!.text, new RegExp(`^🎙️ Stop \`${id}\` \\(PAUSE\\) in <#thread-1>\\?$`));
    assert.match(await chat.command("status"), /⚙️/);
    assert.match(await chat.press(1, chat.cards[0]!.buttons[0]!.id, { userId: "stranger" }), /someone else/);
    assert.match(await chat.command("status"), /⚙️/);
    await chat.choose(1, "Yes");
    await until(() => chat.status().includes("Stopped") || chat.said().includes("topped"), () => `${chat.status()} ${chat.said()}`);
  });

  it("need a Yes however the ID is written", async (t) => {
    const { chat, say, posted } = await inCall(t);
    await posted("Joined General");
    const ids: string[] = [];
    // An ID of digits only has no uppercase form.
    while (!/[a-f]/.test(ids.at(-1) ?? "")) {
      const before = chat.posts.length;
      await chat.reply("main", 'TOOL remind {"text":"Renew the passport","at":"2099-01-01T09:00"}');
      await until(() => chat.posts.length > before, "the reminder");
      ids.push(/`([0-9a-f]{6})`/.exec(chat.posts.slice(before).join())![1]!);
    }
    const id = ids.at(-1)!;
    say(`TOOL cancel_schedule {"id":" ${id.toUpperCase()} "}`);
    await posted("Not done yet");
    assert.match(chat.cards[0]!.text, new RegExp(`Cancel this\\?\n\`${id}\``));
    assert.ok(JSON.stringify(await chat.command("schedules")).includes(id));
    await chat.choose(1, "Yes");
    await posted("Cancelled: Renew the passport");
  });

  it("don't happen after a No, and aren't asked twice at a time", async (t) => {
    const { chat, say, posted } = await inCall(t);
    await chat.reply("main", 'TOOL remember {"fact":"likes tea"}');
    await posted("Saved: likes tea");
    say('TOOL forget {"fact":"likes tea"}');
    await posted("Not done yet");
    say('TOOL forget {"fact":"likes tea"}');
    await until(() => chat.posts.filter((post) => post.includes("Not done yet")).length === 2, "the second answer");
    assert.equal(chat.cards.length, 1);
    await chat.choose(1, "No");
    await wait(100);
    assert.match(await chat.command("memory"), /likes tea/);
    say('TOOL forget {"fact":"likes tea"}');
    await chat.choose(2, "Yes");
    await posted("Forgot: likes tea");
  });

  it("include a follow-up, which is kept even if the task ends before you press", async (t) => {
    const { chat, say, posted } = await inCall(t);
    await chat.command("task", { project: "demo", prompt: "PAUSE" });
    await until(() => chat.status().includes("**Now** · waiting"), () => chat.status());
    const id = /`([0-9a-f]{6})`/.exec(await chat.command("status"))![1]!;
    say(`TOOL follow_up ${JSON.stringify({ after: id, title: "Archive it", text: `TOOL archive_tasks {"tasks":["${id}"]}` })}`);
    await posted("Not done yet");
    assert.match(chat.cards[0]!.text, new RegExp(`^🎙️ Do this once \`${id}\` \\(PAUSE\\) in <#thread-1> is done\\?`));
    await chat.reply("thread-1", "go on");
    await until(() => chat.status().startsWith("✅"), () => chat.status());
    assert.deepEqual(chat.archived, []);
    await chat.choose(1, "Yes");
    await posted("already done, so I'm getting to it now");
    await until(() => chat.archived.length === 1, () => JSON.stringify(chat.posts));
  });

  it("happen at once when you type them, and don't ask about what isn't there", async (t) => {
    const { chat, say, posted } = await inCall(t);
    await chat.reply("main", 'TOOL remember {"fact":"likes tea"}');
    await posted("Saved: likes tea");
    await chat.reply("main", 'TOOL forget {"fact":"likes tea"}');
    await posted("Forgot: likes tea");
    say('TOOL stop_task {"task":"nope"}');
    await posted("no task with that ID");
    assert.equal(chat.cards.length, 0);
  });
});

describe("following you with a delay", { concurrency: 4 }, () => {
  it("leaves a moment after you, unless you come back", async () => {
    const ended: string[] = [];
    const attendance = new Attendance("a", "a", (why) => ended.push(why), { leaveMs: 150, aloneMs: 60_000 });
    attendance.you("a"); // You muted yourself, for example.
    attendance.you(undefined);
    await wait(50);
    attendance.you("a");
    await wait(200);
    assert.deepEqual(ended, []);
    attendance.you("b");
    await wait(50);
    attendance.you(undefined); // Doesn't start the wait again.
    assert.deepEqual(ended, []);
    await until(() => ended.length === 1, "the end");
    assert.deepEqual(ended, ["you left"]);
  });

  it("stays if it is dragged to where you went, and waits longer where you never were", async () => {
    const ended: string[] = [];
    const end = (why: string) => ended.push(why);
    const dragged = new Attendance("a", "a", end, { leaveMs: 100, aloneMs: 100 });
    dragged.you("b");
    dragged.moved("b");
    const stopped = new Attendance("a", undefined, end, { leaveMs: 100, aloneMs: 100 });
    stopped.stop();
    await wait(200);
    assert.deepEqual(ended, []);
    new Attendance("a", undefined, end, { leaveMs: 60_000, aloneMs: 50 });
    await until(() => ended.length === 1, "the end");
    assert.deepEqual(ended, ["you didn't come"]);
  });

  it("comes a moment after you, unless you went on", async () => {
    const state = (id: string, name?: string) => ({ id, guild: { id: "guild" }, channelId: name ?? null, channel: name ? { id: name, name, type: ChannelType.GuildVoice } : null });
    const states = new Map([["owner", state("owner", "Start")]]);
    const client = Object.assign(new EventEmitter(), { guilds: { cache: new Map([["guild", { voiceStates: { cache: states } }]]) } });
    const arrived: string[] = [];
    watchArrivals(client as unknown as Client<true>, { guildId: "guild", ownerId: "owner" }, ({ name }) => arrived.push(name), 150);
    const go = (from?: string, to?: string, id = "owner") => client.emit(Events.VoiceStateUpdate, state(id, from), state(id, to));
    assert.deepEqual(arrived, []);
    await until(() => arrived.length === 1, "being there already");
    go("Start", "Hall");
    await wait(50);
    go("Hall", "Lounge");
    go("Lounge", "Lounge"); // You muted yourself, for example.
    go(undefined, "Den", "stranger");
    await until(() => arrived.length === 2, "the arrival");
    go("Lounge", "Hall");
    go("Hall", undefined);
    await wait(250);
    assert.deepEqual(arrived, ["Start", "Lounge"]);
  });
});

describe("choosing a voice channel", () => {
  const rooms = [{ id: "100000000000000001", name: "🔊 General" }, { id: "2", name: "Game Night" }, { id: "3", name: "Game Day" }, { id: "4", name: "Game" }];
  const pick = (wanted?: string, yours?: string) => {
    const room = pickRoom(rooms, wanted, yours);
    return "problem" in room ? room.problem : room.id;
  };

  it("takes the one you name, or else yours", () => {
    assert.equal(pick("general"), rooms[0]!.id);
    assert.equal(pick("<#100000000000000001>"), rooms[0]!.id);
    assert.equal(pick("game-night"), "2");
    assert.equal(pick("game"), "4");
    assert.equal(pick(undefined, "3"), "3");
  });

  it("says what there is if it can't tell", () => {
    assert.match(pick(), /isn't in a voice channel.*Game Night/);
    assert.match(pick("kitchen"), /no voice channel called "kitchen".*General/);
    assert.match(pick("🎉"), /no voice channel called/);
    assert.match(pick("ga"), /Several/);
    assert.equal(pick("ga", "3"), "3");
  });
});

describe("cutting speech into sentences", () => {
  const packet = (n = 1) => Buffer.from([0xfc, n]);

  it("ends one at a pause, and keeps shorter pauses in it", async () => {
    const done: Buffer[][] = [];
    const sentences = new Sentences({ pauseMs: 300, minMs: 40, done: (packets) => done.push(packets) });
    sentences.add(SILENCE); // Nothing was said yet.
    sentences.add(packet(1));
    await wait(120);
    sentences.add(packet(2));
    assert.equal(done.length, 0);
    for (let n = 0; n < 5; n++) sentences.add(SILENCE);
    await until(() => done.length === 1, "the sentence");
    const between = done[0]!.findIndex((each) => each.equals(packet(2)));
    assert.ok(between >= 4, `only ${between - 1} silent packets for the pause`);
    assert.ok(done[0]![0]!.equals(packet(1)));
  });

  it("drops clicks and broken packets, and cuts what never pauses", () => {
    const done: Buffer[][] = [];
    const sentences = new Sentences({ minMs: 60, maxMs: 200, done: (packets) => done.push(packets) });
    sentences.add(packet());
    sentences.finish();
    sentences.add(Buffer.alloc(1276));
    sentences.finish();
    assert.equal(done.length, 0);
    for (let n = 0; n < 25; n++) sentences.add(packet());
    assert.deepEqual(done.map(({ length }) => length), [10, 10]);
    sentences.finish();
    assert.equal(done.length, 3);
  });

  it("makes an Ogg file with every packet in it", () => {
    const packets = Array.from({ length: 90 }, (_, n) => Buffer.alloc(n === 3 ? 510 : 7, n + 1));
    const file = oggFile(packets);
    const pages: { flags: number; samples: number; packets: Buffer[] }[] = [];
    for (let at = 0; at < file.length; ) {
      assert.equal(file.toString("latin1", at, at + 4), "OggS");
      const count = file[at + 26]!;
      const found: Buffer[] = [];
      let from = at + 27 + count;
      let length = 0;
      for (const piece of file.subarray(at + 27, at + 27 + count)) {
        length += piece;
        if (piece === 255) continue;
        found.push(file.subarray(from, from + length));
        from += length;
        length = 0;
      }
      pages.push({ flags: file[at + 5]!, samples: Number(file.readBigUInt64LE(at + 6)), packets: found });
      at = from;
    }
    assert.equal(pages[0]!.packets[0]!.toString("latin1", 0, 8), "OpusHead");
    assert.deepEqual(pages.map(({ flags }) => flags), [2, 0, 0, 0, 4]);
    assert.equal(pages.at(-1)!.samples, 90 * 960);
    assert.deepEqual(pages.slice(2).flatMap((page) => page.packets), packets);
  });

  it("transcribes speech that is already here, without a download", async () => {
    const download = async () => assert.fail("downloaded something");
    const words = transcriber(async () => "/bin/cat", download)(speech("Hello there."));
    assert.equal(await words, "Hello there");
  });
});
